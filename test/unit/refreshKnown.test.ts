import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { refreshKnownProjects } from '../../src/install/refreshKnown';
import { allCommands, mergeHooks } from '../../src/install/settings';
import { registerProject, settingsFilePath } from '../../src/install/settingsFile';

let tmp: string;
let root: string;
let extRoot: string;
let newExt: string;
let newHook: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-rk-'));
  root = path.join(tmp, 'store');
  extRoot = path.join(tmp, 'extensions');
  fs.mkdirSync(root);
  newExt = path.join(extRoot, 'pub.name-0.7.0');
  newHook = path.join(newExt, 'dist', 'hook.js');
  fs.mkdirSync(path.dirname(newHook), { recursive: true });
  fs.writeFileSync(newHook, '');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const oldHook = () => path.join(extRoot, 'pub.name-0.6.0', 'dist', 'hook.js'); // not created: deleted by the update

function project(name: string, settings?: object | string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  if (settings !== undefined) {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(settingsFilePath(dir), typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2));
  }
  registerProject(dir, root);
  return dir;
}
const text = (dir: string) => fs.readFileSync(settingsFilePath(dir), 'utf8');
const run = (extra: object = {}) =>
  refreshKnownProjects({ extensionDir: newExt, hookJs: newHook, root, deadlineMs: 5000, perProjectMs: 2000, ...extra });

