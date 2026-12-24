// "Check Setup": finds out whether the hooks can work on this machine, by running them in a throwaway folder.
// Node only: no `vscode` import, so it is unit-testable.
import { type ChildProcess, spawn } from 'node:child_process';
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
  /** Stopped after the time limit. */
  timedOut?: boolean;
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
/** The hook is built for this version (esbuild.mjs). */
const MIN_NODE = 18;

/** Where a program is, or undefined. */
export type Find = (name: string) => string | undefined;

/**
 * The full path of a program on the PATH. A name alone would let Windows take a file of that name from the current
 * folder; relative PATH entries and the current folder are skipped for the same reason.
 */
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const win = process.platform === 'win32';
  const here = normPath(process.cwd());
  for (const entry of (env.PATH ?? '').split(path.delimiter)) {
    const dir = entry.replace(/^"|"$/g, ''); // Windows PATH entries may be quoted
    if (!path.isAbsolute(dir) || normPath(path.resolve(dir)) === here) continue;
    for (const file of win ? [`${name}.exe`, `${name}.com`] : [name]) {
      const full = path.join(dir, file);
      try {
        if (!fs.statSync(full).isFile()) continue;
        if (!win) fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
}

/** Ends a program and what it started: a shell that is stopped alone leaves its `node` running. */
function killTree(child: ChildProcess): void {
  try {
    if (child.pid === undefined) return;
    if (process.platform === 'win32') spawn(taskkillPath(), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    else process.kill(-child.pid, 'SIGKILL'); // its own process group, see `detached`
  } catch {
    child.kill();
  }
}

/** Never rejects. */
export const runProgram: Run = (command, args, opts = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timer: NodeJS.Timeout | undefined;
    const done = (code: number | undefined, timedOut = false): void => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    };
    try {
      const child = spawn(command, args, { shell: opts.shell ?? false, env: opts.env ?? process.env, cwd: opts.cwd, windowsHide: true, detached: process.platform !== 'win32' });
      timer = setTimeout(() => {
        killTree(child);
        done(undefined, true);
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

/**
 * An error text for the report, which users paste into public issues: the known folders by name, and no other path.
 * `folders`: path -> the name to show.
 */
export function withoutPaths(text: string, folders: Record<string, string> = {}): string {
  let out = text;
  const known = Object.entries({ ...folders, [os.tmpdir()]: '<temp>', [os.homedir()]: '<home>' }).sort((a, b) => b[0].length - a[0].length);
  for (const [dir, name] of known) {
    const pattern = dir.split(/[\\/]+/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]+');
    if (dir.length > 1) out = out.replace(new RegExp(pattern, 'gi'), name);
  }
  return out.replace(/(?:[A-Za-z]:[\\/]|\\\\|(?<![\w<>.])\/)(?:[^\s'"():]+)/g, '<path>');
}

/** Why a hook run failed: the line that names the error, not the first line of a Node.js stack (a file location). */
function reasonOf(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  return (lines.find((l) => /^\s*(?:Uncaught )?\w*Error\b/.test(l)) ?? [...lines].reverse().find((l) => /error|cannot|failed/i.test(l)) ?? lines[0] ?? '').trim().slice(0, 300);
}

/** `node --version` and `git --version`. `remote`: VS Code runs this on another machine (Remote - SSH, a container). */
export async function checkPrograms(run: Run, remote = false, find: Find = findProgram): Promise<{ node: Check; git: Check }> {
  const restart = remote ? 'run "Remote-SSH: Kill VS Code Server on Host" and connect again' : 'close VS Code completely and open it again';
  const version = async (name: string): Promise<RunOutcome> => {
    const file = find(name);
    return file ? run(file, ['--version']) : { code: undefined, stdout: '', stderr: '' };
  };
  const [node, git] = await Promise.all([version('node'), version('git')]);
  return {
    node:
      node.code === 0 && Number(/^v(\d+)/.exec(node.stdout.trim())?.[1] ?? MIN_NODE) < MIN_NODE
        ? {
            status: 'problem',
            text: `Node.js is too old (${firstLine(node.stdout)}). Claude Review needs version ${MIN_NODE} or newer.`,
            fix: `Install a newer Node.js on this machine, then ${restart}.`,
          }
        : node.code === 0
        ? { status: 'ok', text: `Node.js was found (${firstLine(node.stdout)}).` }
        : {
            status: 'problem',
            text: 'Node.js was not found. Claude Review cannot see any change without it.',
            fix: `Install Node.js on this machine, then ${restart}. If "node --version" already works in a terminal, VS Code does not know its folder: the same restart, or a Node.js installed for all users, usually helps.`,
          },
    git:
      git.code === 0
        ? { status: 'ok', text: `Git was found (${firstLine(git.stdout).replace(/^git version /, '')}).` }
        : {
            status: 'problem',
            text: 'Git was not found. Changes made by shell commands are not shown; direct edits still are.',
            fix: `Install Git on this machine, then ${restart}.`,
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

    const folders = { [base]: '<temp>', [path.dirname(path.dirname(hookJs))]: '<extension>' };
    let failure = '';
    let slow = false;
    const bad = (what: string): Check => {
      // The hook writes its own errors to its log and still ends without one.
      let log = '';
      try {
        log = fs.readFileSync(path.join(storage, 'hook.log'), 'utf8');
      } catch {
        // none
      }
      const why = slow ? `it took more than ${TIMEOUT_MS / 1000} seconds` : withoutPaths(failure || (/error|cannot|failed/i.test(log) ? reasonOf(log) : ''), folders);
      return {
        status: 'problem',
        text: `Trial run: ${what} was not recorded${why ? ` (${why})` : ''}.`,
        fix: slow ? 'This machine is very slow at the moment. Try again later.' : 'Fix the problems above first. If there are none, report this result as an issue.',
      };
    };
    const hook = async (event: HookEvent, tool?: { name: string; id: string; input: object }): Promise<void> => {
      if (slow) return;
      const input = JSON.stringify({
        session_id: 'check-setup',
        cwd: project,
        hook_event_name: event,
        ...(event === 'UserPromptSubmit' ? { prompt: 'check' } : {}),
        ...(tool ? { tool_name: tool.name, tool_use_id: tool.id, tool_input: tool.input } : {}),
      });
      const r = await run(hookCommand(hookJs, event), [], { shell: true, input, env, cwd: project });
      if (r.timedOut) slow = true;
      else if (r.code !== 0 && !failure) failure = reasonOf(r.stderr) || `exit code ${r.code ?? 'none'}`;
    };

    const edit = { name: 'Edit', id: 'check-1', input: { file_path: edited, old_string: 'before', new_string: 'after' } };
    await hook('UserPromptSubmit');
    await hook('PreToolUse', edit);
    fs.writeFileSync(edited, 'after');
    await hook('PostToolUse', edit);
    const checks: Check[] = [
      savedText(storage, 'edited.txt') === 'before'
        ? { status: 'ok', text: 'Trial run: a file edit was recorded.' }
        : bad('a file edit'),
    ];
    if (withGit) {
      const bash = { name: 'Bash', id: 'check-2', input: { command: 'check' } };
      await hook('PreToolUse', bash);
      fs.writeFileSync(shell, 'after');
      await hook('PostToolUse', bash);
      checks.push(
        savedText(storage, 'shell.txt') === 'before'
          ? { status: 'ok', text: 'Trial run: a change by a shell command was recorded.' }
          : bad('a change by a shell command'),
      );
    }
    return checks;
  } catch (e) {
    return [{ status: 'problem', text: `The trial run could not start: ${withoutPaths(e instanceof Error ? e.message : String(e))}` }];
  } finally {
    try {
      if (base) fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // a leftover in the temp folder
    }
  }
}

/** The storage folder for the report: below the home folder only, because users paste the report into public issues. */
function shownFolder(dir: string, home: string): string {
  const rel = path.relative(home, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return 'outside your home folder (set by CLAUDE_REVIEW_HOME)';
  return ['<home>', ...rel.split(path.sep)].filter(Boolean).join('/');
}

function accountName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return 'unknown'; // a user without a password entry, as in some containers
  }
}

/** Whether the storage folder can be written, where it is and which account writes it. */
export function checkStorage(root: string = storageRoot(), home: string = os.homedir(), user: string = accountName()): Check {
  const probe = path.join(root, `.check-${process.pid}.tmp`);
  const where = `Claude Review runs as the user "${user}". Its storage folder is ${shownFolder(root, home)}`;
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(probe, '');
    return { status: 'ok', text: `${where} and can be written.` };
  } catch (e) {
    return {
      status: 'problem',
      text: `${where}. It cannot be written (${(e as NodeJS.ErrnoException).code ?? 'unknown error'}).`,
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

/** `disableAllHooks` of one settings file; undefined when it says nothing. */
function hooksSwitchedOff(file: string): boolean | undefined {
  try {
    const v = (JSON.parse(fs.readFileSync(file, 'utf8')) as { disableAllHooks?: unknown }).disableAllHooks;
    return typeof v === 'boolean' ? v : undefined;
  } catch {
    return undefined;
  }
}

function openedThroughLink(dir: string): boolean {
  if (process.platform === 'win32') return false; // short names and letter case look like links there
  try {
    return fs.realpathSync(dir) !== path.resolve(dir);
  } catch {
    return false;
  }
}

/** Said when no hook has run in the folder. */
export const NEVER_USED = 'Claude has not used the hooks in this folder yet.';

/** The hooks of one project folder, and whether Claude has used them. */
export function checkFolder(dir: string, extensionDir: string, now: number = Date.now(), env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): Check[] {
  let settings: object;
  try {
    settings = parseSettings(fs.readFileSync(settingsFilePath(dir), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      return [{ status: 'problem', text: `.claude/settings.local.json cannot be read (${(e as NodeJS.ErrnoException).code ?? 'it is not valid JSON'}).`, fix: 'Correct that file, then check again.' }];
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
  if (files.map(hooksSwitchedOff).find((v) => v !== undefined)) {
    checks.push({ status: 'problem', text: 'All Claude Code hooks are switched off ("disableAllHooks" in a Claude Code settings file).', fix: 'Remove "disableAllHooks" from that file.' });
  }
  if (openedThroughLink(dir)) {
    checks.push({ status: 'info', text: 'This folder is opened through a symbolic link.', fix: 'Nothing to do: Claude Review uses the real folder for both.' });
  }
  // A folder that another user made there (for example with sudo) stops the hooks only for this project.
  const storage = storageDirFor(dir, env);
  if ([storage, path.join(storage, 'baselines')].some((d) => fs.existsSync(d) && checkStorage(d).status !== 'ok')) {
    checks.push({ status: 'problem', text: 'The saved copies of this folder cannot be written.', fix: 'Make your user the owner of the .claude-review folder in your home folder, with everything in it.' });
  }
  try {
    const minutes = Math.max(0, Math.round((now - fs.statSync(statePath(storage)).mtimeMs) / 60_000));
    const ago = minutes < 2 ? 'just now' : minutes < 120 ? `${minutes} minutes ago` : minutes < 2880 ? `${Math.round(minutes / 60)} hours ago` : `${Math.round(minutes / 1440)} days ago`;
    checks.push({ status: 'info', text: `Last sign of Claude in this folder: ${ago}.` });
  } catch {
    checks.push({
      status: 'info',
      text: NEVER_USED,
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
