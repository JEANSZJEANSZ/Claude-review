import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';
import { hookCommand, LOADER } from '../../src/install/settings';
import { knownProjects, otherVersionPresent, ownCommandFilter, removeHooksEverywhere } from '../../src/install/removeAll';
import { mergeHooks } from '../../src/install/settings';
import { normPath, readCreated, registerProject, settingsFilePath, writeCreated } from '../../src/install/settingsFile';
import { storageDirFor } from '../../src/shared/paths';

let tmp: string;
let root: string;
let n = 0;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ra-'));
  root = path.join(tmp, 'store');
  fs.mkdirSync(root);
  n = 0;
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const HOOK = '/home/u/.vscode/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js';
const env = (): NodeJS.ProcessEnv => ({ CLAUDE_REVIEW_HOME: root });

function mkProject(name: string, settings?: object | string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  if (settings !== undefined) {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(settingsFilePath(dir), typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2));
  }
  return dir;
}
const ours = (): object => mergeHooks({}, HOOK);
// mergeHooks replaces every entry of ours, so build a file holding two editors' entries by hand
function twoEditors(h1: string, h2: string): object {
  const a = mergeHooks({}, h1) as any;
  const b = mergeHooks({}, h2) as any;
  for (const ev of Object.keys(b.hooks)) a.hooks[ev].push(...b.hooks[ev]);
  return a;
}
const read = (dir: string): any => JSON.parse(fs.readFileSync(settingsFilePath(dir), 'utf8'));

function viaProjectJson(dir: string): void {
  const sd = storageDirFor(dir, env());
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, 'project.json'), JSON.stringify({ projectDir: dir }));
  fs.writeFileSync(path.join(sd, 'state.json'), '{}');
}
function viaRootJson(dir: string): void {
  const sd = storageDirFor(dir, env());
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: {} }));
}

describe('knownProjects', () => {
  it('unions project.json, root.json and enabled-projects.json, de-duplicated', () => {
    const a = mkProject('a');
    const b = mkProject('b');
    const c = mkProject('c');
    viaProjectJson(a);
    viaRootJson(b);
    registerProject(c, root);
    registerProject(a, root); // duplicate of a
    viaRootJson(a);
    const got = knownProjects(root).map((p) => normPath(p)).sort();
    expect(got).toEqual([a, b, c].map((p) => normPath(p)).sort());
  });
  it('ignores junk folders, bad json and a missing root', () => {
    fs.mkdirSync(path.join(root, 'commit-msg'));
    fs.writeFileSync(path.join(root, 'commit-msg', 'project.json'), JSON.stringify({ projectDir: '/x' }));
    fs.mkdirSync(path.join(root, '0123456789abcdef'));
    fs.writeFileSync(path.join(root, '0123456789abcdef', 'project.json'), '{bad');
    expect(knownProjects(root)).toEqual([]);
    expect(knownProjects(path.join(tmp, 'missing'))).toEqual([]);
  });
});

