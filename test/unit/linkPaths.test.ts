import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { captureBaseline, routeFor } from '../../src/hook/capture';
import { knownProjects } from '../../src/install/removeAll';
import { projectOf } from '../../src/hook/historyWriter';
import { baselinePath, normalizeProjectDir, ownerRoot, pathEnv, projectId, sameDir, storageDirFor, toRelPath } from '../../src/shared/paths';

const sha = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 16);
/** The id as 0.8.0 made it: from the spelling alone. */
const oldId = (dir: string) => sha(normalizeProjectDir(dir));

let tmp: string;
let real: string;
let link: string;
let env: NodeJS.ProcessEnv;
const platform = pathEnv.platform;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-link-')));
  real = path.join(tmp, 'demo-workspace');
  fs.mkdirSync(path.join(real, 'src'), { recursive: true });
  link = path.join(tmp, 'link');
  // A junction needs no special rights on Windows; elsewhere the type is ignored.
  fs.symlinkSync(real, link, 'junction');
  env = { CLAUDE_REVIEW_HOME: path.join(tmp, 'storage') };
  pathEnv.platform = 'linux';
});
afterEach(() => {
  pathEnv.platform = platform;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const root = () => env.CLAUDE_REVIEW_HOME!;

/** A storage folder as 0.8.0 left it when the project was opened as `dir`. */
function oldFolder(dir: string, copies: string[] = ['a.txt']): string {
  const sd = path.join(root(), oldId(dir));
  fs.mkdirSync(path.join(sd, 'baselines'), { recursive: true });
  fs.writeFileSync(path.join(sd, 'project.json'), JSON.stringify({ projectDir: dir }));
  for (const rel of copies) fs.writeFileSync(baselinePath(sd, rel), JSON.stringify({ version: 1, relPath: rel, existed: true, isBinary: false, encoding: 'utf8', content: 'before', capturedAt: new Date().toISOString() }));
  return sd;
}

describe('ids', () => {
  it('a link and the real folder have one id, the real one', () => {
    expect(projectId(link)).toBe(projectId(real));
    expect(projectId(real)).toBe(oldId(real)); // without a link nothing changes
    expect(storageDirFor(link, env)).toBe(path.join(root(), oldId(real)));
  });
  it('a folder that does not exist yet, below a link', () => {
    expect(projectId(path.join(link, 'new', 'deeper'))).toBe(projectId(path.join(real, 'new', 'deeper')));
  });
  it('Windows does not resolve links', () => {
    pathEnv.platform = 'win32';
    expect(projectId(link)).toBe(oldId(link));
    expect(projectId(link)).not.toBe(projectId(real));
    expect(sameDir(link, real)).toBe(false);
  });
  it.runIf(process.platform === 'win32')('Windows ids are exactly as before', () => {
    pathEnv.platform = 'win32';
    expect(projectId('C:\\Users\\demo\\demo-workspace')).toBe('275ad3dd53bae21b');
    expect(projectId('D:/work/demo-backend/')).toBe('69a72e79ee9a0766');
  });
});

describe('relative paths in all four spellings', () => {
  it.each([
    ['real', 'real'],
    ['real', 'link'],
    ['link', 'real'],
    ['link', 'link'],
  ])('project %s, file %s', (p, f) => {
    const spell = { real, link } as Record<string, string>;
    expect(toRelPath(spell[p], path.join(spell[f], 'src', 'a.txt'))).toBe('src/a.txt');
    expect(toRelPath(spell[p], path.join(spell[f], 'gone', 'deeper', 'b.txt'))).toBe('gone/deeper/b.txt');
    expect(toRelPath(spell[p], spell[f])).toBeUndefined();
    expect(toRelPath(spell[p], path.join(tmp, 'other.txt'))).toBeUndefined();
  });
  it('a link inside the project is not followed', () => {
    const outside = path.join(tmp, 'demo-backend');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(real, 'out'), 'junction');
    fs.symlinkSync(real, path.join(real, 'self'), 'junction');
    expect(toRelPath(real, path.join(real, 'out', 'x.txt'))).toBe('out/x.txt');
    expect(toRelPath(real, path.join(link, 'self', 'x.txt'))).toBe('self/x.txt');
    expect(toRelPath(outside, path.join(real, 'out', 'x.txt'))).toBe('x.txt');
  });
  it('an open folder reached through a link inside the project does not take its files over', () => {
    const outside = path.join(tmp, 'demo-backend');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(real, 'out'), 'junction');
    markRoot(outside);
    expect(routeFor(real, path.join(real, 'out', 'x.txt'), env)).toEqual({ root: real, relPath: 'out/x.txt' });
  });
});

