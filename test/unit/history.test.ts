import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { encodeContent } from '../../src/hook/capture';
import { contentTime, copyPath, cutPrompt, historyDir, isTurnId, parseTurnRecord, removedPendingPath, restoreIdOf, summaryPath, turnIdOf, turnPath } from '../../src/shared/history';
import { storageDirFor } from '../../src/shared/paths';
import { recordHash, sha256 } from '../../src/shared/record';
import type { BaselineRecord, TurnRecord } from '../../src/shared/types';
import { historySize, listHistory, listTurns, readAfter, readCopy } from '../../src/store/history';
import { HistoryFeed } from '../../src/ui/historyFeed';

const T = 1_766_000_000_000;
let sd: string;

beforeEach(() => {
  sd = mkdtempSync(path.join(os.tmpdir(), 'cr-history-'));
});
afterEach(() => rmSync(sd, { recursive: true, force: true }));

const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const rec = (relPath: string, content: string | undefined, at: number, extra: Partial<BaselineRecord> = {}): BaselineRecord => ({
  version: 1,
  relPath,
  ...encodeContent(content === undefined ? undefined : Buffer.from(content)),
  capturedAt: new Date(at).toISOString(),
  ...extra,
});
/** One stored turn: its copies, and its turn.json unless `turn` is null. */
function turn(startedAt: number, copies: Record<string, string | undefined>, turnJson: Partial<TurnRecord> | null = {}, id = turnIdOf(startedAt, 'S')): string {
  for (const [relPath, content] of Object.entries(copies)) put(copyPath(sd, id, relPath), JSON.stringify(rec(relPath, content, startedAt + 10)));
  if (turnJson) {
    const kind = id.endsWith('restore0') ? 'restore' : 'turn';
    put(turnPath(sd, id), JSON.stringify({ version: 1, turnId: id, kind, startedAt, prompt: 'p', ...turnJson }));
  }
  return id;
}

describe('names', () => {
  test('a turn id sorts by time, and is the same for the same session and start', () => {
    const a = turnIdOf(T, 'S');
    expect(a).toBe(turnIdOf(T, 'S'));
    expect(a).not.toBe(turnIdOf(T, 'other'));
    expect(a < turnIdOf(T + 1, 'S')).toBe(true);
    expect(turnIdOf(5, 'S') < a).toBe(true);
    expect([a, turnIdOf(0, undefined), restoreIdOf(T)].every(isTurnId)).toBe(true);
    expect(['x', '.', `${a}x`, 'tmp-123'].some(isTurnId)).toBe(false);
  });

  test('cutPrompt: one line, without editor blocks, at most 500 characters, no half emoji', () => {
    expect(cutPrompt('  Fix\n\tthe   bug ')).toBe('Fix the bug');
    expect(cutPrompt('<ide_selection>secret\ncode</ide_selection>Fix <ide_opened_file>a.ts</ide_opened_file>it')).toBe('Fix it');
    expect(cutPrompt('a <b>bold</b> word')).toBe('a <b>bold</b> word');
    expect(cutPrompt('x'.repeat(900))).toHaveLength(500);
    expect(cutPrompt('x'.repeat(499) + '\u{1F600}')).toBe('x'.repeat(499));
  });

  test('contentTime: contentAt, else capturedAt', () => {
    expect(contentTime(rec('a', '1', T))).toBe(T);
    expect(contentTime(rec('a', '1', T, { contentAt: T - 500 }))).toBe(T - 500);
    expect(contentTime({ ...rec('a', '1', T), capturedAt: '?' })).toBeNaN();
  });

  test('recordHash equals the hash of the bytes of the file', () => {
    const bin = Buffer.from([0, 1, 2, 255]);
    expect(recordHash(rec('a', 'h\u00e9\r\n', T))).toBe(sha256(Buffer.from('h\u00e9\r\n')));
    expect(recordHash({ ...rec('a', '', T), ...encodeContent(bin) })).toBe(sha256(bin));
    expect(recordHash(rec('a', undefined, T))).toBeNull();
  });

  test('parseTurnRecord refuses damaged text, another turn and another kind', () => {
    const id = turnIdOf(T, 'S');
    const good = { version: 1, turnId: id, kind: 'turn', startedAt: T, prompt: 'p' };
    expect(parseTurnRecord(JSON.stringify(good), id)).toMatchObject(good);
    expect(parseTurnRecord(JSON.stringify({ ...good, prompt: 5, files: [] }), id)).toMatchObject({ prompt: '', files: undefined });
    for (const bad of ['', '{', 'null', JSON.stringify({ ...good, version: 2 }), JSON.stringify({ ...good, turnId: 'x' }), JSON.stringify({ ...good, kind: 'restore' }), JSON.stringify({ ...good, startedAt: 'x' })]) {
      expect(parseTurnRecord(bad, id)).toBeUndefined();
    }
  });
});