describe('removeHooksEverywhere', () => {
  it('cleans projects found by three routes and leaves storage untouched', async () => {
    const a = mkProject('a', { ...ours(), permissions: { allow: ['x'] } });
    const b = mkProject('b', ours());
    const c = mkProject('c', ours());
    viaProjectJson(a);
    viaRootJson(b);
    registerProject(c, root);
    const before = fs.readdirSync(root).sort();
    const stateBefore = fs.readFileSync(path.join(storageDirFor(a, env()), 'state.json'), 'utf8');
    const r = await removeHooksEverywhere({ root });
    expect(r.cleaned.length).toBe(3);
    expect(r.skipped).toEqual([]);
    expect(read(a)).toEqual({ permissions: { allow: ['x'] } });
    expect(read(b)).toEqual({});
    expect(read(c)).toEqual({});
    expect(fs.readdirSync(root).sort()).toEqual(before);
    expect(fs.readFileSync(path.join(storageDirFor(a, env()), 'state.json'), 'utf8')).toBe(stateBefore);
  });
  it('skips a missing folder and still processes the others', async () => {
    const gone = path.join(tmp, 'gone');
    const b = mkProject('b', ours());
    registerProject(gone, root);
    registerProject(b, root);
    const r = await removeHooksEverywhere({ root });
    expect(r.skipped).toEqual([{ projectDir: gone, reason: 'project folder missing' }]);
    expect(r.cleaned.map(normPath)).toEqual([normPath(b)]);
  });
  it('skips a malformed settings file and leaves it unchanged', async () => {
    const bad = mkProject('bad', '{ not json');
    const b = mkProject('b', ours());
    registerProject(bad, root);
    registerProject(b, root);
    const r = await removeHooksEverywhere({ root });
    expect(r.skipped.length).toBe(1);
    expect(r.skipped[0].projectDir).toBe(bad);
    expect(r.skipped[0].reason).toMatch(/not valid JSON/);
    expect(fs.readFileSync(settingsFilePath(bad), 'utf8')).toBe('{ not json');
    expect(read(b)).toEqual({});
  });
  it("keeps the user's own hooks and permissions", async () => {
    const user = { permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
    const a = mkProject('a', mergeHooks(user, HOOK));
    registerProject(a, root);
    await removeHooksEverywhere({ root });
    expect(read(a)).toEqual(user);
  });
  it('deletes an emptied file only when the registry says Enable created it', async () => {
    const a = mkProject('a', ours());
    const b = mkProject('b', ours());
    registerProject(a, root);
    registerProject(b, root);
    writeCreated({ [normPath(settingsFilePath(a))]: { dir: false } }, root);
    const r = await removeHooksEverywhere({ root });
    expect(r.cleaned.length).toBe(2);
    expect(fs.existsSync(settingsFilePath(a))).toBe(false);
    expect(read(b)).toEqual({});
    expect(readCreated(root)[normPath(settingsFilePath(a))]).toBeUndefined();
  });
  it('leaves projects without a file or without our hooks alone and unlisted', async () => {
    const a = mkProject('a');
    const b = mkProject('b', { permissions: { allow: ['x'] } });
    registerProject(a, root);
    registerProject(b, root);
    const text = fs.readFileSync(settingsFilePath(b), 'utf8');
    const r = await removeHooksEverywhere({ root });
    expect(r.cleaned).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(fs.readFileSync(settingsFilePath(b), 'utf8')).toBe(text);
  });
  it('is idempotent', async () => {
    const a = mkProject('a', ours());
    registerProject(a, root);
    expect((await removeHooksEverywhere({ root })).cleaned.length).toBe(1);
    const text = fs.readFileSync(settingsFilePath(a), 'utf8');
    const r = await removeHooksEverywhere({ root });
    expect(r.cleaned).toEqual([]);
    expect(fs.readFileSync(settingsFilePath(a), 'utf8')).toBe(text);
  });
  it('with ownCommandFilter keeps the other editor entries', async () => {
    const cursorHook = '/home/u/.cursor/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js';
    const mixed = twoEditors(cursorHook, HOOK);
    const a = mkProject('a', mixed);
    registerProject(a, root);
    await removeHooksEverywhere({ root, shouldRemove: ownCommandFilter('/home/u/.vscode/extensions/marqochocolate.claude-review-0.6.0') });
    const left = JSON.stringify(read(a));
    expect(left).toContain('/.cursor/');
    expect(left).not.toContain('/.vscode/');
  });
});

describe('time bound', () => {
  it('stops before the first project when the deadline has already passed, and counts them as timed out', async () => {
    const a = mkProject('a', ours());
    const b = mkProject('b', ours());
    registerProject(a, root);
    registerProject(b, root);
    const r = await removeHooksEverywhere({ root, deadlineMs: 0 });
    expect(r.cleaned).toEqual([]);
    expect(r.timedOut).toBe(2);
    expect(read(a)).toEqual(ours());
    expect(read(b)).toEqual(ours());
  });
  it('processes every project when the deadline is far off', async () => {
    const a = mkProject('a', ours());
    const b = mkProject('b', ours());
    registerProject(a, root);
    registerProject(b, root);
    const r = await removeHooksEverywhere({ root, deadlineMs: 60000 });
    expect(r.cleaned.length).toBe(2);
    expect(r.timedOut).toBe(0);
  });
  it('visits only the given projects: the others are untouched and not counted as timed out', async () => {
    const a = mkProject('a', ours());
    const b = mkProject('b', ours());
    registerProject(a, root);
    registerProject(b, root);
    const r = await removeHooksEverywhere({ root, projects: [a], deadlineMs: 0 });
    expect(r.timedOut).toBe(1);
    expect(read(b)).toEqual(ours());
    const r2 = await removeHooksEverywhere({ root, projects: [a] });
    expect(r2.cleaned).toEqual([a]);
    expect(r2.timedOut).toBe(0);
    expect(read(b)).toEqual(ours());
  });
});

describe('delete rule', () => {
  const user = { permissions: { allow: ['Bash(ls)'] } };
  const cursorHook = '/home/u/.cursor/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js';
  it('a created file with other content left is not deleted, and only our hooks are removed', async () => {
    const a = mkProject('a', mergeHooks(user, HOOK));
    const key = normPath(settingsFilePath(a));
    registerProject(a, root);
    writeCreated({ [key]: { dir: true } }, root);
    const r = await removeHooksEverywhere({ root });
    expect(r.cleaned).toEqual([a]);
    expect(fs.existsSync(settingsFilePath(a))).toBe(true);
    expect(read(a)).toEqual(user);
    expect(readCreated(root)[key]).toEqual({ dir: true });
  });
  it('a created file with another editor entry left is not deleted', async () => {
    const a = mkProject('a', twoEditors(cursorHook, HOOK));
    const key = normPath(settingsFilePath(a));
    registerProject(a, root);
    writeCreated({ [key]: { dir: false } }, root);
    await removeHooksEverywhere({ root, shouldRemove: ownCommandFilter('/home/u/.vscode/extensions/marqochocolate.claude-review-0.6.0') });
    expect(fs.existsSync(settingsFilePath(a))).toBe(true);
    expect(JSON.stringify(read(a))).toContain('/.cursor/');
    expect(JSON.stringify(read(a))).not.toContain('/.vscode/');
    expect(readCreated(root)[key]).toEqual({ dir: false });
  });
  it('a settings path that is a directory is skipped: nothing deleted, nothing thrown', async () => {
    const a = mkProject('a');
    fs.mkdirSync(path.dirname(settingsFilePath(a)), { recursive: true });
    fs.mkdirSync(settingsFilePath(a));
    const key = normPath(settingsFilePath(a));
    registerProject(a, root);
    writeCreated({ [key]: { dir: true } }, root);
    const r = await removeHooksEverywhere({ root });
    expect(r.cleaned).toEqual([]);
    expect(r.skipped.map((s) => s.projectDir)).toEqual([a]);
    expect(fs.statSync(settingsFilePath(a)).isDirectory()).toBe(true);
    expect(readCreated(root)[key]).toEqual({ dir: true });
  });
  it('dir:true removes the .claude folder when it is empty', async () => {
    const a = mkProject('a', ours());
    const key = normPath(settingsFilePath(a));
    registerProject(a, root);
    writeCreated({ [key]: { dir: true } }, root);
    await removeHooksEverywhere({ root });
    expect(fs.existsSync(settingsFilePath(a))).toBe(false);
    expect(fs.existsSync(path.dirname(settingsFilePath(a)))).toBe(false);
    expect(readCreated(root)[key]).toBeUndefined();
  });
  it('dir:true keeps the .claude folder when something else is in it', async () => {
    const a = mkProject('a', ours());
    fs.writeFileSync(path.join(path.dirname(settingsFilePath(a)), 'keep.txt'), 'x');
    const key = normPath(settingsFilePath(a));
    registerProject(a, root);
    writeCreated({ [key]: { dir: true } }, root);
    await removeHooksEverywhere({ root });
    expect(fs.existsSync(settingsFilePath(a))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(settingsFilePath(a)), 'keep.txt'))).toBe(true);
  });
  it('dir:false keeps the .claude folder even when it is empty', async () => {
    const a = mkProject('a', ours());
    const key = normPath(settingsFilePath(a));
    registerProject(a, root);
    writeCreated({ [key]: { dir: false } }, root);
    await removeHooksEverywhere({ root });
    expect(fs.existsSync(settingsFilePath(a))).toBe(false);
    expect(fs.existsSync(path.dirname(settingsFilePath(a)))).toBe(true);
  });
});

