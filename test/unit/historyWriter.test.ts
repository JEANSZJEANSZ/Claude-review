import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, promises as fsp, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { endTurnHistory, historyLimits, historySink, markIncomplete, trimHistory, turnOf } from '../../src/hook/historyWriter';
import { readState, updateState } from '../../src/hook/state';
import { recordUserSave } from '../../src/hook/userSaves';
import { copyPath, turnDir, turnIdOf } from '../../src/shared/history';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import { sha256 } from '../../src/shared/record';
import type { BaselineRecord, TurnRecord } from '../../src/shared/types';
import { listTurns, readCopy } from '../../src/store/history';
import { nodeFileIO } from '../../src/store/io';
import { ReviewStore } from '../../src/store/store';

// Shell calls take real git snapshots.
let proj: string;
let proj2: string;
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-hist-'));
  proj2 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-hist2-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-histh-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
});
afterEach(async () => {
  for (const d of [proj, proj2, home]) await fsp.rm(d, { recursive: true, force: true });
});

const sdOf = (dir: string) => storageDirFor(dir, env);
function mark(dir: string, siblings: string[]): void {
  mkdirSync(sdOf(dir), { recursive: true });
  writeFileSync(join(sdOf(dir), 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings } } }));
}
function config(cfg: object, dir = proj): void {
  mkdirSync(sdOf(dir), { recursive: true });
  writeFileSync(join(sdOf(dir), 'config.json'), JSON.stringify(cfg));
}
const run = (event: string, sid: string, extra: object = {}) =>
  runHook(['--claude-review', event], JSON.stringify({ session_id: sid, ...extra }), { ...env, CLAUDE_PROJECT_DIR: proj });
