// Runs the Claude Code CLI headless to fill a JSON schema.
// Node only: no `vscode` import, so it is unit-testable.
import { spawn as nodeSpawn } from 'node:child_process';
import * as path from 'node:path';

// Security: the CLI is never run through a shell, on any platform. The
// system prompt and schema can carry repo-controlled text (recent commit
// subjects, ticket prefixes). cmd.exe re-parses `^ % & | < > "` and newlines
// even inside quotes, so a shell would corrupt them or run injected commands.
// An npm `claude.cmd` shim is therefore resolved to its target and that
// target is spawned directly.
export interface ClaudeBin {
  /** Executable to spawn directly (never via a shell). */
  command: string;
  /** Arguments placed before the CLI arguments, e.g. the `cli.js` path when `command` is node. */
  prefixArgs?: string[];
}

export type RunResult =
  | { ok: true; structured: unknown; costUsd: number | null }
  | { ok: false; error: string };

/** The exact CLI arguments. Never `--bare`: it ignores the OAuth login. */
export function buildArgs(model: string, schema: object, system: string): string[] {
  return [
    '-p',
    '--model', model,
    '--tools', '',
    '--strict-mcp-config',
    '--setting-sources', 'user',
    '--settings', '{"disableAllHooks":true}',
    '--no-session-persistence',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(schema),
    '--system-prompt', system,
  ];
}

function isShim(command: string): boolean {
  return /\.(cmd|bat)$/i.test(command);
}

/**
 * Resolves an npm-style `.cmd` shim to the program it runs, without running it.
 * A native `.exe` target is spawned directly; a `.js` target is spawned with
 * node (the shim's own `node.exe`, else `node.exe` on PATH). Returns undefined
 * when the shim cannot be read or understood.
 */
export function resolveShim(
  shimPath: string,
  io: { exists(p: string): boolean; which(name: string): string | undefined; readFile(p: string): string | undefined },
): ClaudeBin | undefined {
  const text = io.readFile(shimPath);
  if (!text) return undefined;
  const w = path.win32;
  const dir = w.dirname(shimPath);
  const exes: string[] = [];
  const scripts: string[] = [];
  for (const m of text.matchAll(/"([^"\r\n]+)"/g)) {
    const raw = m[1].replace(/%~dp0%?|%dp0%/gi, dir + '\\');
    if (raw.includes('%') || !w.isAbsolute(raw)) continue;
    const target = w.normalize(raw);
    const base = w.basename(target).toLowerCase();
    if (base === 'node.exe') continue;
    if (base.endsWith('.exe')) exes.push(target);
    else if (/\.(c|m)?js$/.test(base)) scripts.push(target);
  }
  const exe = exes.find((p) => io.exists(p));
  if (exe) return { command: exe };
  const script = scripts.find((p) => io.exists(p));
  if (!script) return undefined;
  const localNode = w.join(dir, 'node.exe');
  const node = io.exists(localNode) ? localNode : io.which('node.exe');
  return node ? { command: node, prefixArgs: [script] } : undefined;
}

/** Semver from a folder name like `anthropic.claude-code-2.1.351-win32-x64`. */
function versionOf(folder: string): number[] {
  const m = /-(\d+)\.(\d+)\.(\d+)(?=$|[-+])/.exec(path.basename(folder.replace(/[\\/]+$/, '')));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [-1, -1, -1];
}

function compareDesc(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] - a[i];
  return 0;
}

/**
 * Finds the CLI. Order: the setting; the Claude Code extension's bundled
 * binary (highest version first); `claude` on PATH (win32: `claude.exe`,
 * then `claude.cmd`, resolved to its target). A shim that cannot be resolved
 * counts as not found.
 */