describe('listHistory', () => {
  test('no history folder: nothing', async () => {
    expect(await listHistory(sd)).toEqual([]);
    expect(await historySize(sd)).toEqual({ turns: 0, restores: 0, bytes: 0 });
  });

  test('a finished turn is described by its turn.json: the copies are not read', async () => {
    const id = turn(T, { 'b.txt': '1', 'a.txt': undefined, 'c.txt': '1', 'same.txt': '1' }, {
      endedAt: T + 100,
      files: { 'b.txt': { before: 'h1', after: 'h2' }, 'a.txt': { before: null, after: 'h2' }, 'c.txt': { before: 'h1', after: null }, 'same.txt': { before: 'h1', after: 'h1' } },
    });
    put(copyPath(sd, id, 'b.txt'), '{ damaged');
    const [e] = await listHistory(sd);
    expect(e.files).toEqual([{ relPath: 'a.txt', status: 'added' }, { relPath: 'b.txt', status: 'modified' }, { relPath: 'c.txt', status: 'deleted' }]);
    expect(e.unreadable).toBe(0);
  });

  test('a running turn, and a file without an entry in turn.json, are read from the copies', async () => {
    const id = turn(T, { 'b.txt': '1', 'a.txt': undefined, 'bad.txt': '1' });
    put(copyPath(sd, id, 'bad.txt'), '{ damaged');
    expect(await listHistory(sd)).toMatchObject([{ files: [{ relPath: 'a.txt', status: 'added' }, { relPath: 'b.txt', status: 'modified' }], unreadable: 1 }]);
  });

  test('newest first; other names in the folder are ignored; a summary is added', async () => {
    const a = turn(T, { 'a.txt': '1' });
    const b = turn(T + 1000, { 'a.txt': '2' });
    mkdirSync(path.join(historyDir(sd), 'tmp-x'));
    put(path.join(historyDir(sd), 'note.txt'), 'x');
    put(summaryPath(sd, a), JSON.stringify({ version: 1, text: 'Adds a page.' }));
    put(summaryPath(sd, b), '{');
    const list = await listHistory(sd);
    expect(list.map((e) => [e.record.turnId, e.summary])).toEqual([[b, undefined], [a, 'Adds a page.']]);
  });

  test('a turn that changed nothing is left out, unless changes may be missing', async () => {
    const files = { 'a.txt': { before: 'h', after: 'h' } };
    turn(T, { 'a.txt': '1' }, { files });
    expect(await listHistory(sd)).toEqual([]);
    turn(T, { 'a.txt': '1' }, { files, incomplete: true });
    expect(await listHistory(sd)).toHaveLength(1);
  });

  test('a damaged or missing turn.json: the copies still count, and the turn is incomplete', async () => {
    const a = turn(T, { 'a.txt': '1' }, null);
    const b = turn(T + 1000, { 'a.txt': '2' }, null);
    put(turnPath(sd, b), '{ damaged');
    turn(T + 2000, {}, null);
    mkdirSync(path.join(historyDir(sd), turnIdOf(T + 3000, 'S')));
    const list = await listHistory(sd);
    expect(list.map((e) => [e.record.turnId, e.record.startedAt, e.record.incomplete, e.record.prompt])).toEqual([[b, T + 1000, true, ''], [a, T, true, '']]);
  });

  test('a restore without turn.json changed nothing: it is not history', async () => {
    turn(T, { 'a.txt': '1' }, null, restoreIdOf(T));
    expect(await listTurns(sd)).toEqual([]);
    const id = turn(T + 1, { 'a.txt': '1' }, {}, restoreIdOf(T + 1));
    put(removedPendingPath(sd, id, 'a.txt'), JSON.stringify(rec('a.txt', '0', T)));
    expect(await listTurns(sd)).toMatchObject([{ record: { kind: 'restore' }, copies: [expect.any(String)], pending: [expect.any(String)] }]);
  });

  test('a history folder that cannot be listed is an error, not "no history"', async () => {
    writeFileSync(historyDir(sd), 'a file');
    await expect(listHistory(sd)).rejects.toThrow();
    await expect(historySize(sd)).rejects.toThrow();
  });
});

