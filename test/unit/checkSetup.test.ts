import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkFolder, checkPrograms, checkStorage, countProblems, formatReport, type Run, runProgram, trialRun, withoutPaths } from '../../src/install/checkSetup';
import { mergeHooks } from '../../src/install/settings';
import { statePath, storageDirFor } from '../../src/shared/paths';

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr check-')));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const missing: Run = async () => ({ code: undefined, stdout: '', stderr: 'spawn ENOENT' });

describe('checkPrograms', () => {
  it('finds Node.js and Git here', async () => {
    const { node, git } = await checkPrograms(runProgram);
    expect(node).toMatchObject({ status: 'ok', text: expect.stringMatching(/v\d+\./) });
    expect(git).toMatchObject({ status: 'ok', text: expect.stringMatching(/\d+\.\d+/) });
  });
  it('says what to do when they are missing', async () => {
    const { node, git } = await checkPrograms(missing);
    expect(node).toMatchObject({ status: 'problem', text: expect.stringContaining('Node.js was not found'), fix: expect.stringContaining('Install Node.js') });
    expect(git).toMatchObject({ status: 'problem', text: expect.stringContaining('Git was not found') });
  });
});

describe('an old Node.js', () => {
  it('is a problem', async () => {
    const { node } = await checkPrograms(async () => ({ code: 0, stdout: 'v12.22.9\n', stderr: '' }));
    expect(node).toMatchObject({ status: 'problem', text: expect.stringContaining('too old (v12.22.9)') });
  });
});

describe('withoutPaths', () => {
  it('names known folders and hides every other path', () => {
    expect(withoutPaths(`cannot open ${path.join(os.homedir(), 'x y', 'a.js')}: EACCES`)).toBe(`cannot open <home>${path.sep}x y${path.sep}a.js: EACCES`);
    expect(withoutPaths("open '/srv/demo/a.js' and C:\\demo\\b.js: EACCES")).toBe("open '<path>' and <path>: EACCES");
    expect(withoutPaths('exit code 1, and/or 2')).toBe('exit code 1, and/or 2');
  });
});

describe('runProgram', () => {
  it('a program that does not exist gives no code and does not throw', async () => {
    expect((await runProgram('claude-review-no-such-program', [])).code).toBeUndefined();
  });
});

describe('trialRun', () => {
  // The path has a space, as a user folder can have.
  it('the real hook records an edit and a shell change, and leaves nothing behind', async () => {
    const hookJs = path.join(tmp, 'dist', 'hook.js');
    await build({ entryPoints: ['src/hook/hook.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: hookJs, logLevel: 'silent' });
    const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('claude-review-check-')));
    const checks = await trialRun(hookJs, runProgram, true);
    expect(checks).toEqual([
      { status: 'ok', text: 'Trial run: a file edit was recorded.' },
      { status: 'ok', text: 'Trial run: a change by a shell command was recorded.' },
    ]);
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('claude-review-check-') && !before.has(n))).toEqual([]);
  }, 60_000);
  it('names the error of a hook that crashes, without a path', async () => {
    const hookJs = path.join(tmp, 'dist', 'hook.js');
    fs.mkdirSync(path.dirname(hookJs));
    fs.writeFileSync(hookJs, "throw new TypeError('demo ' + __filename)");
    const [check] = await trialRun(hookJs, runProgram, false);
    expect(check.text).toMatch(/not recorded \(TypeError: demo <extension>.dist.hook\.js\)/);
  }, 60_000);
  it('stops after the first hook that is too slow', async () => {
    let runs = 0;
    const checks = await trialRun(path.join(tmp, 'hook.js'), async () => (runs++, { code: undefined, stdout: '', stderr: '', timedOut: true }), true);
    expect(runs).toBe(1);
    expect(checks[0]).toMatchObject({ status: 'problem', text: expect.stringContaining('more than 30 seconds') });
  });
  it('reports a problem when the hook does nothing', async () => {
    const checks = await trialRun(path.join(tmp, 'missing.js'), missing, false);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: 'problem', text: expect.stringContaining('spawn ENOENT') });
  });
});

