import { spawn as nodeSpawn } from 'node:child_process';
import * as os from 'node:os';
import type { ClaudeBin } from '../commitMsg/claudeCli';
import { compareVersions } from '../update/release';

/** First Claude Code version with the `Interrupt` hook. Older ones may reject a settings file that names it. */
export const TURN_END_MIN = '2.1.335';

/** Whether this Claude Code version knows the events that end a turn without Stop (Interrupt, StopFailure, SessionEnd). */
export function turnEndSupported(version: string | undefined): boolean {
  return !!version && compareVersions(version, TURN_END_MIN) >= 0;
}

const CLI_TIMEOUT_MS = 5000;

/** `claude --version`; undefined when it cannot be found out. Never rejects. */
export function readCliVersion(bin: ClaudeBin, opts: { timeoutMs?: number; spawn?: typeof nodeSpawn } = {}): Promise<string | undefined> {
  return new Promise((resolve) => {
    let stdout = '';
    try {
      // No shell, and not started in a project folder: nothing there may decide what runs.
      const child = (opts.spawn ?? nodeSpawn)(bin.command, [...(bin.prefixArgs ?? []), '--version'], { shell: false, cwd: os.homedir(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const done = (version: string | undefined): void => {
        clearTimeout(timer);
        resolve(version);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        done(undefined);
      }, opts.timeoutMs ?? CLI_TIMEOUT_MS);
      child.stdout?.on('data', (d) => (stdout += String(d)));
      child.on('error', () => done(undefined));
      child.on('close', (code) => done(code === 0 ? /^\s*(\d+\.\d+\.\d+)/.exec(stdout)?.[1] : undefined));
    } catch {
      resolve(undefined);
    }
  });
}

/** The version that decides about the hooks: the Claude Code extension's, else what the CLI says. */
export async function claudeVersion(extensionVersion: string | undefined, cli: () => Promise<string | undefined>): Promise<string | undefined> {
  return extensionVersion ?? cli().catch(() => undefined);
}
