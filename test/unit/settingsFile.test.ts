import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createdRegistryReadable,
  importCreated,
  listProjects,
  mergeCreated,
  updateCreated,
  normPath,
  readCreated,
  readText,
  registerProject,
  removeHooksFromFile,
  serialize,
  settingsFilePath,
  writeCreated,
  writeSettings,
  writeText,
} from '../../src/install/settingsFile';
import { mergeHooks, SettingsParseError } from '../../src/install/settings';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-sf-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const HOOK = '/ext/dist/hook.js';
const ours = (): object => mergeHooks({}, HOOK);
const file = (): string => settingsFilePath(tmp);

describe('basic file helpers', () => {
  it('settingsFilePath', () => {
    expect(settingsFilePath('/p')).toBe(path.join('/p', '.claude', 'settings.local.json'));
  });
  it('readText: undefined when missing, throws on a directory', () => {
    expect(readText(path.join(tmp, 'nope.json'))).toBeUndefined();
    expect(() => readText(tmp)).toThrow();
  });
  it('writeText creates the .claude folder; serialize shape', async () => {
    await writeText(file(), 'hi');
    expect(fs.readFileSync(file(), 'utf8')).toBe('hi');
    expect(serialize({ a: 1 })).toBe('{\n  "a": 1\n}\n');
    await writeSettings(file(), { b: 2 });
    expect(fs.readFileSync(file(), 'utf8')).toBe('{\n  "b": 2\n}\n');
  });
  it('normPath uses forward slashes', () => {
    expect(normPath('a\\b/C')).toBe(process.platform === 'win32' ? 'a/b/c' : 'a/b/C');
  });
  it('source has no vscode import', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/install/settingsFile.ts'), 'utf8');
    expect(src).not.toMatch(/from 'vscode'/);
  });
});

describe('removeHooksFromFile', () => {
  it('deletes a created file, keeps .claude (dir:false)', async () => {
    await writeSettings(file(), ours());
    expect(await removeHooksFromFile(file(), { created: { dir: false } })).toBe('deleted-file');
    expect(fs.existsSync(file())).toBe(false);
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(true);
  });
  it('dir:true removes the empty .claude folder, keeps it when not empty', async () => {
    await writeSettings(file(), ours());
    expect(await removeHooksFromFile(file(), { created: { dir: true } })).toBe('deleted-file');
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);
    await writeSettings(file(), ours());
    fs.writeFileSync(path.join(tmp, '.claude', 'other.txt'), 'x');
    expect(await removeHooksFromFile(file(), { created: { dir: true } })).toBe('deleted-file');
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(true);
  });
  it('keeps the user hooks and permissions', async () => {
    const s: any = ours();
    s.permissions = { allow: ['Bash(ls)'] };
    s.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo mine' }] });
    await writeSettings(file(), s);
    expect(await removeHooksFromFile(file(), { created: { dir: false } })).toBe('removed');
    const after = JSON.parse(fs.readFileSync(file(), 'utf8'));
    expect(after.permissions).toEqual({ allow: ['Bash(ls)'] });
    expect(after.hooks.Stop[0].hooks[0].command).toBe('echo mine');
    expect(JSON.stringify(after)).not.toContain('--claude-review');
  });
  it('without a created entry an emptied file becomes {}', async () => {
    await writeSettings(file(), ours());
    expect(await removeHooksFromFile(file())).toBe('removed');
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({});
  });
  it('no hooks of ours: off, file not rewritten; missing file: nofile', async () => {
    const text = '{"a":1}';
    await writeText(file(), text);
    expect(await removeHooksFromFile(file())).toBe('off');
    expect(fs.readFileSync(file(), 'utf8')).toBe(text);
    expect(await removeHooksFromFile(path.join(tmp, 'zzz', 'settings.local.json'))).toBe('nofile');
  });
  it('malformed JSON throws and leaves the file', async () => {
    await writeText(file(), '{nope');
    await expect(removeHooksFromFile(file())).rejects.toBeInstanceOf(SettingsParseError);
    expect(fs.readFileSync(file(), 'utf8')).toBe('{nope');
  });
  it('shouldRemove rejecting everything leaves the file and returns off', async () => {
    await writeSettings(file(), ours());
    const before = fs.readFileSync(file(), 'utf8');
    expect(await removeHooksFromFile(file(), { shouldRemove: () => false })).toBe('off');
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });
});