describe('checkFolder', () => {
  const setup = (settings?: object) => {
    const dir = path.join(tmp, 'demo-workspace');
    const env = { CLAUDE_REVIEW_HOME: path.join(tmp, 'storage') };
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    if (settings) fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify(settings));
    return { dir, env, ext: path.join(tmp, 'ext'), check: () => checkFolder(dir, path.join(tmp, 'ext'), Date.now(), env, path.join(tmp, 'home')) };
  };
  const ours = () => mergeHooks({}, path.join(tmp, 'ext', 'dist', 'hook.js'));

  it('not turned on', () => {
    expect(setup().check()).toMatchObject([{ status: 'problem', text: 'Claude Review is not turned on for this folder.' }]);
  });
  it('turned on, never used', () => {
    expect(setup(ours()).check()).toMatchObject([{ status: 'ok' }, { status: 'info', text: 'Claude has not used the hooks in this folder yet.' }]);
  });
  it('turned on and used', () => {
    const s = setup(ours());
    const file = statePath(storageDirFor(s.dir, s.env));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    expect(s.check()[1]).toEqual({ status: 'info', text: 'Last sign of Claude in this folder: just now.' });
  });
  it('hooks of another version', () => {
    expect(setup(mergeHooks({}, path.join(tmp, 'old', 'dist', 'hook.js'))).check()[0]).toMatchObject({ status: 'problem', text: expect.stringContaining('another version') });
  });
  it.skipIf(process.platform === 'win32')('a folder opened through a symbolic link', () => {
    const s = setup(ours());
    const link = path.join(tmp, 'link');
    fs.symlinkSync(s.dir, link);
    expect(checkFolder(link, s.ext, Date.now(), s.env, tmp)).toContainEqual(expect.objectContaining({ status: 'info', text: 'This folder is opened through a symbolic link.' }));
    expect(JSON.stringify(s.check())).not.toContain('symbolic link');
  });
  it('disableAllHooks', () => {
    expect(setup({ ...ours(), disableAllHooks: true }).check()[1]).toMatchObject({ status: 'problem', text: expect.stringContaining('switched off') });
  });
  it('disableAllHooks: the settings nearest to the project decide', () => {
    const s = setup({ ...ours(), disableAllHooks: false });
    fs.writeFileSync(path.join(s.dir, '.claude', 'settings.json'), JSON.stringify({ disableAllHooks: true }));
    expect(s.check().filter((c) => c.status === 'problem')).toEqual([]);
  });
  it('a storage folder that cannot be written', () => {
    const s = setup(ours());
    fs.mkdirSync(path.join(tmp, 'storage'));
    fs.writeFileSync(storageDirFor(s.dir, s.env), ''); // a file in its place
    expect(s.check()).toContainEqual(expect.objectContaining({ status: 'problem', text: 'The saved copies of this folder cannot be written.' }));
  });
  it('a damaged settings file', () => {
    const s = setup();
    fs.writeFileSync(path.join(s.dir, '.claude', 'settings.local.json'), '{');
    fs.writeFileSync(path.join(s.dir, '.claude', 'settings.local.json'), '{"env":{"KEY":"demo-secret"x}}');
    const [check] = s.check();
    expect(check).toMatchObject({ status: 'problem', text: expect.stringContaining('not valid JSON') });
    expect(JSON.stringify(check)).not.toContain('demo-secret');
  });
});

describe('checkStorage', () => {
  it('writable, and not', () => {
    expect(checkStorage(path.join(tmp, 'storage')).status).toBe('ok');
    expect(fs.readdirSync(path.join(tmp, 'storage'))).toEqual([]);
    fs.writeFileSync(path.join(tmp, 'file'), '');
    expect(checkStorage(path.join(tmp, 'file', 'storage')).status).toBe('problem');
  });
});

describe('formatReport', () => {
  it('lists each check with its next step and counts the problems', () => {
    const sections = [{ title: 'This machine', checks: [{ status: 'ok' as const, text: 'Fine.' }, { status: 'problem' as const, text: 'Broken.', fix: 'Repair it.' }] }];
    expect(countProblems(sections)).toBe(1);
    expect(formatReport(sections)).toEqual(['This machine', '  [OK]      Fine.', '  [PROBLEM] Broken.', '            What to do: Repair it.', '', 'Result: 1 problem found.']);
  });
});