describe('ownCommandFilter on Windows-style and traversal paths', () => {
  const ext = 'C:\\Users\\John Smith\\.vscode\\extensions\\marqochocolate.claude-review-0.6.0';
  const f = ownCommandFilter(ext);
  const cmd = (p: string): string => `node -e "var f=process.argv[1]" -- "${p}" --claude-review Stop`;
  it('matches a hook under a path with spaces', () => {
    expect(f(cmd('C:/Users/John Smith/.vscode/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js'))).toBe(true);
  });
  it('matches backslashes and mixed slashes', () => {
    expect(f(cmd('C:\\Users\\John Smith\\.vscode\\extensions\\marqochocolate.claude-review-0.6.0\\dist\\hook.js'))).toBe(true);
    expect(f(cmd('C:/Users\\John Smith/.vscode\\extensions/marqochocolate.claude-review-0.6.0/dist/hook.js'))).toBe(true);
  });
  it('compares case-insensitively only on win32', () => {
    expect(f(cmd('c:/users/john smith/.VSCODE/extensions/MarqoChocolate.Claude-Review-0.6.0/dist/hook.js'))).toBe(process.platform === 'win32');
  });
  it('rejects another editor folder', () => {
    expect(f(cmd('C:/Users/John Smith/.cursor/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js'))).toBe(false);
    expect(f(cmd('C:\\Users\\John Smith\\.cursor\\extensions\\marqochocolate.claude-review-0.6.0\\dist\\hook.js'))).toBe(false);
  });
  it('rejects any path with a .. segment, even one that would normalize back inside', () => {
    expect(f(cmd('C:/Users/John Smith/.vscode/extensions/../../.cursor/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js'))).toBe(false);
    expect(f(cmd('C:\\Users\\John Smith\\.vscode\\extensions\\..\\..\\.cursor\\extensions\\marqochocolate.claude-review-0.6.0\\dist\\hook.js'))).toBe(false);
    expect(f(cmd('C:/Users/John Smith/.vscode/extensions/marqochocolate.claude-review-0.6.0/sub/../dist/hook.js'))).toBe(false);
    expect(f(cmd('../../.vscode/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js'))).toBe(false);
  });
});

