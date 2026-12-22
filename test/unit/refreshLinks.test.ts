// The start-up refresh and links: it runs in the extension host, so it compares paths as written and never looks up
// real paths. Only the uninstall script does that (see ownCommandFilter).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { refreshKnownProjects } from '../../src/install/refreshKnown';
import { allCommands, mergeHooks } from '../../src/install/settings';
import { registerProject, settingsFilePath } from '../../src/install/settingsFile';

const V = 'pub.name-0.7.0';
let tmp: string;
let root: string;
let real: string;
let link: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-rl-'));
  root = path.join(tmp, 'store');
  fs.mkdirSync(root);
  real = path.join(tmp, 'extensions');
  fs.mkdirSync(path.join(real, V, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(real, V, 'dist', 'hook.js'), '');
  link = path.join(tmp, 'link-ext');
  fs.symlinkSync(real, link, 'junction');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const hookIn = (folder: string, version = V): string => path.join(folder, version, 'dist', 'hook.js');
function project(name: string, hook: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(settingsFilePath(dir), JSON.stringify(mergeHooks({}, hook), null, 2));
  registerProject(dir, root);
  return dir;
}
const text = (dir: string): string => fs.readFileSync(settingsFilePath(dir), 'utf8');
const refreshFrom = (folder: string) =>
  refreshKnownProjects({ extensionDir: path.join(folder, V), hookJs: hookIn(folder), root, deadlineMs: 5000, perProjectMs: 2000 });

describe('refreshKnownProjects and a linked extensions folder', () => {
  it('two editors that share one folder through a link never rewrite each other', async () => {
    const viaLink = project('a', hookIn(link));
    const viaReal = project('b', hookIn(real));
    const before = [text(viaLink), text(viaReal)];
    for (const editor of [real, link, real]) expect((await refreshFrom(editor)).rewritten).toEqual([]);
    expect([text(viaLink), text(viaReal)]).toEqual(before);
  });
  it('repairs a dead entry without looking up a real path (a disconnected drive would freeze the editor)', async () => {
    const lookup = vi.spyOn(fs.realpathSync, 'native');
    const dir = project('a', hookIn(path.join(tmp, 'unplugged', 'extensions')));
    expect((await refreshFrom(real)).rewritten).toEqual([dir]);
    expect(allCommands(JSON.parse(text(dir))).every((c) => c.includes(hookIn(real).replaceAll('\\', '/')))).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
  });
});
