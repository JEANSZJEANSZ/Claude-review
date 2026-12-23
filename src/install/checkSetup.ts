// "Check Setup": finds out whether the hooks can work on this machine, by running them in a throwaway folder.
// Node only: no `vscode` import, so it is unit-testable.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { baselinePath, statePath, storageDirFor, storageRoot } from '../shared/paths';
import { hookCommand, type HookEvent, hooksUpToDate, isEnabled, parseSettings } from './settings';
import { normPath, settingsFilePath } from './settingsFile';

export type CheckStatus = 'ok' | 'problem' | 'info';

export interface Check {
  status: CheckStatus;
  /** One plain sentence. */
  text: string;
  /** What to do about it. */
  fix?: string;
}

export interface RunOutcome {
  /** Undefined: the program did not start, or was stopped after the time limit. */
  code: number | undefined;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Run through the system's shell, as Claude Code runs a hook. */
  shell?: boolean;
  input?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export type Run = (command: string, args: string[], opts?: RunOptions) => Promise<RunOutcome>;

const TIMEOUT_MS = 30_000;

/** Never rejects. */
export const runProgram: Run = (command, args, opts = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timer: NodeJS.Timeout | undefined;
    const done = (code: number | undefined): void => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    try {
      const child = spawn(command, args, { shell: opts.shell ?? false, env: opts.env ?? process.env, cwd: opts.cwd, windowsHide: true });
      timer = setTimeout(() => {
        stderr += `stopped after ${TIMEOUT_MS / 1000} seconds`;
        child.kill();
        done(undefined);
      }, TIMEOUT_MS);
      child.stdout.on('data', (d) => (stdout += String(d)));
      child.stderr.on('data', (d) => (stderr += String(d)));
      child.on('error', (e) => {
        stderr += e.message;
        done(undefined);
      });
      child.on('close', (code) => done(code ?? undefined));
      child.stdin.on('error', () => {}); // the program ended without reading its input
      child.stdin.end(opts.input ?? '');
    } catch (e) {
      stderr += e instanceof Error ? e.message : String(e);
      done(undefined);
    }
  });

const firstLine = (text: string): string => text.trim().split(/\r?\n/)[0] ?? '';

/** `node --version` and `git --version`. */
export async function checkPrograms(run: Run): Promise<{ node: Check; git: Check }> {
  const [node, git] = await Promise.all([run('node', ['--version']), run('git', ['--version'])]);
  return {
    node:
      node.code === 0
        ? { status: 'ok', text: `Node.js was found (${firstLine(node.stdout)}).` }
        : {
            status: 'problem',
            text: 'Node.js was not found. Claude Review cannot see any change without it.',
            fix: 'Install Node.js on this machine so that "node --version" works in a new terminal, then restart VS Code.',
          },
    git:
      git.code === 0
        ? { status: 'ok', text: `Git was found (${firstLine(git.stdout).replace(/^git version /, '')}).` }
        : {
            status: 'problem',
            text: 'Git was not found. Changes made by shell commands are not shown; direct edits still are.',
            fix: 'Install Git on this machine, then restart VS Code.',
          },
  };
}

/** The content a saved copy holds, or undefined when there is no such copy. */
function savedText(storageDir: string, relPath: string): string | undefined {
  try {
    const rec = JSON.parse(fs.readFileSync(baselinePath(storageDir, relPath), 'utf8')) as { content: string; encoding: BufferEncoding };
    return Buffer.from(rec.content, rec.encoding).toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * Plays one short prompt in a throwaway folder with its own storage: the real hook commands run through the shell, one
 * file changes by an edit and one by a "shell command", and both must have a saved copy. The user's files, storage and
 * settings are not touched, and Claude is not called.
 */
export async function trialRun(hookJs: string, run: Run, withGit: boolean): Promise<Check[]> {
  let base: string | undefined;
  try {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-review-check-')));
    const project = path.join(base, 'project');
    fs.mkdirSync(project);
    const env = { ...process.env, CLAUDE_REVIEW_HOME: path.join(base, 'storage'), CLAUDE_PROJECT_DIR: project };
    const storage = storageDirFor(project, env);
    const edited = path.join(project, 'edited.txt');
    const shell = path.join(project, 'shell.txt');
    fs.writeFileSync(edited, 'before');
    fs.writeFileSync(shell, 'before');

    let failure = '';
    const hook = async (event: HookEvent, tool?: { name: string; id: string; input: object }): Promise<void> => {
      const input = JSON.stringify({
        session_id: 'check-setup',
        cwd: project,
        hook_event_name: event,
        ...(event === 'UserPromptSubmit' ? { prompt: 'check' } : {}),
        ...(tool ? { tool_name: tool.name, tool_use_id: tool.id, tool_input: tool.input } : {}),
      });
      const r = await run(hookCommand(hookJs, event), [], { shell: true, input, env, cwd: project });
      if (r.code !== 0 && !failure) failure = firstLine(r.stderr) || `exit code ${r.code ?? 'none'}`;
    };

    const edit = { name: 'Edit', id: 'check-1', input: { file_path: edited, old_string: 'before', new_string: 'after' } };
    await hook('UserPromptSubmit');
    await hook('PreToolUse', edit);
    fs.writeFileSync(edited, 'after');
    await hook('PostToolUse', edit);
    const checks: Check[] = [
      savedText(storage, 'edited.txt') === 'before'
        ? { status: 'ok', text: 'Trial run: a file edit was recorded.' }
        : {
            status: 'problem',
            text: `Trial run: a file edit was not recorded${failure ? ` (${failure})` : ''}.`,
            fix: 'Fix the problems above first. If there are none, report this result as an issue.',
          },
    ];
    if (withGit) {
      const bash = { name: 'Bash', id: 'check-2', input: { command: 'check' } };
      await hook('PreToolUse', bash);
      fs.writeFileSync(shell, 'after');
      await hook('PostToolUse', bash);
      checks.push(
        savedText(storage, 'shell.txt') === 'before'
          ? { status: 'ok', text: 'Trial run: a change by a shell command was recorded.' }
          : {
              status: 'problem',
              text: `Trial run: a change by a shell command was not recorded${failure ? ` (${failure})` : ''}.`,
              fix: 'Fix the problems above first. If there are none, report this result as an issue.',
            },
      );
    }
    return checks;
  } catch (e) {
    return [{ status: 'problem', text: `The trial run could not start: ${e instanceof Error ? e.message : String(e)}` }];
  } finally {
    try {
      if (base) fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // a leftover in the temp folder
    }
  }
}

/** Whether the storage folder can be written. */
export function checkStorage(root: string = storageRoot()): Check {
  const probe = path.join(root, `.check-${process.pid}.tmp`);
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(probe, '');
    return { status: 'ok', text: 'The storage folder can be written.' };
  } catch (e) {
    return {
      status: 'problem',
      text: `The storage folder cannot be written (${(e as NodeJS.ErrnoException).code ?? 'unknown error'}).`,
      fix: 'Give your user write access to the .claude-review folder in your home folder.',
    };
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // never written
    }
  }
}