const tick = () => new Promise((r) => setTimeout(r, 5));
const prompt = async (sid: string, text = 'do it') => {
  await tick();
  await run('UserPromptSubmit', sid, { prompt: text });
};
const stop = (sid: string) => run('Stop', sid);
const preEdit = (sid: string, rel: string, dir = proj) => run('PreToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: join(dir, rel) } });
const put = (rel: string, text: string, dir = proj) => {
  mkdirSync(path.dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const edit = async (sid: string, rel: string, text: string, dir = proj) => {
  await preEdit(sid, rel, dir);
  put(rel, text, dir);
};
const shell = async (sid: string, key: string, change: () => void) => {
  await run('PreToolUse', sid, { tool_name: 'Bash', tool_use_id: key, tool_input: { command: 'x' } });
  change();
  await run('PostToolUse', sid, { tool_name: 'Bash', tool_use_id: key });
};
const idOf = async (sid: string) => turnIdOf((await readState(sdOf(proj))).turns![sid].startedAt, sid);
const content = async (turnId: string, rel: string, dir = proj) => (await readCopy(sdOf(dir), turnId, rel))?.content;
const record = (turnId: string, dir = proj): TurnRecord => JSON.parse(readFileSync(join(turnDir(sdOf(dir), turnId), 'turn.json'), 'utf8'));
const ids = async (dir = proj) => (await listTurns(sdOf(dir))).map((t) => t.record.turnId);

describe('copies at first touch', () => {
  test('the prompt is stored cut and without editor blocks', async () => {
    put('a.txt', '1');
    await prompt('A', 'fix   <ide_selection>secret\ncode</ide_selection>\n the bug ' + 'x'.repeat(600));
    await edit('A', 'a.txt', '2');
    const r = record(await idOf('A'));
    expect(r.prompt.startsWith('fix the bug x')).toBe(true);
    expect(r.prompt).toHaveLength(500);
    expect(r).toMatchObject({ version: 1, kind: 'turn', sessionId: 'A' });
  });

  test('after Esc, the next turn saves its own copy of a file that is still pending', async () => {
    put('a.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    const first = await idOf('A');
    await run('Interrupt', 'A');
    await prompt('A');
    await edit('A', 'a.txt', '3');
    const second = await idOf('A');
    expect(await content(first, 'a.txt')).toBe('1');
    expect(await content(second, 'a.txt')).toBe('2');
  });

  test('a later edit in the same turn keeps the first copy', async () => {
    put('a.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    await edit('A', 'a.txt', '3');
    expect(await content(await idOf('A'), 'a.txt')).toBe('1');
  });

  test('Keep of one hunk does not change the history copy', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `l${i}`);
    put('a.txt', lines.join('\n'));
    await prompt('A');
    await edit('A', 'a.txt', ['first', ...lines.slice(1, -1), 'last'].join('\n'));
    const id = await idOf('A');
    await stop('A');
    const store = new ReviewStore({ projectDir: proj, storageDir: sdOf(proj), io: nodeFileIO });
    await store.refresh();
    const file = store.files.find((f) => f.relPath === 'a.txt')!;
    expect(file.hunks).toHaveLength(2);
    await store.acceptHunk('a.txt', file.hunks[0].id);
    expect(JSON.parse(readFileSync(baselinePath(sdOf(proj), 'a.txt'), 'utf8')).content).toContain('first');
    expect(await content(id, 'a.txt')).toBe(lines.join('\n'));
  });

  test('a shell change to a file that is already pending gets a copy for this turn, with the content before the call', async () => {
    put('a.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    await run('Interrupt', 'A');
    await prompt('A');
    await shell('A', 'k1', () => put('a.txt', '3'));
    const id = await idOf('A');
    const copy = (await readCopy(sdOf(proj), id, 'a.txt'))!;
    expect(copy.content).toBe('2');
    expect(copy.contentAt).toBeGreaterThanOrEqual(record(id).startedAt);
    expect(JSON.parse(readFileSync(baselinePath(sdOf(proj), 'a.txt'), 'utf8')).content).toBe('1');
  }, 60_000);

  test('the pending copy of a shell change says it shows the start of the call', async () => {
    put('a.txt', '1');
    await prompt('A');
    await shell('A', 'k1', () => put('a.txt', '2'));
    const rec = JSON.parse(readFileSync(baselinePath(sdOf(proj), 'a.txt'), 'utf8')) as BaselineRecord;
    expect(rec.contentAt).toBeLessThanOrEqual(Date.parse(rec.capturedAt));
    expect((await readCopy(sdOf(proj), await idOf('A'), 'a.txt'))!.contentAt).toBe(rec.contentAt);
  }, 60_000);

  test('a shell call that adds and deletes files records both', async () => {
    put('gone.txt', 'g');
    await prompt('A');
    await shell('A', 'k1', () => {
      rmSync(join(proj, 'gone.txt'));
      put('new.txt', 'n');
    });
    const id = await idOf('A');
    expect((await readCopy(sdOf(proj), id, 'gone.txt'))!).toMatchObject({ existed: true, content: 'g' });
    expect((await readCopy(sdOf(proj), id, 'new.txt'))!).toMatchObject({ existed: false });
  }, 60_000);

  test('a file that fails the added-file rule gets no history copy', async () => {
    put('old.txt', 'mine', proj2);
    await new Promise((r) => setTimeout(r, 2500)); // older than the call; a move keeps its age
    await prompt('A');
    await shell('A', 'k1', () => renameSync(join(proj2, 'old.txt'), join(proj, 'old.txt')));
    const id = await idOf('A');
    expect(await readCopy(sdOf(proj), id, 'old.txt')).toBeUndefined();
    expect(record(id).incomplete).toBe(true);
  }, 60_000);

  test('a file that is pending already and fails the added-file rule gets no history copy either', async () => {
    put('old.txt', 'mine', proj2);
    put('old.txt', 'first');
    await new Promise((r) => setTimeout(r, 2500));
    await prompt('A');
    await preEdit('A', 'old.txt'); // pending, then the edit is refused
    await run('Interrupt', 'A');
    rmSync(join(proj, 'old.txt'));
    await prompt('A');
    await shell('A', 'k1', () => renameSync(join(proj2, 'old.txt'), join(proj, 'old.txt')));
    const id = await idOf('A');
    expect(await readCopy(sdOf(proj), id, 'old.txt')).toBeUndefined();
    expect(record(id).incomplete).toBe(true);
  }, 60_000);

  test('an edit while a call is still open leaves a copy that may be too late: the turn says so', async () => {
    put('a.txt', '1');
    await prompt('A');
    await run('PreToolUse', 'A', { tool_name: 'Bash', tool_use_id: 'k1', tool_input: { command: 'x', run_in_background: true } });
    await new Promise((r) => setTimeout(r, 50));
    put('a.txt', '2'); // the background call
    await edit('A', 'a.txt', '3');
    await stop('A');
    const id = await idOf('A');
    expect(await content(id, 'a.txt')).toBe('2');
    expect(record(id).incomplete).toBe(true);
  }, 60_000);

  test('a background call that changed nothing before an edit does not make the turn incomplete', async () => {
    put('a.txt', '1');
    await prompt('A');
    await run('PreToolUse', 'A', { tool_name: 'Bash', tool_use_id: 'k1', tool_input: { command: 'x', run_in_background: true } });
    await new Promise((r) => setTimeout(r, 50));
    await edit('A', 'a.txt', '2');
    await stop('A');
    const id = await idOf('A');
    expect(await content(id, 'a.txt')).toBe('1');
    expect(record(id).incomplete).toBeUndefined();
  }, 60_000);

  test('a file in a repo created by a shell call gets a history copy too', async () => {
    put('.keep', '');
    await prompt('A');
    await shell('A', 'k1', () => {
      put('sub/n.txt', 'n');
      execSync('git init -q', { cwd: join(proj, 'sub') });
    });
    expect((await readCopy(sdOf(proj), await idOf('A'), 'sub/n.txt'))!.existed).toBe(false);
  }, 60_000);

  test('two chats: a change inside the calls of both is in the history of the one that began first', async () => {
    put('a.txt', '1');
    await prompt('A');
    await prompt('B');
    const call = (sid: string, event: string, key: string) => run(event, sid, { tool_name: 'Bash', tool_use_id: key, tool_input: { command: 'x' } });
    await call('A', 'PreToolUse', 'a1');
    await call('B', 'PreToolUse', 'b1');
    put('a.txt', '2');
    await call('B', 'PostToolUse', 'b1');
    expect(await content(await idOf('A'), 'a.txt')).toBe('1');
  }, 60_000);

  test('an edit in another open folder has the same turnId and prompt there', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    put('b.txt', '1', proj2);
    await prompt('A', 'both folders');
    await edit('A', 'b.txt', '2', proj2);
    const id = await idOf('A');
    expect(await content(id, 'b.txt', proj2)).toBe('1');
    expect(record(id, proj2).prompt).toBe('both folders');
    await stop('A');
    expect(record(id, proj2)).toMatchObject({ how: 'finished', files: { 'b.txt': { before: sha256('1'), after: sha256('2') } } });
  });

  test('a turn without changes leaves no folder', async () => {
    put('a.txt', '1');
    await prompt('A');
    await shell('A', 'k1', () => {});
    await stop('A');
    expect(existsSync(join(sdOf(proj), 'history'))).toBe(false);
  }, 60_000);

  test('history off saves nothing', async () => {
    config({ historyMaxTurns: 0, historyMaxMB: 200 });
    put('a.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    await stop('A');
    expect(existsSync(join(sdOf(proj), 'history'))).toBe(false);
    expect((await readState(sdOf(proj))).turns!.A.prompt).toBeUndefined();
  });

  test.skipIf(process.platform === 'win32')('a link gets no history copy and the turn is incomplete', async () => {
    put('real.txt', '1');
    symlinkSync(join(proj, 'real.txt'), join(proj, 'l.txt'));
    await prompt('A');
    await preEdit('A', 'l.txt');
    const id = await idOf('A');
    expect(await readCopy(sdOf(proj), id, 'l.txt')).toBeUndefined();
    expect(record(id).incomplete).toBe(true);
  });
});

describe('the end of a turn', () => {
  test('the end of a turn records the hash of each file, and null for a deleted one', async () => {
    put('a.txt', '1');
    put('gone.txt', 'g');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    await preEdit('A', 'gone.txt');
    rmSync(join(proj, 'gone.txt'));
    await edit('A', 'new.txt', 'n');
    await stop('A');
    const r = record(await idOf('A'));
    expect(r.files).toEqual({
      'a.txt': { before: sha256('1'), after: sha256('2') },
      'gone.txt': { before: sha256('g'), after: null },
      'new.txt': { before: null, after: sha256('n') },
    });
    expect(r.how).toBe('finished');
    expect(r.endedAt).toBeGreaterThanOrEqual(r.startedAt);
    expect(r.bytes).toBeGreaterThan(0);
  });

  test('out of time: the files are left out', async () => {
    put('a.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    const id = await idOf('A');
    await endTurnHistory(sdOf(proj), proj, id, { how: 'finished', files: true, deadline: Date.now() - 1 });
    expect(record(id)).toMatchObject({ how: 'finished', files: {} });
  });

  test('the end of a session writes only the time and how', async () => {
    put('a.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    const id = await idOf('A');
    await run('SessionEnd', 'A');
    const r = record(id);
    expect(r.how).toBe('interrupted');
    expect(r.endedAt).toBeDefined();
    expect(r.files).toBeUndefined();
  });

  test("one session's end does not finish the other session's turn", async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    await prompt('B');
    await edit('B', 'b.txt', '2');
    await stop('B');
    expect(record(await idOf('A')).endedAt).toBeUndefined();
    expect(record(await idOf('B')).files).toEqual({ 'b.txt': { before: sha256('1'), after: sha256('2') } });
  });
});

describe('errors and missed changes', () => {
  test('an error while saving history does not stop the capture, and marks the turn incomplete', async () => {
    put('a.txt', '1');
    await prompt('A');
    const id = await idOf('A');
    mkdirSync(turnDir(sdOf(proj), id), { recursive: true });
    writeFileSync(join(turnDir(sdOf(proj), id), 'files'), 'in the way');
    await edit('A', 'a.txt', '2');
    expect(JSON.parse(readFileSync(baselinePath(sdOf(proj), 'a.txt'), 'utf8')).content).toBe('1');
    expect(record(id).incomplete).toBe(true);
  });

  test('a shell call while shell tracking is off marks the turn incomplete', async () => {
    config({ trackBash: false });
    await prompt('A');
    await shell('A', 'k1', () => {});
    expect(record(await idOf('A')).incomplete).toBe(true);
  });

  test('a shell call that was left open and dropped by the next prompt marks its turn incomplete', async () => {
    put('a.txt', '1');
    await prompt('A');
    await run('PreToolUse', 'A', { tool_name: 'Bash', tool_use_id: 'k1', tool_input: { command: 'x' } });
    const id = await idOf('A');
    await prompt('A');
    expect(record(id).incomplete).toBe(true);
  }, 60_000);
});

describe('trimming', () => {
  test('a turn that began while a deleted one still ran is marked incomplete', async () => {
    put('a.txt', '0');
    put('b.txt', '0');
    await prompt('A');
    await edit('A', 'a.txt', '1');
    await prompt('B');
    await edit('B', 'b.txt', '1');
    await stop('A');
    await stop('B');
    await trimHistory(sdOf(proj), { maxTurns: 1, maxBytes: 1e9, running: new Set() });
    const [left] = await ids();
    expect(record(left).incomplete).toBe(true);
  });

  const turn = async (sid: string, text: string) => {
    await prompt(sid);
    await edit(sid, 'a.txt', text);
    await stop(sid);
    return idOf(sid);
  };

  test('trimming deletes the oldest first and keeps the newest finished turn', async () => {
    config({ historyMaxTurns: 2, historyMaxMB: 200 });
    put('a.txt', '0');
    const first = await turn('A', '1');
    const second = await turn('A', '2');
    const third = await turn('A', '3');
    await prompt('A');
    expect(await ids()).toEqual([second, third]);
    expect(first).not.toBe(second);
    await trimHistory(sdOf(proj), { maxTurns: 1, maxBytes: 0, running: new Set() });
    expect(await ids()).toEqual([third]);
    expect((await fsp.readdir(join(sdOf(proj), 'history'))).length).toBe(1);
  });

  test("trimming never deletes another session's running turn, or anything newer than it", async () => {
    put('a.txt', '0');
    await prompt('A');
    await edit('A', 'a.txt', '1');
    const running = await idOf('A');
    const b = await turn('B', '2');
    config({ historyMaxTurns: 1, historyMaxMB: 200 });
    await prompt('B');
    expect(await ids()).toEqual([running, b]);
  });

  test('maxTurns 0 deletes the history folder', async () => {
    put('a.txt', '0');
    await turn('A', '1');
    config({ historyMaxTurns: 0, historyMaxMB: 200 });
    await prompt('A');
    expect(existsSync(join(sdOf(proj), 'history'))).toBe(false);
  });
});

describe('the user edits during or after a turn', () => {
  const after = async (rel = 'a.txt') => record(await idOf('A')).files![rel].after;
  const userSaves = async (rel: string, text: string) => {
    await tick();
    put(rel, text);
    recordUserSave(sdOf(proj), rel, Date.now());
  };
  const start = async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
  };

  test('a second end keeps the hashes of files the turn did not touch again', async () => {
    await start();
    await stop('A');
    put('a.txt', 'mine');
    await edit('A', 'b.txt', '2');
    await stop('A');
    expect(await after()).toBe(sha256('2'));
    expect(await after('b.txt')).toBe(sha256('2'));
  });

  test('a file the turn touches again after its end gets a new hash', async () => {
    await start();
    await stop('A');
    await edit('A', 'a.txt', '3');
    await stop('A');
    expect(await after()).toBe(sha256('3'));
  });

  test('a touch after the user changed the file leaves its hash unknown', async () => {
    await start();
    await stop('A');
    put('a.txt', 'mine');
    await edit('A', 'a.txt', 'mine and more');
    await stop('A');
    expect(await after()).toBeUndefined();
  });

  test('a shell change after the end gets a new hash, unless the user changed the file first', async () => {
    await start();
    await edit('A', 'b.txt', '2');
    await stop('A');
    put('b.txt', 'mine');
    await updateState(sdOf(proj), (st) => {
      st.running = true;
      st.turns!.A.open = true;
    });
    await shell('A', 'k1', () => {
      put('a.txt', '3');
      put('b.txt', '3');
    });
    await stop('A');
    expect(await after()).toBe(sha256('3'));
    expect(await after('b.txt')).toBeUndefined();
  }, 60_000);

  test('an editor save during the turn leaves the hash unknown', async () => {
    await start();
    await userSaves('a.txt', 'mine');
    await stop('A');
    expect(await after()).toBeUndefined();
  });

  test('an editor save before the first touch is in the copy, so the hash counts', async () => {
    put('a.txt', '1');
    await prompt('A');
    await userSaves('a.txt', 'mine');
    await tick();
    await edit('A', 'a.txt', '2');
    await stop('A');
    expect(await after()).toBe(sha256('2'));
  });

  test("another chat's prompt during the turn does not drop the record of saves", async () => {
    await start();
    await userSaves('a.txt', 'mine');
    await prompt('B');
    await stop('A');
    expect(await after()).toBeUndefined();
  });
});

describe('limits from config.json', () => {
  test('a number outside the range is clamped, not replaced by the default', async () => {
    config({ historyMaxTurns: 500, historyMaxMB: 1 });
    expect(await historyLimits(sdOf(proj))).toEqual({ maxTurns: 200, maxBytes: 10 * 1024 * 1024, known: true });
    config({ historyMaxTurns: 'many', historyMaxMB: 9999 });
    expect(await historyLimits(sdOf(proj))).toEqual({ maxTurns: 20, maxBytes: 5000 * 1024 * 1024, known: true });
    config({ historyMaxTurns: -1, historyMaxMB: -1 }); // not 0, which would delete everything
    expect(await historyLimits(sdOf(proj))).toEqual({ maxTurns: 20, maxBytes: 200 * 1024 * 1024, known: true });
  });

  test('without readable limits history is saved with the defaults and nothing is trimmed', async () => {
    config({ historyMaxTurns: 1, historyMaxMB: 200 });
    put('a.txt', '0');
    for (const t of ['1', '2']) {
      await prompt('A');
      await edit('A', 'a.txt', t);
      await stop('A');
    }
    for (const cfg of ['{"historyMax', '{"trackBash":true}']) {
      writeFileSync(join(sdOf(proj), 'config.json'), cfg);
      expect((await historyLimits(sdOf(proj))).known).toBe(false);
      const before = (await ids()).length;
      await prompt('A');
      await edit('A', 'a.txt', cfg);
      await stop('A');
      expect((await ids()).length).toBe(before + 1);
    }
  });
});

describe('copies that must not stand in for the original', () => {
  test('a refused added file that is edited later in the same turn stays blocked', async () => {
    put('old.txt', 'mine', proj2);
    await new Promise((r) => setTimeout(r, 2500));
    await prompt('A');
    await shell('A', 'k1', () => renameSync(join(proj2, 'old.txt'), join(proj, 'old.txt')));
    await edit('A', 'old.txt', 'later');
    const id = await idOf('A');
    expect(await readCopy(sdOf(proj), id, 'old.txt')).toBeUndefined();
    expect(readFileSync(copyPath(sdOf(proj), id, 'old.txt'), 'utf8')).toBe('');
  }, 60_000);

  test('the history copy of a shell change is saved also when the pending copy fails', async () => {
    put('a.txt', '1');
    await prompt('A');
    writeFileSync(join(sdOf(proj), 'baselines'), 'in the way');
    await shell('A', 'k1', () => put('a.txt', '2'));
    expect(await content(await idOf('A'), 'a.txt')).toBe('1');
  }, 60_000);

  test('a late copy into a deleted storage folder brings the records back with it', async () => {
    put('a.txt', '1');
    const turn = { turnId: turnIdOf(Date.now(), 'A'), sessionId: 'A', startedAt: Date.now(), since: Date.now(), prompt: 'p' };
    const dir = sdOf(proj);
    const sink = historySink(dir, proj, turn);
    await sink.save('a.txt', Buffer.from('1'), {});
    rmSync(dir, { recursive: true });
    await sink.save('a.txt', Buffer.from('1'), {});
    expect(existsSync(join(dir, 'project.json'))).toBe(true);
    expect(record(turn.turnId).prompt).toBe('p');
  });
});

describe('the record of a turn', () => {
  test('a missed change is noted before the folder is unlocked', async () => {
    put('a.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    const id = await idOf('A');
    await run('PreToolUse', 'A', { tool_name: 'Bash', tool_use_id: 'k1', tool_input: { command: 'x' } });
    rmSync(join(sdOf(proj), 'shadow.git'), { recursive: true, force: true }); // the diff at Stop fails
    writeFileSync(join(sdOf(proj), 'shadow.git'), 'in the way');
    let atUnlock: boolean | undefined;
    const watch = setInterval(() => {
      try {
        if (atUnlock === undefined && !JSON.parse(readFileSync(join(sdOf(proj), 'state.json'), 'utf8')).running) atUnlock = record(id).incomplete === true;
      } catch {
        // being replaced
      }
    }, 0);
    await stop('A');
    clearInterval(watch);
    expect(record(id).incomplete).toBe(true);
    if (atUnlock !== undefined) expect(atUnlock).toBe(true);
  }, 60_000);

  test('a late mark does not overwrite the end of the turn', async () => {
    put('a.txt', '1');
    await prompt('A');
    await edit('A', 'a.txt', '2');
    const id = await idOf('A');
    const turn = turnOf('A', (await readState(sdOf(proj))).turns!.A)!;
    await Promise.all([
      endTurnHistory(sdOf(proj), proj, id, { how: 'interrupted', files: true, deadline: Date.now() + 5000 }),
      ...Array.from({ length: 5 }, () => markIncomplete(sdOf(proj), proj, turn)),
    ]);
    expect(record(id)).toMatchObject({ incomplete: true, how: 'interrupted' });
  });

  test('a clock that went back does not put a new turn before an older one', async () => {
    put('a.txt', '1');
    await prompt('A');
    const ahead = Date.now() + 3_600_000;
    await updateState(sdOf(proj), (st) => {
      st.turns!.A.startedAt = ahead;
    });
    await prompt('A');
    await edit('A', 'a.txt', '2');
    const entry = (await readState(sdOf(proj))).turns!.A;
    expect(entry.startedAt).toBeLessThan(ahead); // the review keeps the real time
    expect(await ids()).toEqual([turnIdOf(ahead + 1, 'A')]);
    await shell('A', 'k1', () => put('new.txt', 'n'));
    await run('Interrupt', 'A');
    expect((await readCopy(sdOf(proj), turnIdOf(ahead + 1, 'A'), 'new.txt'))!.existed).toBe(false);
    expect(record(turnIdOf(ahead + 1, 'A')).endedAt).toBeGreaterThanOrEqual(ahead + 1);
  }, 60_000);

  test('a start far in the future is not followed', async () => {
    put('a.txt', '1');
    await prompt('A');
    await updateState(sdOf(proj), (st) => {
      st.turns!.A.startedAt = Date.now() + 3 * 86_400_000;
    });
    await prompt('A');
    await edit('A', 'a.txt', '2');
    expect(Number((await ids())[0].slice(0, 13))).toBeLessThanOrEqual(Date.now());
  });
});

describe('trimming entries without copies and leftovers', () => {
  const limits = { maxBytes: 1e9, running: new Set<string>() };
  const turnAt = (at: number, sid = 'A') => ({ turnId: turnIdOf(at, sid), sessionId: sid, startedAt: at, since: at, prompt: 'p' });
  const saved = async (at: number, sid = 'A') => {
    await historySink(sdOf(proj), proj, turnAt(at, sid)).save('a.txt', Buffer.from('x'), {});
    await endTurnHistory(sdOf(proj), proj, turnIdOf(at, sid), { how: 'finished', files: false, deadline: Date.now() + 5000 });
    return turnIdOf(at, sid);
  };
  const empty = async (at: number) => {
    await markIncomplete(sdOf(proj), proj, turnAt(at));
    await endTurnHistory(sdOf(proj), proj, turnIdOf(at, 'A'), { how: 'finished', files: false, deadline: Date.now() + 5000 });
    return turnIdOf(at, 'A');
  };

  test('entries without copies do not push out real ones', async () => {
    const a = await saved(1000);
    const b = await saved(2000);
    const c = await empty(3000);
    const d = await empty(4000);
    await trimHistory(sdOf(proj), { ...limits, maxTurns: 2 });
    expect(await ids()).toEqual([a, b, c, d]);
  });

  test('entries without copies are limited too, and the next entry keeps their warning', async () => {
    const a = await saved(1000);
    await empty(2000);
    const c = await empty(3000);
    const e = await empty(3500);
    const d = await saved(4000);
    await trimHistory(sdOf(proj), { ...limits, maxTurns: 2 });
    expect(await ids()).toEqual([a, c, e, d]);
    expect(record(c).incomplete).toBe(true);
  });

  test('trimming a turn without an end marks the turns that ran beside it', async () => {
    const old = Date.now() - 86_400_000;
    await historySink(sdOf(proj), proj, turnAt(old, 'B')).save('a.txt', Buffer.from('x'), {});
    const a = await saved(old + 1000);
    for (const p of [turnDir(sdOf(proj), turnIdOf(old, 'B')), join(turnDir(sdOf(proj), turnIdOf(old, 'B')), 'files'), join(turnDir(sdOf(proj), turnIdOf(old, 'B')), 'turn.json')]) {
      await fsp.utimes(p, old / 1000, old / 1000);
    }
    await trimHistory(sdOf(proj), { ...limits, maxTurns: 1 });
    expect(await ids()).toEqual([a]);
    expect(record(a).incomplete).toBe(true);
  });

  test('trimming deletes a restore that was stopped while it saved, when it is old', async () => {
    const history = join(sdOf(proj), 'history');
    const stale = join(history, '0000000001000-restore0', 'files');
    const fresh = join(history, `${String(Date.now()).padStart(13, '0')}-restore0`, 'files');
    mkdirSync(stale, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    for (const p of [stale, path.dirname(stale)]) await fsp.utimes(p, 1, 1);
    await trimHistory(sdOf(proj), { ...limits, maxTurns: 20 });
    expect(existsSync(path.dirname(stale))).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});