function markRoot(dir: string): void {
  const sd = storageDirFor(dir, env);
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings: [dir] } } }));
}

describe('a project opened through a link', () => {
  it.each([
    ['VS Code the link, Claude the real folder', () => [link, real]],
    ['VS Code the real folder, Claude the link', () => [real, link]],
  ])('%s', async (_, dirs) => {
    const [editor, claude] = dirs();
    markRoot(editor);
    const file = path.join(real, 'src', 'a.txt');
    fs.writeFileSync(file, 'before');
    for (const spelled of [file, path.join(link, 'src', 'a.txt')]) {
      expect(ownerRoot(spelled, env)).toBeDefined();
      expect(routeFor(claude, spelled, env)).toEqual({ root: claude, relPath: 'src/a.txt' });
    }
    const run = (event: string, extra: object = {}) =>
      runHook(['--claude-review', event], JSON.stringify({ session_id: 's', cwd: claude, ...extra }), env);
    await run('UserPromptSubmit', { prompt: 'change it' });
    await run('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(editor, 'src', 'a.txt') } });
    const sd = storageDirFor(editor, env);
    expect(sd).toBe(storageDirFor(claude, env));
    expect(fs.existsSync(baselinePath(sd, 'src/a.txt'))).toBe(true);
    const state = JSON.parse(fs.readFileSync(path.join(sd, 'state.json'), 'utf8'));
    expect(state.running).toBe(true);
    expect(state.lockedBy).toBeUndefined(); // not taken for another folder
    await run('Stop');
    expect(JSON.parse(fs.readFileSync(path.join(sd, 'state.json'), 'utf8')).running).toBe(false);
  });

  it('a deleted file in the other spelling', async () => {
    expect(await captureBaseline(link, path.join(real, 'src', 'never.txt'), env)).toBe('created');
    expect(fs.existsSync(baselinePath(storageDirFor(real, env), 'src/never.txt'))).toBe(true);
  });
});

/** The folder `dir` turns into a link to `target`, as with `mv app app-old; ln -s app-new app`. */
function becomesLink(dir: string, target: string): void {
  if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);
  else fs.renameSync(dir, `${dir}-old`);
  fs.symlinkSync(target, dir, 'junction');
}

describe('one project never gets the saved copies of another', () => {
  let next: string;
  beforeEach(() => {
    next = path.join(tmp, 'demo-backend');
    fs.mkdirSync(next);
  });
  const own = (dir: string) => path.join(root(), oldId(dir));

  it('a project folder that was replaced by a link', () => {
    oldFolder(real);
    becomesLink(real, next);
    expect(storageDirFor(next, env)).toBe(own(next));
    expect(storageDirFor(real, env)).toBe(own(next));
  });
  it('a link that points to another project now, with data of 0.8.0 under its name', () => {
    oldFolder(link);
    expect(storageDirFor(real, env)).toBe(own(real));
    expect(storageDirFor(link, env)).toBe(own(real));
    becomesLink(link, next);
    expect(storageDirFor(link, env)).toBe(own(next));
    expect(storageDirFor(next, env)).toBe(own(next));
    expect(storageDirFor(real, env)).toBe(own(real));
  });
  it('the data under the name of a link stays on the disk', () => {
    const sd = oldFolder(link);
    storageDirFor(link, env);
    expect(fs.existsSync(baselinePath(sd, 'a.txt'))).toBe(true);
  });
  it('project.json names the real folder, so a link that moves on does not mislead later', async () => {
    fs.writeFileSync(path.join(real, 'src', 'a.txt'), 'before');
    await captureBaseline(link, path.join(link, 'src', 'a.txt'), env);
    expect(await projectOf(storageDirFor(real, env))).toBe(real);
  });
  it('a project known by its link and by its real path counts once, as Enable wrote it', () => {
    oldFolder(real);
    fs.writeFileSync(path.join(root(), 'enabled-projects.json'), JSON.stringify([link]));
    expect(knownProjects(root())).toEqual([link]);
  });
  it('no other project is looked at to find a folder', () => {
    oldFolder(link);
    const asked: string[] = [];
    const realpath = pathEnv.realpath;
    pathEnv.realpath = (p) => (asked.push(p), realpath(p));
    try {
      storageDirFor(next, env);
    } finally {
      pathEnv.realpath = realpath;
    }
    expect(asked).toEqual([next]);
  });
});
