// What older versions stored must stay readable, and what a newer version stored must be left alone.
// The fixtures are the real output of the hooks of those versions: scripts/make-storage-fixture.mjs.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { trimHistory } from '../../src/hook/historyWriter';
import { runHook } from '../../src/hook/hook';
import { keepPendingBaselines } from '../../src/shared/keep';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import { MSG_NEWER_DATA } from '../../src/shared/record';
import { holdsNewerData, listHistory, listTurns } from '../../src/store/history';
import { nodeFileIO } from '../../src/store/io';
import { deleteStorage, listStorage, pruneStorage } from '../../src/store/storageAdmin';
import { ReviewStore } from '../../src/store/store';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'storage');
const VERSIONS = ['0.4.1', '0.5.0', '0.6.0', '0.7.1', '0.8.0'];
const WITH_HISTORY = ['0.7.1', '0.8.0'];
const DAY = 86_400_000;

interface Manifest {
  history: number;
  pending: string[];
  files: Record<string, { start: string | null; before: string | null; now: string | null }>;
}

let project: string;
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  project = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'cr-freeze-proj-')));
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'cr-freeze-home-')));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home, CLAUDE_PROJECT_DIR: project };
});
afterEach(() => {
  for (const d of [project, home]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(full) : [full];
  });
}

/** Puts the fixture of one version under the storage id of this test's project, and the project as that run left it. */
function setup(version: string): { manifest: Manifest; storage: string } {
  const manifest = JSON.parse(readFileSync(path.join(FIXTURES, version, 'manifest.json'), 'utf8')) as Manifest;
  const storage = storageDirFor(project, env);
  const from = path.join(FIXTURES, version, 'storage');
  const inJson = (s: string) => JSON.stringify(s).slice(1, -1);
  for (const file of filesUnder(from)) {
    const to = path.join(storage, path.relative(from, file));
    mkdirSync(path.dirname(to), { recursive: true });
    const text = readFileSync(file, 'utf8')
      .replaceAll('<PROJECT>', () => inJson(project))
      .replaceAll('<STORAGE>', () => inJson(storage))
      .replaceAll('<HOME>', () => inJson(home));
    writeFileSync(to, text);
  }
  for (const [rel, f] of Object.entries(manifest.files)) {
    if (f.now === null) continue;
    mkdirSync(path.dirname(path.join(project, rel)), { recursive: true });
    writeFileSync(path.join(project, rel), Buffer.from(f.now, 'base64'));
  }
  return { manifest, storage };
}

const openStore = (storage: string) => new ReviewStore({ projectDir: project, storageDir: storage, io: nodeFileIO });

/** The bytes of a project file as base64; null when there is none. */
function onDisk(rel: string): string | null {
  const file = path.join(project, rel);
  return existsSync(file) ? readFileSync(file).toString('base64') : null;
}

function expectFiles(manifest: Manifest, state: 'start' | 'before' | 'now'): void {
  for (const [rel, f] of Object.entries(manifest.files)) expect(onDisk(rel), rel).toBe(f[state]);
}

const hook = (event: string, input: Record<string, unknown> = {}) =>
  runHook(['--claude-review', event], JSON.stringify({ session_id: 'demo-session-2', cwd: project, ...input }), env);

/** A later prompt of the current hook: one edit and one shell call. */
async function newPrompt(): Promise<void> {
  await hook('UserPromptSubmit', { prompt: 'One more change' });
  const edit = { tool_name: 'Edit', tool_input: { file_path: path.join(project, 'src/app.ts') }, tool_use_id: 'toolu_new_1' };
  await hook('PreToolUse', edit);
  writeFileSync(path.join(project, 'src/app.ts'), 'export const a = 99;\n');
  await hook('PostToolUse', edit);
  const shell = { tool_name: 'Bash', tool_input: { command: 'sh more.sh' }, tool_use_id: 'toolu_new_2' };
  await hook('PreToolUse', shell);
  writeFileSync(path.join(project, 'data.txt'), 'changed by the new shell call\n');
  await hook('PostToolUse', shell);
  await hook('Stop');
}

