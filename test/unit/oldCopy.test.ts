import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { forgetProjects, OLD_COPY_KEY, oldCopyOnDisk, projectsToRemember, putHooksBack } from '../../src/install/oldCopy';
import { ownCommandFilter, removeHooksEverywhere } from '../../src/install/removeAll';
import { allCommands, isEnabled, mergeHooks } from '../../src/install/settings';
import { readCreated, registerProject, settingsFilePath } from '../../src/install/settingsFile';

let tmp: string;
let extRoot: string;
let newExt: string;
let hook: string;
const read = (dir: string) => JSON.parse(fs.readFileSync(settingsFilePath(dir), 'utf8'));
const project = (name: string, settings?: object): string => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  if (settings) fs.writeFileSync(settingsFilePath(dir), JSON.stringify(settings));
  return dir;
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-old-'));
  vi.stubEnv('CLAUDE_REVIEW_HOME', path.join(tmp, 'store'));
  extRoot = path.join(tmp, 'extensions');
  newExt = path.join(extRoot, 'jeanszjeansz.claude-reviewer-1.0.1');
  hook = path.join(newExt, 'dist', 'hook.js');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the copy with the old extension ID', () => {
  it('its uninstall removes the hooks of this copy too; they are put back, and other settings stay', async () => {
    const dir = project('demo', mergeHooks({ model: 'x' }, hook));
    registerProject(dir);
    const list = projectsToRemember([]);
    expect(list).toEqual([dir]);
    // What the uninstall script of 1.0.0 does.
    await removeHooksEverywhere({ shouldRemove: ownCommandFilter(path.join(extRoot, 'marqochocolate.claude-review-1.0.0')) });
    expect(isEnabled(read(dir))).toBe(false);
    expect(await putHooksBack(list, hook, true, () => undefined)).toEqual([]);
    expect(read(dir).model).toBe('x');
    expect(allCommands(read(dir)).every((c) => c.includes('jeanszjeansz.claude-reviewer-1.0.1'))).toBe(true);
  });

  it('remembers only projects with hooks, and keeps the ones from before', () => {
    const on = project('on', mergeHooks({}, hook));
    const off = project('off', {});
    expect(projectsToRemember(['/before'], [on, off])).toEqual(['/before', on]);
  });

  it('does not touch hooks that are there, a missing project or a broken file', async () => {
    const on = project('on', mergeHooks({}, '/other/dist/hook.js'));
    const broken = project('broken');
    fs.writeFileSync(settingsFilePath(broken), '{ nope');
    const gone = path.join(tmp, 'gone');
    expect(await putHooksBack([on, gone, broken], hook, false, () => undefined)).toEqual([broken]);
    expect(allCommands(read(on))[0]).toContain('/other/dist/hook.js');
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.readFileSync(settingsFilePath(broken), 'utf8')).toBe('{ nope');
  });

  it('records a settings file it had to create, so that Disable can delete it', async () => {
    const dir = project('demo');
    await putHooksBack([dir], hook, false, () => undefined);
    expect(Object.values(readCreated())).toEqual([{ dir: false }]);
  });

  it('forgets a project where the user turned it off', async () => {
    const data = new Map<string, unknown>([[OLD_COPY_KEY, ['/a', '/b']]]);
    const state = { get: (k: string, d: unknown) => data.get(k) ?? d, update: async (k: string, v: unknown) => void data.set(k, v), keys: () => [] };
    await forgetProjects(state as never, ['/a']);
    expect(data.get(OLD_COPY_KEY)).toEqual(['/b']);
  });

  it('sees whether the old copy is still on the disk', () => {
    fs.mkdirSync(newExt, { recursive: true });
    expect(oldCopyOnDisk(newExt)).toBe(false);
    fs.writeFileSync(path.join(newExt, 'package.json'), '{}');
    expect(oldCopyOnDisk(newExt)).toBe(false);
    for (const name of ['marqochocolate.claude-review-1.0.0', 'jeanszjeansz.claude-review-1.0.1']) {
      const old = path.join(extRoot, name);
      fs.mkdirSync(old);
      fs.writeFileSync(path.join(old, 'package.json'), '{}');
      expect(oldCopyOnDisk(newExt)).toBe(true);
      fs.rmSync(old, { recursive: true });
    }
  });
});