describe('registry', () => {
  it('created map round-trips; corrupt reads as {}', () => {
    expect(readCreated(tmp)).toEqual({});
    writeCreated({ 'a/b': { dir: true } }, tmp);
    expect(readCreated(tmp)).toEqual({ 'a/b': { dir: true } });
    fs.writeFileSync(path.join(tmp, 'created-settings.json'), '{bad');
    expect(readCreated(tmp)).toEqual({});
  });
  it('registerProject is idempotent and normalizes; listProjects returns originals', () => {
    registerProject('C:\\Work\\Proj', tmp);
    registerProject('C:/work/proj', tmp);
    registerProject('/other/dir', tmp);
    const list = listProjects(tmp);
    expect(list).toHaveLength(process.platform === 'win32' ? 2 : 3);
    expect(list[0]).toBe('C:\\Work\\Proj');
    expect(listProjects(path.join(tmp, 'missing'))).toEqual([]);
  });
});

describe('mergeCreated', () => {
  it('both must say created; dir is and-ed; single-record keys keep their value', () => {
    const a = { x: { dir: true }, y: { dir: true }, onlyA: { dir: true } };
    const b = { x: { dir: false }, y: { dir: true }, onlyB: { dir: false } };
    expect(mergeCreated(a, b)).toEqual({ x: { dir: false }, y: { dir: true }, onlyA: { dir: true }, onlyB: { dir: false } });
  });
  it('does not mutate inputs', () => {
    const a = { x: { dir: true } };
    mergeCreated(a, { x: { dir: false } });
    expect(a.x.dir).toBe(true);
  });
});

describe('registry robustness', () => {
  it('readCreated drops entries whose dir is not a boolean', () => {
    fs.writeFileSync(
      path.join(tmp, 'created-settings.json'),
      JSON.stringify({ ok: { dir: false }, empty: {}, arr: [], str: 'x', num: { dir: 1 }, nul: null }),
    );
    expect(readCreated(tmp)).toEqual({ ok: { dir: false } });
  });
  it('updateCreated adds and removes only its key', () => {
    writeCreated({ other: { dir: true } }, tmp);
    updateCreated('mine', { dir: false }, tmp);
    expect(readCreated(tmp)).toEqual({ other: { dir: true }, mine: { dir: false } });
    updateCreated('mine', undefined, tmp);
    expect(readCreated(tmp)).toEqual({ other: { dir: true } });
  });
  it('a corrupt enabled-projects.json is kept as .bad, then rewritten', () => {
    fs.writeFileSync(path.join(tmp, 'enabled-projects.json'), '{bad');
    expect(listProjects(tmp)).toEqual([]);
    registerProject('/a', tmp);
    expect(fs.readFileSync(path.join(tmp, 'enabled-projects.json.bad'), 'utf8')).toBe('{bad');
    expect(listProjects(tmp)).toEqual(['/a']);
  });
  it('leaves no tmp file behind, and a stale tmp does not matter', () => {
    fs.writeFileSync(path.join(tmp, `created-settings.json.${process.pid}.tmp`), 'junk');
    writeCreated({ a: { dir: true } }, tmp);
    registerProject('/a', tmp);
    expect(readCreated(tmp)).toEqual({ a: { dir: true } });
    const left = fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp') && f !== `created-settings.json.${process.pid}.tmp`);
    expect(left).toEqual([]);
  });
  it('a failed write cleans its tmp file', () => {
    // a directory where the target file should be makes the rename fail
    fs.mkdirSync(path.join(tmp, 'created-settings.json'));
    expect(() => writeCreated({ a: { dir: true } }, tmp)).toThrow();
    expect(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('importCreated (once per editor)', () => {
  it('imports on the first run and returns the done flag', () => {
    writeCreated({ b: { dir: false } }, tmp);
    expect(importCreated({ a: { dir: true } }, false, tmp)).toBe(true);
    expect(readCreated(tmp)).toEqual({ a: { dir: true }, b: { dir: false } });
  });
  it('a second run does not re-add an entry removed from the file in between', () => {
    expect(importCreated({ a: { dir: true } }, false, tmp)).toBe(true);
    updateCreated('a', undefined, tmp); // the other editor's Disable
    expect(importCreated({ a: { dir: true } }, true, tmp)).toBe(true);
    expect(readCreated(tmp)).toEqual({});
  });
  it('a failed import leaves the flag false and reports the error', () => {
    fs.mkdirSync(path.join(tmp, 'created-settings.json'));
    const errors: unknown[] = [];
    expect(importCreated({ a: { dir: true } }, false, tmp, (e) => errors.push(e))).toBe(false);
    expect(errors).toHaveLength(1);
  });
  it('createdRegistryReadable: missing and valid are readable, corrupt is not', () => {
    expect(createdRegistryReadable(tmp)).toBe(true);
    writeCreated({ a: { dir: true } }, tmp);
    expect(createdRegistryReadable(tmp)).toBe(true);
    fs.writeFileSync(path.join(tmp, 'created-settings.json'), '{ nope');
    expect(createdRegistryReadable(tmp)).toBe(false);
    fs.writeFileSync(path.join(tmp, 'created-settings.json'), '[]');
    expect(createdRegistryReadable(tmp)).toBe(false);
  });
});