describe('refreshKnownProjects', () => {
  it('rewrites a stale entry of this editor whose hook.js is gone, keeping other hooks and keys', async () => {
    const base = { permissions: { allow: ['x'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
    const dir = project('a', mergeHooks(base, oldHook()));
    const r = await run();
    expect(r.rewritten).toEqual([dir]);
    const got = JSON.parse(text(dir));
    expect(got.permissions).toEqual({ allow: ['x'] });
    expect(got.hooks.Stop.some((g: any) => g.hooks.some((h: any) => h.command === 'echo mine'))).toBe(true);
    const cmds = allCommands(got);
    expect(cmds.length).toBe(5);
    expect(cmds.every((c) => c.includes(newHook.replaceAll('\\', '/')))).toBe(true);
  });

  it('leaves an up-to-date entry byte for byte', async () => {
    const dir = project('a', mergeHooks({}, newHook));
    const before = text(dir);
    expect((await run()).rewritten).toEqual([]);
    expect(text(dir)).toBe(before);
  });

  it('never takes over a working entry of another editor', async () => {
    const other = path.join(tmp, 'cursor-ext', 'pub.name-0.6.0', 'dist', 'hook.js');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, '');
    const dir = project('a', mergeHooks({}, other));
    const before = text(dir);
    expect((await run()).rewritten).toEqual([]);
    expect(text(dir)).toBe(before);
  });

  it('never enables a project that has no hooks of ours', async () => {
    const none = project('a', { permissions: {} });
    const missing = project('b');
    const before = text(none);
    expect((await run()).rewritten).toEqual([]);
    expect(text(none)).toBe(before);
    expect(fs.existsSync(settingsFilePath(missing))).toBe(false);
  });

  it('leaves a malformed file alone', async () => {
    const dir = project('a', '{ not json');
    expect((await run()).rewritten).toEqual([]);
    expect(text(dir)).toBe('{ not json');
  });

  it('skips a missing project folder and keeps going', async () => {
    const gone = project('gone');
    fs.rmSync(gone, { recursive: true });
    const dir = project('a', mergeHooks({}, oldHook()));
    expect((await run()).rewritten).toEqual([dir]);
  });

  it('skips projects the caller says are open', async () => {
    const dir = project('a', mergeHooks({}, oldHook()));
    const before = text(dir);
    expect((await run({ skip: (d: string) => d === dir })).rewritten).toEqual([]);
    expect(text(dir)).toBe(before);
  });

  it('one failing project does not stop the rest, and each rewrite is logged', async () => {
    const bad = project('bad', mergeHooks({}, oldHook()));
    fs.rmSync(settingsFilePath(bad));
    fs.mkdirSync(settingsFilePath(bad)); // a directory where the file should be: read fails
    const good = project('good', mergeHooks({}, oldHook()));
    const lines: string[] = [];
    const r = await run({ log: (m: string) => lines.push(m) });
    expect(r.rewritten).toEqual([good]);
    expect(r.failed.length).toBe(1);
    expect(lines.some((l) => l.includes(settingsFilePath(good)))).toBe(true);
  });

  it('stops at the time budget and counts the rest', async () => {
    project('a', mergeHooks({}, oldHook()));
    project('b', mergeHooks({}, oldHook()));
    const r = await run({ deadlineMs: -1 });
    expect(r.rewritten).toEqual([]);
    expect(r.timedOut).toBe(2);
  });

  it('re-reads right before writing: a file another window changed meanwhile is decided again', async () => {
    const dir = project('a', mergeHooks({}, oldHook()));
    const r = await run({
      beforeWrite: () => fs.writeFileSync(settingsFilePath(dir), JSON.stringify(mergeHooks({ extra: 1 }, newHook), null, 2)),
    });
    expect(r.rewritten).toEqual([]); // the other window already fixed it: nothing to write
    expect(JSON.parse(text(dir)).extra).toBe(1);
  });

  const tmpFiles = (dir: string) => fs.readdirSync(path.join(dir, '.claude')).filter((n) => n.endsWith('.tmp'));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('writes through a temp file in the same folder and leaves none behind', async () => {
    const dir = project('a', mergeHooks({}, oldHook()));
    expect((await run()).rewritten).toEqual([dir]);
    expect(tmpFiles(dir)).toEqual([]);
    expect(text(dir)).toBe(JSON.stringify(JSON.parse(text(dir)), null, 2) + '\n'); // same format as writeSettings
  });

  it('leaves no temp file when the write fails', async () => {
    const dir = project('a', mergeHooks({}, oldHook()));
    const r = await run({ beforeRename: () => { throw new Error('boom'); } });
    expect(r.failed.length).toBe(1);
    expect(tmpFiles(dir)).toEqual([]);
  });

  it('a change made between the decision and the rename is kept, and the project is given up', async () => {
    const dir = project('a', mergeHooks({}, oldHook()));
    const edited = JSON.stringify({ permissions: { allow: ['typed'] }, ...(mergeHooks({}, oldHook()) as object) }, null, 2);
    const r = await run({ beforeRename: () => fs.writeFileSync(settingsFilePath(dir), edited) });
    expect(r.rewritten).toEqual([]);
    expect(text(dir)).toBe(edited);
    expect(tmpFiles(dir)).toEqual([]);
  });

  it('a run that times out writes nothing later', async () => {
    const dir = project('a', mergeHooks({}, oldHook()));
    const before = text(dir);
    const r = await run({ perProjectMs: 20, beforeWrite: () => sleep(200) });
    expect(r.failed.length).toBe(1);
    await sleep(400);
    expect(text(dir)).toBe(before);
    expect(tmpFiles(dir)).toEqual([]);
  });

  it('a symlinked settings file stays a link and its target is rewritten', async (ctx) => {
    const dir = project('a');
    const target = path.join(tmp, 'shared-settings.json');
    fs.writeFileSync(target, JSON.stringify(mergeHooks({}, oldHook()), null, 2));
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    try {
      fs.symlinkSync(target, settingsFilePath(dir), 'file');
    } catch {
      return ctx.skip(); // symlinks need rights on this machine
    }
    expect((await run()).rewritten).toEqual([dir]);
    expect(fs.lstatSync(settingsFilePath(dir)).isSymbolicLink()).toBe(true);
    expect(allCommands(JSON.parse(fs.readFileSync(target, 'utf8'))).every((c) => c.includes(newHook.replaceAll('\\', '/')))).toBe(true);
    expect(fs.readdirSync(tmp).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});