describe.each(VERSIONS)('storage written by %s', (version) => {
  test('every change is still listed as pending', async () => {
    const { manifest, storage } = setup(version);
    const store = openStore(storage);
    await store.refresh();
    expect(store.running).toBe(false);
    expect(store.newerData).toBe(false);
    expect(store.files.map((f) => f.relPath)).toEqual(manifest.pending);
    const status = Object.fromEntries(store.files.map((f) => [f.relPath, f.status]));
    expect(status['new.txt']).toBe('added');
    expect(status['old.txt']).toBe('deleted');
    expect(status['windows.txt']).toBe('modified');
    expect(store.files.find((f) => f.relPath === 'logo.bin')?.kind).toBe('binary');
  });

  test('Undo All gives back the exact bytes', async () => {
    const { manifest, storage } = setup(version);
    const store = openStore(storage);
    await store.rejectAll();
    for (const rel of manifest.pending) {
      // The file of the interrupted prompt has its own copy, from before that prompt.
      const want = rel === 'src/first.txt' ? manifest.files[rel].start : manifest.files[rel].before;
      expect(onDisk(rel), rel).toBe(want);
    }
    expect(store.files).toEqual([]);
  });

  test('Keep All removes the copies and leaves the files', async () => {
    const { manifest, storage } = setup(version);
    const store = openStore(storage);
    await store.acceptAll();
    expect(store.files).toEqual([]);
    expectFiles(manifest, 'now');
  });

  test('History lists what that version saved, and going back gives the exact bytes', async () => {
    const { manifest, storage } = setup(version);
    const entries = await listHistory(storage);
    expect(entries.length).toBe(manifest.history);
    expect(manifest.history).toBe(WITH_HISTORY.includes(version) ? 2 : 0);
    if (entries.length === 0) return;
    expect(entries[0].unreadable).toBe(0);
    expect(entries[0].record.prompt).toBe('Update the demo files');
    const store = openStore(storage);
    const plan = await store.previewRestore(entries[0].record.turnId);
    expect(plan.blocked).toEqual([]);
    await store.restore(plan, { skipEdited: false });
    expectFiles(manifest, 'before');
  });

  test('Clean Up counts it and does not delete it without a confirmation', async () => {
    const { manifest, storage } = setup(version);
    const [row] = await listStorage(home);
    expect(row.pending).toBe(manifest.pending.length);
    expect(row.history.turns).toBe(manifest.history);
    expect(row.running).toBe(false);
    const pruned = await pruneStorage({ pruneDays: 1, root: home, now: Date.now() + 30 * DAY });
    expect(pruned.deleted).toEqual([]);
    expect((await deleteStorage(storage, { root: home })).ok).toBe(false);
    expect(await deleteStorage(storage, { root: home, allowPending: true, allowHistory: true })).toEqual({ ok: true });
    expect(existsSync(storage)).toBe(false);
  });

  test('a new prompt works on top of it, without the shadow repositories', async () => {
    const { manifest, storage } = setup(version);
    expect(existsSync(path.join(storage, 'shadow.git'))).toBe(false);
    await newPrompt();
    const store = openStore(storage);
    await store.refresh();
    expect(store.running).toBe(false);
    // The new prompt belongs to another chat, so it keeps nothing of the old one.
    expect(store.files.map((f) => f.relPath)).toEqual(manifest.pending);
    expect((await listHistory(storage)).length).toBe(manifest.history + 1);
    await store.rejectFile('src/app.ts');
    await store.rejectFile('data.txt');
    expect(onDisk('src/app.ts')).toBe(manifest.files['src/app.ts'].before);
    expect(onDisk('data.txt')).toBe(manifest.files['data.txt'].before);
  }, 120_000);
});

/** Rewrite one stored file as a newer version might have written it. */
function makeNewer(file: string): Buffer {
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...rec, version: 2, somethingNew: true }));
  return readFileSync(file);
}

