import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkFolder, checkPrograms, checkStorage, countProblems, formatReport, type Run, runProgram, trialRun } from '../../src/install/checkSetup';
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
  it('disableAllHooks', () => {
    expect(setup({ ...ours(), disableAllHooks: true }).check()[1]).toMatchObject({ status: 'problem', text: expect.stringContaining('switched off') });
  });
  it('a damaged settings file', () => {
    const s = setup();
    fs.writeFileSync(path.join(s.dir, '.claude', 'settings.local.json'), '{');
    expect(s.check()).toMatchObject([{ status: 'problem', text: expect.stringContaining('cannot be read') }]);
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