describe('copies', () => {
  test('readCopy: undefined for a missing, damaged, wrong or timeless copy', async () => {
    const id = turn(T, { 'a.txt': '1' });
    expect((await readCopy(sd, id, 'a.txt'))!.content).toBe('1');
    expect(await readCopy(sd, id, 'none.txt')).toBeUndefined();
    put(copyPath(sd, id, 'b.txt'), JSON.stringify(rec('a.txt', '1', T)));
    put(copyPath(sd, id, 'c.txt'), JSON.stringify({ ...rec('c.txt', '1', T), capturedAt: '?' }));
    expect(await readCopy(sd, id, 'b.txt')).toBeUndefined();
    expect(await readCopy(sd, id, 'c.txt')).toBeUndefined();
  });

  test('readAfter: the next copy by time, also of a restore; "current" after the last one', async () => {
    const a = turn(T, { 'a.txt': '1', 'b.txt': 'b' });
    turn(T + 1000, { 'b.txt': 'b2' });
    const c = turn(T + 2000, { 'a.txt': '2' });
    const r = turn(T + 3000, { 'a.txt': '3' }, {}, restoreIdOf(T + 3000));
    expect(await readAfter(sd, a, 'a.txt')).toMatchObject({ content: '2' });
    expect(await readAfter(sd, c, 'a.txt')).toMatchObject({ content: '3' });
    expect(await readAfter(sd, r, 'a.txt')).toBe('current');
    expect(await readAfter(sd, a, 'none.txt')).toBeUndefined();
  });

  test('readAfter: a copy that a longer, older turn made later counts too', async () => {
    const old = turn(T, {}, {}, turnIdOf(T, 'other'));
    put(copyPath(sd, old, 'a.txt'), JSON.stringify(rec('a.txt', '2', T + 5000)));
    const mine = turn(T + 1000, { 'a.txt': '1' });
    expect(await readAfter(sd, mine, 'a.txt')).toMatchObject({ content: '2' });
    expect(await readAfter(sd, old, 'a.txt')).toBe('current');
  });

  test('readAfter: a damaged copy that may be the next one makes it unknown; a later one does not', async () => {
    const a = turn(T, { 'a.txt': '1' });
    const b = turn(T + 1000, { 'a.txt': '2' });
    const c = turn(T + 2000, { 'a.txt': '3' });
    put(copyPath(sd, c, 'a.txt'), '{');
    expect(await readAfter(sd, a, 'a.txt')).toMatchObject({ content: '2' });
    expect(await readAfter(sd, b, 'a.txt')).toBeUndefined();
    put(copyPath(sd, b, 'a.txt'), '{');
    expect(await readAfter(sd, a, 'a.txt')).toBeUndefined();
  });

  test('historySize counts prompts and restores, with the stored size or the size of the copies', async () => {
    turn(T, { 'a.txt': '1' }, { bytes: 1000 });
    turn(T + 1, { 'a.txt': '1' });
    turn(T + 2, { 'a.txt': '1' }, { bytes: 5 }, restoreIdOf(T + 2));
    const copy = JSON.stringify(rec('a.txt', '1', T + 11)).length;
    expect(await historySize(sd)).toEqual({ turns: 2, restores: 1, bytes: 1005 + copy });
  });
});

describe('HistoryFeed', () => {
  const home = process.env.CLAUDE_REVIEW_HOME;
  afterEach(() => {
    if (home === undefined) delete process.env.CLAUDE_REVIEW_HOME;
    else process.env.CLAUDE_REVIEW_HOME = home;
  });

  test('reads again when a turn starts or ends, not for every tool call; reload always reads', async () => {
    process.env.CLAUDE_REVIEW_HOME = sd;
    const root = sd;
    const project = path.join(root, 'proj');
    sd = storageDirFor(project);
    const folder = { uri: { fsPath: project, toString: () => 'file:///proj' }, name: 'proj', index: 0 } as never;
    const state = { running: false, stateUpdatedAt: '1', turnStartedAt: 1 };
    const listeners = new Set<() => void>();
    let folders = [folder];
    const set = { folders: () => folders, storeFor: () => state, onDidChange: (l: () => void) => (listeners.add(l), { dispose: () => void listeners.delete(l) }) };
    const fire = async () => {
      for (const l of listeners) l();
      await new Promise((r) => setTimeout(r, 300)); // long enough on a busy PC
    };
    const feed = new HistoryFeed(set);
    let events = 0;
    feed.onDidChange(() => events++);
    try {
      await fire();
      expect([feed.entries(folder), events]).toEqual([[], 0]);

      const id = turn(T, { 'a.txt': '1' });
      await fire();
      expect(events).toBe(1); // the state is the same, the new entry is seen
      Object.assign(state, { running: true, stateUpdatedAt: '2', turnStartedAt: 2 });
      await fire();
      expect([feed.entries(folder).length, events]).toEqual([1, 1]);
      expect(feed.find({ folderKey: 'file:///proj', turnId: id })?.entry.record.turnId).toBe(id);
      expect(feed.find({ folderKey: 'file:///proj', turnId: 'x' })).toBeUndefined();

      put(copyPath(sd, id, 'b.txt'), JSON.stringify(rec('b.txt', '1', T)));
      state.stateUpdatedAt = '3'; // a tool call
      await fire();
      expect(events).toBe(1);
      turn(T + 1000, { 'a.txt': '2' });
      await feed.reload();
      expect([feed.entries(folder).length, events]).toEqual([2, 2]);

      folders = [];
      await fire();
      expect(events).toBe(3);
    } finally {
      feed.dispose();
      sd = root;
    }
    expect(listeners.size).toBe(0);
    expect(existsSync(sd)).toBe(true);
  });
});