describe('a copy made by a newer version', () => {
  const REL = 'src/app.ts';
  let storage: string;
  let manifest: Manifest;
  let file: string;
  let written: Buffer;

  beforeEach(() => {
    ({ storage, manifest } = setup('0.8.0'));
    file = baselinePath(storage, REL);
    written = makeNewer(file);
  });

  const untouched = () => expect(readFileSync(file).equals(written)).toBe(true);

  test('is not listed, and the store says why', async () => {
    const store = openStore(storage);
    await store.refresh();
    expect(store.files.map((f) => f.relPath)).not.toContain(REL);
    expect(store.newerData).toBe(true);
    expect(await holdsNewerData(storage)).toBe(true);
    expect(MSG_NEWER_DATA).toContain('newer version of Claude Reviewer');
  });

  test('survives Keep All, Undo All and auto-keep', async () => {
    const store = openStore(storage);
    await store.acceptAll();
    untouched();
    await store.rejectAll();
    untouched();
    await keepPendingBaselines(storage);
    untouched();
    expect(onDisk(REL)).toBe(manifest.files[REL].now);
  });

  test('a single Keep or Undo of the file says that a newer version made it', async () => {
    const store = openStore(storage);
    await expect(store.acceptFile(REL)).rejects.toThrow(MSG_NEWER_DATA);
    await expect(store.rejectFile(REL)).rejects.toThrow(MSG_NEWER_DATA);
    await expect(store.recordBaseline(REL, Buffer.from('x'), 'inline-edit')).rejects.toThrow(MSG_NEWER_DATA);
    untouched();
  });

  test('survives a new prompt', async () => {
    await newPrompt();
    untouched();
  }, 120_000);

  test('keeps its storage folder from Clean Up and pruning, also when the user confirmed', async () => {
    const all = { root: home, allowPending: true, allowHistory: true, allowOpen: true };
    expect(await deleteStorage(storage, all)).toEqual({ ok: false, reason: 'newer' });
    const pruned = await pruneStorage({ pruneDays: 1, root: home, now: Date.now() + 30 * DAY });
    expect(pruned.deleted).toEqual([]);
    untouched();
  });
});

describe('history made by a newer version', () => {
  let storage: string;
  let turnIds: string[];
  let newer: string;
  let written: Buffer;

  beforeEach(async () => {
    ({ storage } = setup('0.8.0'));
    turnIds = (await listTurns(storage)).map((t) => t.record.turnId);
    // The older of the two: that is the one a limit on the history removes first.
    newer = path.join(storage, 'history', turnIds[0], 'turn.json');
    written = makeNewer(newer);
    // A history of one prompt, and entries that have not been touched for days: the limits would remove the older one.
    writeFileSync(path.join(storage, 'config.json'), JSON.stringify({ historyMaxTurns: 1, historyMaxMB: 200 }));
    const long = new Date(Date.now() - 3 * DAY);
    const entry = path.dirname(newer);
    for (const p of [...filesUnder(entry), path.join(entry, 'files'), entry]) utimesSync(p, long, long);
  });

  const untouched = () => expect(readFileSync(newer).equals(written)).toBe(true);

  test('is not shown as if it could be read, and is reported', async () => {
    expect((await listHistory(storage)).map((e) => e.record.turnId)).toEqual([turnIds[1]]);
    expect(await holdsNewerData(storage)).toBe(true);
    const store = openStore(storage);
    await store.refresh();
    expect(store.newerData).toBe(true);
  });

  test('is not removed by the limits on the history', async () => {
    await trimHistory(storage, { maxTurns: 1, maxBytes: 1, running: new Set() });
    untouched();
  });

  test('is not removed when the history is switched off', async () => {
    await trimHistory(storage, { maxTurns: 0, maxBytes: 1, running: new Set() });
    untouched();
  });

  test('is not removed by a new prompt', async () => {
    await newPrompt();
    untouched();
  }, 120_000);

  test('stops Restore, which cannot know what that prompt changed', async () => {
    const store = openStore(storage);
    await expect(store.previewRestore(turnIds[1])).rejects.toThrow(MSG_NEWER_DATA);
  });

  test('keeps the storage folder from being deleted, also without any pending change', async () => {
    rmSync(path.join(storage, 'baselines'), { recursive: true, force: true });
    expect(await deleteStorage(storage, { root: home, allowHistory: true })).toEqual({ ok: false, reason: 'newer' });
    const pruned = await pruneStorage({ pruneDays: 1, root: home, now: Date.now() + 30 * DAY });
    expect(pruned.deleted).toEqual([]);
    untouched();
  });
});
