import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/** The thin part only: the setting, the feed and the stores. */
const vs = vi.hoisted(() => ({ on: false, found: 0 }));
vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({ get: (_k: string, d: unknown) => (_k === 'aiSummary' ? vs.on : d) }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  extensions: {
    get all() {
      vs.found++;
      return [];
    },
  },
}));

import type { RunResult } from '../../src/commitMsg/claudeCli';
import { createSummarizer, oneLine, registerHistorySummary, type SummaryDeps } from '../../src/history/aiSummary';
import { encodeContent } from '../../src/hook/capture';
import { copyPath, summaryPath, turnIdOf, turnPath } from '../../src/shared/history';
import { sha256 } from '../../src/shared/record';
import { listHistory, type HistoryEntry } from '../../src/store/history';

const T = 1_766_000_000_000;
let project: string;
let sd: string;
let asked: string[];
let logged: string[];
let reloads: number;
let answer: RunResult;

beforeEach(() => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cr-summary-'));
  project = path.join(root, 'project');
  sd = path.join(root, 'storage');
  mkdirSync(project);
  asked = [];
  logged = [];
  reloads = 0;
  answer = { ok: true, structured: { summary: 'Added a **login** page.' }, costUsd: 0 };
  vs.on = false;
  vs.found = 0;
});
afterEach(() => rmSync(path.dirname(project), { recursive: true, force: true }));

const put = (file: string, text: string | Buffer) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** A finished prompt: for each file the content before (undefined: new) and after, written to the project. */
function turn(files: Record<string, [string | Buffer | undefined, string | Buffer]>, endedAt: number | null = T + 100, startedAt = T): string {
  const id = turnIdOf(startedAt, 'S');
  const hashes: Record<string, { before: string | null; after: string }> = {};
  for (const [relPath, [before, after]] of Object.entries(files)) {
    const buf = before === undefined ? undefined : Buffer.from(before);
    put(copyPath(sd, id, relPath), JSON.stringify({ version: 1, relPath, ...encodeContent(buf), capturedAt: new Date(startedAt).toISOString() }));
    put(path.join(project, relPath), after);
    hashes[relPath] = { before: buf ? sha256(buf) : null, after: sha256(Buffer.from(after)) };
  }
  put(turnPath(sd, id), JSON.stringify({ version: 1, turnId: id, kind: 'turn', startedAt, endedAt: endedAt ?? undefined, prompt: 'p', files: hashes }));
  return id;
}

async function deps(over: Partial<SummaryDeps> = {}): Promise<SummaryDeps> {
  const entries: HistoryEntry[] = await listHistory(sd);
  return {
    now: () => T,
    folders: () => [{ projectDir: project, storageDir: sd, entries: () => entries }],
    enabled: () => true,
    running: () => false,
    ask: async (diff) => (asked.push(diff), answer),
    reload: async () => void reloads++,
    log: (m) => void logged.push(m),
    ...over,
  };
}
/** The clock is read once, when the summarizer starts: T, before the turns of these tests ended. */
const run = async (over: Partial<SummaryDeps> = {}) => createSummarizer(await deps(over)).check();
const summaryOf = (id: string) => (existsSync(summaryPath(sd, id)) ? JSON.parse(readFileSync(summaryPath(sd, id), 'utf8')) : undefined);

