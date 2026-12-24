import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { captureBaseline, routeFor } from '../../src/hook/capture';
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

describe('a storage folder under the old spelling', () => {
  it('with a pending change keeps being used, from both spellings', () => {
    const sd = oldFolder(link);
    expect(storageDirFor(real, env)).toBe(sd); // this side has never heard of the link
    expect(storageDirFor(link, env)).toBe(sd);
  });
  it('stays in use after the last change is kept', async () => {
    const sd = oldFolder(link);
    expect(storageDirFor(real, env)).toBe(sd);
    fs.rmSync(path.join(sd, 'baselines'), { recursive: true });
    expect(storageDirFor(real, env)).toBe(sd);
    expect(storageDirFor(link, env)).toBe(sd);
    expect(await projectOf(sd)).toBe(link);
  });
  it('with history only keeps being used', () => {
    const sd = oldFolder(link, []);
    fs.mkdirSync(path.join(sd, 'history', 'x'), { recursive: true });
    expect(storageDirFor(real, env)).toBe(sd);
  });
  it('without changes or history is left behind', () => {
    oldFolder(link, []);
    expect(storageDirFor(real, env)).toBe(path.join(root(), oldId(real)));
    expect(storageDirFor(link, env)).toBe(path.join(root(), oldId(real)));
  });
  it('both folders hold data: changes to review win over history, and the choice stays', () => {
    const legacy = oldFolder(link);
    const own = oldFolder(real, []);
    fs.mkdirSync(path.join(own, 'history', 'x'), { recursive: true });
    expect(storageDirFor(real, env)).toBe(legacy);
    fs.writeFileSync(baselinePath(own, 'b.txt'), '{}');
    expect(storageDirFor(link, env)).toBe(legacy);
    expect(fs.existsSync(baselinePath(own, 'b.txt'))).toBe(true); // nothing is moved or deleted
  });
  it('both have changes to review: the newer one', () => {
    const legacy = oldFolder(link);
    const own = oldFolder(real);
    fs.utimesSync(path.join(legacy, 'baselines'), new Date(1000), new Date(1000));
    expect(storageDirFor(link, env)).toBe(own);
    expect(storageDirFor(real, env)).toBe(own);
  });
  it('that was deleted afterwards is forgotten', () => {
    const sd = oldFolder(link);
    expect(storageDirFor(real, env)).toBe(sd);
    fs.rmSync(sd, { recursive: true });
    expect(storageDirFor(real, env)).toBe(path.join(root(), oldId(real)));
  });
  it('a new folder whose link now points elsewhere is not handed to the new target', () => {
    const next = path.join(tmp, 'demo-backend');
    fs.mkdirSync(next);
    const sd = oldFolder(real); // named by the real folder, but it records the link's spelling
    fs.writeFileSync(path.join(sd, 'project.json'), JSON.stringify({ projectDir: link }));
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(next, link, 'junction');
    expect(storageDirFor(next, env)).toBe(path.join(root(), oldId(next)));
  });
  it('is never looked for on Windows', () => {
    oldFolder(link);
    pathEnv.platform = 'win32';
    expect(storageDirFor(real, env)).toBe(path.join(root(), oldId(real)));
    expect(fs.existsSync(path.join(root(), 'links'))).toBe(false);
  });
});