describe('ownCommandFilter', () => {
  const f = ownCommandFilter('/home/u/.vscode/extensions/marqochocolate.claude-review-0.6.0');
  const oldShape = (p: string): string => `node "${p}" --claude-review Stop`;
  const newShape = (p: string): string => `node -e "var f=process.argv[1];require('fs').existsSync(f)&&require(f)" -- "${p}" --claude-review Stop`;
  it('old shape', () => {
    expect(f(oldShape('/home/u/.vscode/extensions/marqochocolate.claude-review-0.5.0/dist/hook.js'))).toBe(true);
    expect(f(oldShape('/home/u/.cursor/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js'))).toBe(false);
  });
  it('new loader shape', () => {
    expect(f(newShape('/home/u/.vscode/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js'))).toBe(true);
    expect(f(newShape('/home/u/.cursor/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js'))).toBe(false);
  });
  it('a sibling folder with the same prefix is not inside; no extractable path is not removed', () => {
    expect(f(oldShape('/home/u/.vscode/extensions-evil/x/dist/hook.js'))).toBe(false);
    expect(f('node something --claude-review Stop')).toBe(false);
  });
});

describe('ownCommandFilter with the real hookCommand', () => {
  const f = ownCommandFilter('C:/Users/John Smith/.vscode/extensions/marqochocolate.claude-review-0.6.0');
  const oldShape = (p: string): string => `node "${p}" --claude-review Stop`;
  const own = "C:/Users/John O'Brien/.vscode/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js";
  const other = "C:/Users/John O'Brien/.cursor/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js";
  it('this editor: old and new shape, path with spaces and apostrophe', () => {
    const f2 = ownCommandFilter("C:/Users/John O'Brien/.vscode/extensions/marqochocolate.claude-review-0.6.0");
    expect(f2(hookCommand(own, 'Stop'))).toBe(true);
    expect(f2(oldShape(own))).toBe(true);
    expect(f(hookCommand('C:/Users/John Smith/.vscode/extensions/marqochocolate.claude-review-0.5.0/dist/hook.js', 'Stop'))).toBe(true);
  });
  it('another editor is kept, in both shapes', () => {
    const f2 = ownCommandFilter("C:/Users/John O'Brien/.vscode/extensions/marqochocolate.claude-review-0.6.0");
    expect(f2(hookCommand(other, 'Stop'))).toBe(false);
    expect(f2(oldShape(other))).toBe(false);
  });
  it('the loader text itself is never taken for a path', () => {
    expect(f(`node -e "${LOADER}" --claude-review Stop`)).toBe(false);
  });
});