describe('history summary', () => {
  test('writes one plain sentence about the diff and reloads the history', async () => {
    const id = turn({ 'a.ts': ['one\n', 'two\n'], 'new.ts': [undefined, 'hello\n'] });
    await run();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('-one');
    expect(asked[0]).toContain('+two');
    expect(asked[0]).toContain('+hello');
    expect(summaryOf(id)).toEqual({ version: 1, text: 'Added a login page.' });
    expect(reloads).toBe(1);
  });

  test('no model call and nothing read while the setting is off', async () => {
    const id = turn({ 'a.ts': ['one\n', 'two\n'] });
    const entries = vi.fn(() => []);
    await run({ enabled: () => false, folders: () => [{ projectDir: project, storageDir: sd, entries }] });
    expect(entries).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    expect(summaryOf(id)).toBeUndefined();
  });

  test('not while Claude runs', async () => {
    turn({ 'a.ts': ['one\n', 'two\n'] });
    await run({ running: () => true });
    expect(asked).toEqual([]);
  });

  test('never for a turn that had ended before the start, or has not ended', async () => {
    turn({ 'a.ts': ['one\n', 'two\n'] }, T - 1);
    turn({ 'b.ts': ['one\n', 'two\n'] }, null, T + 5);
    await run();
    expect(asked).toEqual([]);
  });

  test('one try per turn, also after a failure and in a second window', async () => {
    const id = turn({ 'a.ts': ['one\n', 'two\n'] });
    answer = { ok: false, error: 'no\nlogin' };
    const s = createSummarizer(await deps());
    await s.check();
    await s.check();
    await run(); // another window
    expect(asked).toHaveLength(1);
    expect(logged).toEqual(['history summary: no login']);
    expect(summaryOf(id)).toBeUndefined();
  });

  test('at most one model call at a time', async () => {
    turn({ 'a.ts': ['one\n', 'two\n'] });
    turn({ 'b.ts': ['one\n', 'two\n'] }, T + 200, T + 5);
    let active = 0;
    let most = 0;
    const s = createSummarizer(
      await deps({
        ask: async () => {
          most = Math.max(most, ++active);
          await new Promise((r) => setTimeout(r, 20));
          active--;
          asked.push('');
          return answer;
        },
      }),
    );
    await Promise.all([s.check(), s.check()]);
    expect(asked).toHaveLength(2);
    expect(most).toBe(1);
  });

  test('binary files and files that look like secrets send no content', async () => {
    turn({ '.env': ['KEY=old\n', 'KEY=hunter2\n'], 'keys/server.pem': [undefined, 'PRIVATE\n'], 'x.bin': [undefined, Buffer.from([0, 1, 2])], 'a.ts': ['one\n', 'two\n'] });
    await run();
    expect(asked[0]).not.toContain('hunter2');
    expect(asked[0]).not.toContain('PRIVATE');
    expect(asked[0]).toContain('.env (secret file, name only)');
    expect(asked[0]).toContain('x.bin (binary)');
    expect(asked[0]).toContain('+two');
  });

  test('a file that changed again after the prompt is left out; with nothing left there is no call', async () => {
    turn({ 'a.ts': ['one\n', 'two\n'] });
    writeFileSync(path.join(project, 'a.ts'), 'the user wrote this\n');
    await run();
    expect(asked).toEqual([]);
  });

  test('a file whose result was not recorded is not sent', async () => {
    const id = turn({ 'a.ts': ['one\n', 'two\n'] });
    put(turnPath(sd, id), JSON.stringify({ version: 1, turnId: id, kind: 'turn', startedAt: T, endedAt: T + 100, prompt: 'p' }));
    writeFileSync(path.join(project, 'a.ts'), 'the user wrote this\n');
    await run();
    expect(asked).toEqual([]);
  });

  test('a turn folder that is gone when the answer arrives is not made again', async () => {
    const id = turn({ 'a.ts': ['one\n', 'two\n'] });
    const dir = path.dirname(summaryPath(sd, id));
    await run({ ask: async () => (rmSync(dir, { recursive: true }), answer) });
    expect(existsSync(dir)).toBe(false);
  });

  test('a long diff is cut to the size limit of commit messages', async () => {
    const files: Record<string, [string, string]> = {};
    for (let i = 0; i < 20; i++) files[`f${i}.txt`] = ['', `${'x'.repeat(100)}\n`.repeat(200)];
    turn(files);
    await run();
    expect(asked[0].length).toBeLessThan(65_000);
    expect(asked[0]).toContain('(diff too large)');
  });

  test('oneLine: one line, no markup, at most 200 characters', () => {
    expect(oneLine('## Added `foo()` to\n**bar** ([docs](http://x)).')).toBe('Added foo() to bar (docs).');
    expect(oneLine('- Renamed __init__ and Array<T>')).toBe('Renamed __init__ and Array<T>');
    expect(oneLine('y'.repeat(500))).toHaveLength(200);
    expect(oneLine('   ')).toBe('');
  });

  test('with the setting off the extension reads nothing and looks for no Claude', async () => {
    const entries = vi.fn(() => []);
    const none = () => ({ dispose() {} });
    const folder = { uri: { fsPath: project, toString: () => project } };
    const ctx = { subscriptions: [] as { dispose(): void }[] };
    registerHistorySummary(ctx as never, { folders: () => [folder], running: false, onDidChange: none } as never, { entries, onDidChange: none, reload: async () => {} } as never, { appendLine() {} } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect(entries).not.toHaveBeenCalled();
    expect(vs.found).toBe(0);
    for (const s of ctx.subscriptions) s.dispose();
  });
});