describe('HistoryFeed: changes without a new state', () => {
  const home = process.env.CLAUDE_REVIEW_HOME;
  let root: string;
  let feed: HistoryFeed | undefined;
  const listeners = new Set<() => void>();
  const state = { running: false, stateUpdatedAt: '1', turnStartedAt: 1 };
  let folder: never;

  beforeEach(() => {
    root = sd;
    // libuv asserts when a watched path has a short 8.3 name, which the temporary folder of Windows can have.
    root = sd = realpathSync.native(sd);
    process.env.CLAUDE_REVIEW_HOME = root;
    const project = path.join(root, 'proj');
    sd = storageDirFor(project);
    mkdirSync(sd, { recursive: true });
    folder = { uri: { fsPath: project, toString: () => 'file:///proj' }, name: 'proj', index: 0 } as never;
    Object.assign(state, { running: false, stateUpdatedAt: '1', turnStartedAt: 1 });
  });
  afterEach(() => {
    feed?.dispose();
    listeners.clear();
    sd = root;
    if (home === undefined) delete process.env.CLAUDE_REVIEW_HOME;
    else process.env.CLAUDE_REVIEW_HOME = home;
  });

  const make = (platform: NodeJS.Platform) => {
    const set = { folders: () => [folder], storeFor: () => state, onDidChange: (l: () => void) => (listeners.add(l), { dispose: () => void listeners.delete(l) }) };
    return (feed = new HistoryFeed(set, undefined, platform));
  };
  const wait = () => new Promise((r) => setTimeout(r, 500));
  const fire = async () => {
    for (const l of listeners) l();
    await wait();
  };

  test('a prompt of one chat that ends while another works is shown as ended', async () => {
    Object.assign(state, { running: true });
    const a = turn(T, { 'a.txt': '1' });
    const f = make('win32');
    await wait();
    expect(f.entries(folder)[0].record.endedAt).toBeUndefined();
    put(turnPath(sd, a), JSON.stringify({ version: 1, turnId: a, kind: 'turn', startedAt: T, prompt: 'p', endedAt: T + 5 }));
    state.stateUpdatedAt = '2'; // the other chat still works
    await fire();
    expect(f.entries(folder)[0].record.endedAt).toBe(T + 5);
  });

  test('a restore of another window is seen with the next change of the storage folder', async () => {
    const f = make('win32');
    await wait();
    turn(T, { 'a.txt': '1' }, {}, restoreIdOf(T));
    await fire();
    expect(f.entries(folder)).toHaveLength(1);
  });

  test('on Linux it watches the history folder itself, also after it was deleted', async () => {
    const f = make('linux');
    const poll = { timeout: 15_000 }; // file events come late on a busy machine
    const shows = (n: number) => vi.waitFor(() => expect(f.entries(folder)).toHaveLength(n), poll);
    const watched = (...dirs: string[]) =>
      vi.waitFor(() => expect([...(f as unknown as { watchers: Map<string, unknown> }).watchers.keys()]).toEqual(expect.arrayContaining(dirs)), poll);
    await wait();
    const first = turn(T, { 'a.txt': '1' }, null, restoreIdOf(T));
    await fire(); // the storage folder's watch reports the new history folder
    await watched(historyDir(sd), path.dirname(turnPath(sd, first)));
    expect(f.entries(folder)).toHaveLength(0);
    put(turnPath(sd, first), JSON.stringify({ version: 1, turnId: first, kind: 'restore', startedAt: T, prompt: 'p' }));
    await shows(1); // no event from outside
    turn(T + 1000, { 'a.txt': '2' });
    await shows(2);
    rmSync(historyDir(sd), { recursive: true, force: true });
    await shows(0);
    turn(T + 2000, { 'a.txt': '3' });
    await fire();
    await watched(historyDir(sd));
    turn(T + 3000, { 'a.txt': '4' });
    await shows(2);
    f.dispose();
    rmSync(historyDir(sd), { recursive: true, force: true });
  }, 60_000);
});

test('readAfter: a copy is never older than its turn', async () => {
  const first = turn(T, { a: '0' });
  const second = turn(T + 1000, {});
  put(copyPath(sd, second, 'a'), JSON.stringify(rec('a', '1', T - 2000)));
  expect(await readAfter(sd, first, 'a')).toMatchObject({ content: '1' });
});