function hooksSwitchedOff(file: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { disableAllHooks?: unknown }).disableAllHooks === true;
  } catch {
    return false;
  }
}

/** The hooks of one project folder, and whether Claude has used them. */
export function checkFolder(dir: string, extensionDir: string, now: number = Date.now(), env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): Check[] {
  let settings: object;
  try {
    settings = parseSettings(fs.readFileSync(settingsFilePath(dir), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      return [{ status: 'problem', text: `.claude/settings.local.json cannot be read: ${e instanceof Error ? e.message : String(e)}`, fix: 'Correct that file, then check again.' }];
    }
    settings = {};
  }
  if (!isEnabled(settings)) {
    return [{ status: 'problem', text: 'Claude Review is not turned on for this folder.', fix: 'Run "Claude Review: Enable for this Workspace".' }];
  }
  const checks: Check[] = [];
  checks.push(
    hooksUpToDate(settings, normPath(extensionDir), normPath)
      ? { status: 'ok', text: 'The hooks are installed and belong to this version.' }
      : { status: 'problem', text: 'The hooks belong to another version or another editor.', fix: 'Run "Claude Review: Enable for this Workspace" again.' },
  );
  const files = [path.join(dir, '.claude', 'settings.local.json'), path.join(dir, '.claude', 'settings.json'), path.join(env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'settings.json')];
  if (files.some(hooksSwitchedOff)) {
    checks.push({ status: 'problem', text: 'All Claude Code hooks are switched off ("disableAllHooks" in a Claude Code settings file).', fix: 'Remove "disableAllHooks" from that file.' });
  }
  try {
    const minutes = Math.max(0, Math.round((now - fs.statSync(statePath(storageDirFor(dir, env))).mtimeMs) / 60_000));
    const ago = minutes < 2 ? 'just now' : minutes < 120 ? `${minutes} minutes ago` : minutes < 2880 ? `${Math.round(minutes / 60)} hours ago` : `${Math.round(minutes / 1440)} days ago`;
    checks.push({ status: 'info', text: `Last sign of Claude in this folder: ${ago}.` });
  } catch {
    checks.push({
      status: 'info',
      text: 'Claude has not used the hooks in this folder yet.',
      fix: 'Start a new Claude Code session in exactly this folder, on this machine, and send a prompt that changes a file.',
    });
  }
  return checks;
}

export interface Section {
  title: string;
  checks: Check[];
}

export function countProblems(sections: Section[]): number {
  return sections.flatMap((s) => s.checks).filter((c) => c.status === 'problem').length;
}

const MARK: Record<CheckStatus, string> = { ok: '[OK]     ', problem: '[PROBLEM]', info: '[INFO]   ' };

/** The report as plain text. It holds folder names, but no paths. */
export function formatReport(sections: Section[]): string[] {
  const lines: string[] = [];
  for (const { title, checks } of sections) {
    lines.push(title);
    for (const c of checks) {
      lines.push(`  ${MARK[c.status]} ${c.text}`);
      if (c.fix) lines.push(`            What to do: ${c.fix}`);
    }
    lines.push('');
  }
  const n = countProblems(sections);
  lines.push(n === 0 ? 'Result: no problems found.' : `Result: ${n} problem${n === 1 ? '' : 's'} found.`);
  return lines;
}