describe('ownCommandFilter per install type', () => {
  const V = 'marqochocolate.claude-review-0.6.1';
  const cmd = (folder: string, version = V): string => hookCommand(`${folder}/${version}/dist/hook.js`, 'Stop');
  const types: [string, string, string[]][] = [
    ['remote', '/home/u/.vscode-server/extensions', ['/home/u/.vscode/extensions', '/home/u/.cursor-server/extensions', '/home/u/.vscode-server-insiders/extensions']],
    ['portable', 'D:/VSCode/data/extensions', ['D:/VSCode Insiders/data/extensions', 'E:/VSCode/data/extensions', 'C:/Users/u/.vscode/extensions']],
    ['custom folder', 'E:/ext dir', ['E:/ext', 'E:/ext dir 2', 'E:/other/ext dir', 'C:/Users/u/.vscode/extensions']],
  ];
  for (const [type, folder, others] of types) {
    it(`${type}: matches its own entries, of any version, and no other editor's`, () => {
      const f = ownCommandFilter(`${folder}/${V}`);
      expect(f(cmd(folder))).toBe(true);
      expect(f(cmd(folder, 'marqochocolate.claude-review-0.5.0'))).toBe(true);
      for (const o of others) expect(f(cmd(o)), o).toBe(false);
    });
  }
  it('portable and custom folder given with backslashes, as __dirname gives them on Windows', () => {
    expect(ownCommandFilter(`D:\\VSCode\\data\\extensions\\${V}`)(cmd('D:/VSCode/data/extensions'))).toBe(true);
    expect(ownCommandFilter(`E:\\ext dir\\${V}`)(cmd('E:/ext dir'))).toBe(true);
    expect(ownCommandFilter(`E:\\ext dir\\${V}`)(cmd('E:/ext'))).toBe(false);
  });
});