export function findClaude(opts: {
  setting: string;
  extensionPaths: string[];
  platform: NodeJS.Platform;
  exists(p: string): boolean;
  which(name: string): string | undefined;
  /** Reads a `.cmd` shim's text; undefined when unreadable. */
  readFile(p: string): string | undefined;
}): ClaudeBin | undefined {
  const setting = opts.setting.trim();
  if (setting) return isShim(setting) ? resolveShim(setting, opts) : { command: setting };

  const win = opts.platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const binName = win ? 'claude.exe' : 'claude';
  const sorted = [...opts.extensionPaths].sort((a, b) => compareDesc(versionOf(a), versionOf(b)));
  for (const ext of sorted) {
    const candidate = p.join(ext, 'resources', 'native-binary', binName);
    if (opts.exists(candidate)) return { command: candidate };
  }

  const names = win ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const name of names) {
    const found = opts.which(name);
    if (!found) continue;
    if (!isShim(found)) return { command: found };
    const resolved = resolveShim(found, opts);
    if (resolved) return resolved;
  }
  return undefined;
}

/** ENOENT is the not-found message; a coded error (EACCES, EISDIR, EINVAL, UNKNOWN) names the path. */
function spawnError(e: NodeJS.ErrnoException, command: string): string {
  if (e.code === 'ENOENT') return NOT_FOUND;
  if (e.code) return `Could not run the Claude Code CLI at ${command}: ${e.code}. Check claudeReview.commitMessage.claudePath.`;
  return e.message;
}

export const NOT_FOUND =
  'Claude Code CLI not found. Install the Claude Code extension or set claudeReview.commitMessage.claudePath.';

/** Keeps stderr short enough for an error toast. */
function clip(text: string, max = 300): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Parses the last JSON object in stdout (whole text first, then line by line from the end). */
function lastJson(stdout: string): Record<string, unknown> | undefined {
  const tryParse = (s: string): Record<string, unknown> | undefined => {
    try {
      const v: unknown = JSON.parse(s);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const whole = tryParse(stdout.trim());
  if (whole) return whole;
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    const v = tryParse(line);
    if (v) return v;
  }
  return undefined;
}

export function runClaude(
  bin: ClaudeBin,
  args: { model: string; schema: object; system: string; stdin: string; cwd: string; timeoutMs: number; signal?: AbortSignal },
  spawnImpl: typeof import('node:child_process').spawn = nodeSpawn,
): Promise<RunResult> {
  if (args.signal?.aborted) return Promise.resolve({ ok: false, error: 'Cancelled.' });

  const cliArgs = [...(bin.prefixArgs ?? []), ...buildArgs(args.model, args.schema, args.system)];

  return new Promise<RunResult>((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timer: ReturnType<typeof setTimeout> | undefined;

    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = spawnImpl(bin.command, cliArgs, {
        cwd: args.cwd,
        shell: false, // never a shell: see the note at the top of this file
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }

    const onAbort = (): void => {
      child.kill();
      settle({ ok: false, error: 'Cancelled.' });
    };

    function settle(r: RunResult): void {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      args.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    }

    timer = setTimeout(() => {
      child.kill();
      settle({ ok: false, error: `Claude did not answer within ${Math.round(args.timeoutMs / 1000)} s.` });
    }, args.timeoutMs);
    args.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { stdout += d; });
    child.stderr?.on('data', (d: string) => { stderr += d; });
    child.on('error', (e: NodeJS.ErrnoException) => settle({ ok: false, error: spawnError(e, bin.command) }));
    child.on('close', (code: number | null) => {
      const json = lastJson(stdout);
      if (json) {
        if (json.is_error === true) {
          const text = typeof json.result === 'string' && json.result.trim() ? json.result.trim() : clip(stderr);
          settle({ ok: false, error: text || 'Claude returned an error.' });
          return;
        }
        if (json.structured_output !== undefined && json.structured_output !== null) {
          const cost = typeof json.total_cost_usd === 'number' ? json.total_cost_usd : null;
          settle({ ok: true, structured: json.structured_output, costUsd: cost });
          return;
        }
        settle({ ok: false, error: clip(stderr) || 'Claude returned no structured output.' });
        return;
      }
      settle({ ok: false, error: clip(stderr) || `Claude exited with code ${code ?? 'unknown'} and no output.` });
    });

    child.stdin?.on('error', () => { /* the child may exit before reading stdin; close reports it */ });
    child.stdin?.end(args.stdin, 'utf8');
  });
}