describe('ownCommandFilter when the extensions folder is reached through a link', () => {
  const V = 'marqochocolate.claude-review-0.6.1';
  const cmd = (folder: string, version = V): string => hookCommand(path.join(folder, version, 'dist', 'hook.js'), 'Stop');
  const mkExt = (folder: string): string => {
    fs.mkdirSync(path.join(folder, V, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(folder, V, 'dist', 'hook.js'), '');
    return folder;
  };
  let real: string;
  let link: string;
  let other: string;
  beforeEach(() => {
    real = mkExt(path.join(tmp, 'moved', 'extensions'));
    other = mkExt(path.join(tmp, '.cursor', 'extensions'));
    link = path.join(tmp, 'link-ext');
    fs.symlinkSync(real, link, 'junction'); // needs no rights on Windows; a plain directory symlink elsewhere
  });
  it('the entry names the link, the script knows the real path; also for a version folder that is gone', () => {
    const f = ownCommandFilter(path.join(real, V), { links: true });
    expect(f(cmd(link))).toBe(true);
    expect(f(cmd(link, 'marqochocolate.claude-review-0.5.0'))).toBe(true);
  });
  it('does not look at links unless asked to: the start-up refresh uses the same filter', () => {
    expect(ownCommandFilter(path.join(real, V))(cmd(link))).toBe(false);
    expect(ownCommandFilter(path.join(link, V))(cmd(real))).toBe(false);
  });
  it('the entry names the real path, the script knows the link', () => {
    const f = ownCommandFilter(path.join(link, V), { links: true });
    expect(f(cmd(real))).toBe(true);
    expect(f(cmd(real, 'marqochocolate.claude-review-0.5.0'))).toBe(true);
  });
  it('a link higher up in the path counts too', () => {
    const home = path.join(tmp, 'home-link');
    fs.symlinkSync(path.join(tmp, 'moved'), home, 'junction');
    expect(ownCommandFilter(path.join(real, V), { links: true })(cmd(path.join(home, 'extensions')))).toBe(true);
    expect(ownCommandFilter(path.join(home, 'extensions', V), { links: true })(cmd(link))).toBe(true);
  });
  it('another editor is kept, given by its real path or by a link', () => {
    const otherLink = path.join(tmp, 'other-link');
    fs.symlinkSync(other, otherLink, 'junction');
    for (const mine of [real, link]) {
      const f = ownCommandFilter(path.join(mine, V), { links: true });
      expect(f(cmd(other))).toBe(false);
      expect(f(cmd(otherLink))).toBe(false);
    }
  });
  it('a path with a .. segment never matches, even when it leads to the same folder', () => {
    const f = ownCommandFilter(path.join(real, V), { links: true });
    expect(f(hookCommand(`${link}/../link-ext/${V}/dist/hook.js`, 'Stop'))).toBe(false);
    expect(f(hookCommand(`${link}/${V}/../${V}/dist/hook.js`, 'Stop'))).toBe(false);
  });
  it('two editors whose version folders link to one shared folder stay apart', () => {
    const dev = mkExt(path.join(tmp, 'dev'));
    const [a, b] = ['a', 'b'].map((n) => path.join(tmp, n, 'extensions'));
    for (const d of [a, b]) {
      fs.mkdirSync(d, { recursive: true });
      fs.symlinkSync(path.join(dev, V), path.join(d, V), 'junction');
    }
    expect(ownCommandFilter(path.join(a, V), { links: true })(cmd(a))).toBe(true);
    expect(ownCommandFilter(path.join(a, V), { links: true })(cmd(b))).toBe(false);
    // started by the shared folder's own path, neither editor can be told: both entries stay
    const f = ownCommandFilter(path.join(dev, V), { links: true });
    expect([f(cmd(a)), f(cmd(b))]).toEqual([false, false]);
  });
  it('a link that leads nowhere is not ours and does not throw', () => {
    const dead = path.join(tmp, 'dead-link');
    const target = path.join(tmp, 'gone');
    fs.mkdirSync(target);
    fs.symlinkSync(target, dead, 'junction');
    fs.rmdirSync(target);
    expect(ownCommandFilter(path.join(real, V), { links: true })(cmd(dead))).toBe(false);
    expect(ownCommandFilter(path.join(dead, V), { links: true })(cmd(real))).toBe(false);
  });
});

describe('uninstall entry', () => {
  async function bundle(): Promise<string> {
    const out = path.join(tmp, 'bundle', 'dist', 'uninstall.js');
    await build({ entryPoints: [path.resolve('src/uninstall.ts')], outfile: out, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    return out;
  }
  it('exits 0 silently and removes only its own editor hooks', async () => {
    const out = await bundle();
    // the bundle sits at <tmp>/bundle/dist, so its "extension dir" is <tmp>/bundle and the extensions folder is <tmp>
    const own = path.join(tmp, 'bundle', 'dist', 'hook.js');
    const other = '/home/u/.cursor/extensions/marqochocolate.claude-review-0.6.0/dist/hook.js';
    const a = mkProject('a', twoEditors(other, own));
    registerProject(a, root);
    const r = spawnSync(process.execPath, [out], { env: { ...process.env, CLAUDE_REVIEW_HOME: root }, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    const left = JSON.stringify(read(a));
    expect(left).toContain('/.cursor/');
    expect(left).not.toContain(path.basename(tmp) + '/bundle');
  }, 30000);
  it('does nothing when a live older version folder sits next to it, and cleans up when it is only obsolete', async () => {
    const extDir = path.join(tmp, 'extensions', 'marqochocolate.claude-review-0.6.0');
    const out = path.join(extDir, 'dist', 'uninstall.js');
    await build({ entryPoints: [path.resolve('src/uninstall.ts')], outfile: out, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    const oldHook = path.join(tmp, 'extensions', 'marqochocolate.claude-review-0.5.0', 'dist', 'hook.js');
    fs.mkdirSync(path.dirname(oldHook), { recursive: true });
    fs.writeFileSync(oldHook, '');
    const a = mkProject('a', mergeHooks({}, path.join(extDir, 'dist', 'hook.js')));
    registerProject(a, root);
    const spawn = () => spawnSync(process.execPath, [out], { env: { ...process.env, CLAUDE_REVIEW_HOME: root }, encoding: 'utf8' });
    expect(spawn().status).toBe(0);
    expect(JSON.stringify(read(a))).toContain('--claude-review'); // a live sibling: an update, hooks stay
    fs.writeFileSync(path.join(tmp, 'extensions', '.obsolete'), JSON.stringify({ 'marqochocolate.claude-review-0.5.0': true }));
    expect(spawn().status).toBe(0);
    expect(JSON.stringify(read(a))).not.toContain('--claude-review'); // only an obsolete sibling: a real uninstall
  }, 30000);
  it('reached through a linked extensions folder: an update keeps the hooks, an uninstall removes only its own', async () => {
    const V = 'marqochocolate.claude-review-0.6.1';
    const real = path.join(tmp, 'moved', 'extensions');
    const link = path.join(tmp, 'link-ext');
    await build({ entryPoints: [path.resolve('src/uninstall.ts')], outfile: path.join(real, V, 'dist', 'uninstall.js'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    fs.symlinkSync(real, link, 'junction');
    const other = path.join(tmp, '.cursor', 'extensions', V, 'dist', 'hook.js');
    const oldHook = path.join(real, 'marqochocolate.claude-review-0.6.0', 'dist', 'hook.js');
    for (const h of [other, oldHook]) {
      fs.mkdirSync(path.dirname(h), { recursive: true });
      fs.writeFileSync(h, '');
    }
    // One project names the folder by the link, as the editor knows it now, the other by its real path.
    const a = mkProject('a', twoEditors(other, path.join(link, V, 'dist', 'hook.js')));
    const b = mkProject('b', twoEditors(other, path.join(real, V, 'dist', 'hook.js')));
    registerProject(a, root);
    registerProject(b, root);
    const texts = () => [a, b].map((p) => fs.readFileSync(settingsFilePath(p), 'utf8'));
    const before = texts();
    const spawn = () => spawnSync(process.execPath, [path.join(link, V, 'dist', 'uninstall.js')], { env: { ...process.env, CLAUDE_REVIEW_HOME: root }, encoding: 'utf8' });
    expect(spawn().status).toBe(0);
    expect(texts()).toEqual(before); // a live sibling: an update
    fs.writeFileSync(path.join(real, '.obsolete'), JSON.stringify({ 'marqochocolate.claude-review-0.6.0': true }));
    expect(spawn().status).toBe(0);
    expect(read(a)).toEqual(mergeHooks({}, other));
    expect(read(b)).toEqual(mergeHooks({}, other));
  }, 30000);
  it('a version folder that is a link into another editor: only the editor that uninstalls loses its entries', async () => {
    const V = 'marqochocolate.claude-review-0.6.1';
    const old = 'marqochocolate.claude-review-0.6.0';
    const [vscode, cursor] = ['.vscode', '.cursor'].map((n) => path.join(tmp, n, 'extensions'));
    const hook = (ext: string, version = V): string => path.join(ext, version, 'dist', 'hook.js');
    await build({ entryPoints: [path.resolve('src/uninstall.ts')], outfile: path.join(vscode, V, 'dist', 'uninstall.js'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    fs.writeFileSync(hook(vscode), '');
    fs.mkdirSync(cursor, { recursive: true });
    fs.symlinkSync(path.join(vscode, V), path.join(cursor, V), 'junction');
    const a = mkProject('a', twoEditors(hook(vscode), hook(cursor)));
    registerProject(a, root);
    const before = fs.readFileSync(settingsFilePath(a), 'utf8');
    const spawn = () => spawnSync(process.execPath, [path.join(cursor, V, 'dist', 'uninstall.js')], { env: { ...process.env, CLAUDE_REVIEW_HOME: root }, encoding: 'utf8' });
    // Another version in the editor that uninstalls: an update there. Next to the link's target it would mean nothing.
    fs.mkdirSync(path.dirname(hook(cursor, old)), { recursive: true });
    fs.writeFileSync(hook(cursor, old), '');
    expect(spawn().status).toBe(0);
    expect(fs.readFileSync(settingsFilePath(a), 'utf8')).toBe(before);
    fs.rmSync(path.join(cursor, old), { recursive: true });
    fs.mkdirSync(path.dirname(hook(vscode, old)), { recursive: true });
    fs.writeFileSync(hook(vscode, old), '');
    expect(spawn().status).toBe(0);
    expect(read(a)).toEqual(mergeHooks({}, hook(vscode)));
  }, 30000);
  it('stops by itself before the 5 s after which VS Code kills the script', async () => {
    const out = await bundle();
    const a = mkProject('a', mergeHooks({}, path.join(tmp, 'bundle', 'dist', 'hook.js')));
    registerProject(a, root);
    // Every look at the clock is 4.5 s after the one before: no time is left when the first project comes up.
    const clock = path.join(tmp, 'clock.cjs');
    fs.writeFileSync(clock, 'const t = Date.now(); let n = 0; Date.now = () => t + 4500 * n++;');
    const spawn = (...pre: string[]) => spawnSync(process.execPath, [...pre, out], { env: { ...process.env, CLAUDE_REVIEW_HOME: root }, encoding: 'utf8' });
    expect(spawn('-r', clock).status).toBe(0);
    expect(JSON.stringify(read(a))).toContain('--claude-review');
    expect(spawn().status).toBe(0);
    expect(JSON.stringify(read(a))).not.toContain('--claude-review'); // with a normal clock it is cleaned
  }, 30000);
  it('exits 0 when the storage folder is missing', async () => {
    const out = await bundle();
    const r = spawnSync(process.execPath, [out], { env: { ...process.env, CLAUDE_REVIEW_HOME: path.join(tmp, 'nope') }, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  }, 30000);
  it('source has no vscode import', () => {
    for (const f of ['src/uninstall.ts', 'src/install/removeAll.ts']) {
      expect(fs.readFileSync(f, 'utf8')).not.toMatch(/from ['"]vscode['"]/);
    }
  });
});

describe('otherVersionPresent (vscode:uninstall during an update)', () => {
  const mk = (extRoot: string, name: string, withHook = true) => {
    const hook = path.join(extRoot, name, 'dist', 'hook.js');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    if (withHook) fs.writeFileSync(hook, '');
    return path.join(extRoot, name);
  };
  it('true when another version folder of the same extension holds dist/hook.js', () => {
    const ours = mk(tmp, 'marqochocolate.claude-review-0.6.0');
    mk(tmp, 'marqochocolate.claude-review-0.5.0');
    expect(otherVersionPresent(ours)).toBe(true);
  });
  it('is case-insensitive on Windows (a differently cased publisher prefix)', () => {
    const ours = mk(tmp, 'MarqoChocolate.claude-review-0.6.0');
    mk(tmp, 'marqochocolate.claude-review-0.7.0');
    expect(otherVersionPresent(ours)).toBe(process.platform === 'win32');
  });
  it('ignores a sibling listed in .obsolete (case-insensitive on Windows); a live sibling still counts', () => {
    const ours = mk(tmp, 'marqochocolate.claude-review-0.6.0');
    mk(tmp, 'marqochocolate.claude-review-0.5.0');
    fs.writeFileSync(path.join(tmp, '.obsolete'), JSON.stringify({ 'marqochocolate.claude-review-0.5.0': true }));
    expect(otherVersionPresent(ours)).toBe(false);
    mk(tmp, 'marqochocolate.claude-review-0.4.0');
    expect(otherVersionPresent(ours)).toBe(true); // 0.4.0 is not obsolete
    fs.writeFileSync(path.join(tmp, '.obsolete'), JSON.stringify({ 'MarqoChocolate.Claude-Review-0.5.0': true, 'marqochocolate.claude-review-0.4.0': true }));
    expect(otherVersionPresent(ours)).toBe(process.platform !== 'win32'); // the 0.5.0 spelling differs only in case
  });
  it('a missing, unreadable or malformed .obsolete means none are obsolete', () => {
    const ours = mk(tmp, 'marqochocolate.claude-review-0.6.0');
    mk(tmp, 'marqochocolate.claude-review-0.5.0');
    fs.writeFileSync(path.join(tmp, '.obsolete'), '{ nope');
    expect(otherVersionPresent(ours)).toBe(true);
    fs.rmSync(path.join(tmp, '.obsolete'));
    fs.mkdirSync(path.join(tmp, '.obsolete')); // unreadable as a file
    expect(otherVersionPresent(ours)).toBe(true);
  });
  it('false when we are alone, or the sibling is another extension, has no hook.js, or is a prefix lookalike', () => {
    const ours = mk(tmp, 'marqochocolate.claude-review-0.6.0');
    expect(otherVersionPresent(ours)).toBe(false);
    mk(tmp, 'other.thing-1.0.0');
    mk(tmp, 'marqochocolate.claude-review-0.5.0', false);
    mk(tmp, 'marqochocolate.claude-review-tools-1.0.0');
    expect(otherVersionPresent(ours)).toBe(false);
  });
  it('handles a platform suffix on the folder name', () => {
    const ours = mk(tmp, 'marqochocolate.claude-review-0.6.0-win32-x64');
    mk(tmp, 'marqochocolate.claude-review-0.5.0');
    expect(otherVersionPresent(ours)).toBe(true);
  });
  it('answers the same when the extensions folder is reached through a link', () => {
    const real = path.join(tmp, 'moved');
    const ours = path.basename(mk(real, 'marqochocolate.claude-review-0.6.0'));
    const link = path.join(tmp, 'link-ext');
    fs.symlinkSync(real, link, 'junction');
    for (const d of [real, link]) expect(otherVersionPresent(path.join(d, ours))).toBe(false);
    mk(real, 'marqochocolate.claude-review-0.5.0');
    for (const d of [real, link]) expect(otherVersionPresent(path.join(d, ours))).toBe(true);
    fs.writeFileSync(path.join(real, '.obsolete'), JSON.stringify({ 'marqochocolate.claude-review-0.5.0': true }));
    for (const d of [real, link]) expect(otherVersionPresent(path.join(d, ours))).toBe(false);
  });
  it('false when the extensions folder cannot be read', () => {
    expect(otherVersionPresent(path.join(tmp, 'nope', 'marqochocolate.claude-review-0.6.0'))).toBe(false);
  });
});
