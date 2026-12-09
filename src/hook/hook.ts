// Hook input contract verified against https://code.claude.com/docs/en/hooks
// (docs.claude.com redirects there): stdin JSON carries tool_name, tool_input, cwd;
// env CLAUDE_PROJECT_DIR is exported to command hooks; settings shape is
// hooks.<Event>[].matcher + .hooks[].{type:"command",command}. matcher is ignored
// for UserPromptSubmit/Stop. tool_input.notebook_path (NotebookEdit) could not be
// confirmed from the fetched part of the page; handled defensively.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { storageDirFor } from '../shared/paths';
import { captureBaseline } from './capture';
import { fillBaselinesFromSnapshot, maybeGc, snapshot, withSnapshotLock } from './shadow';
import { readState, writeState } from './state';

const TRACKED_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

async function log(storageDir: string | undefined, event: string, message: string): Promise<void> {
  if (!storageDir) return;
  try {
    await fsp.mkdir(storageDir, { recursive: true });
    await fsp.appendFile(path.join(storageDir, 'hook.log'), `${new Date().toISOString()} ${event} ${message}\n`);
  } catch {
    // logging must never fail the hook
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** `claudeReview.trackBash`, mirrored by the extension into config.json; missing/unreadable means on. */
async function trackBash(storageDir: string): Promise<boolean> {
  try {
    const cfg = JSON.parse(await fsp.readFile(path.join(storageDir, 'config.json'), 'utf8'));
    return cfg?.trackBash !== false;
  } catch {
    return true;
  }
}

export async function runHook(argv: string[], stdinText: string, env: NodeJS.ProcessEnv): Promise<void> {
  let storageDir: string | undefined;
  const idx = argv.indexOf('--claude-review');
  const event = (idx >= 0 ? argv[idx + 1] : undefined) ?? '(none)';
  try {
    let json: Record<string, unknown> | undefined;
    let parseError: string | undefined;
    try {
      const parsed: unknown = JSON.parse(stdinText);
      if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
      else parseError = 'stdin is not a JSON object';
    } catch (e) {
      parseError = `bad JSON: ${(e as Error).message}`;
    }

    const projectDir = str(env.CLAUDE_PROJECT_DIR) ?? str(json?.cwd);
    if (projectDir) storageDir = storageDirFor(projectDir, env);

    if (event !== 'UserPromptSubmit' && event !== 'PreToolUse' && event !== 'Stop') {
      await log(storageDir, event, `unknown event`);
      return;
    }
    if (!projectDir || !storageDir) return;

    // Messages from the shadow module are flushed before runHook returns: the bundled entry calls
    // process.exit(0) right after, which would drop fire-and-forget writes.
    const pending: Promise<void>[] = [];
    const shadowLog = (m: string) => void pending.push(log(storageDir, event, m));
    const flush = () => Promise.all(pending);

    if (event === 'UserPromptSubmit') return await writeState(storageDir, true); // also clears any old snapshot
    if (event === 'Stop') {
      let sha: string | undefined;
      try {
        sha = (await readState(storageDir)).snapshot;
        if (sha) await fillBaselinesFromSnapshot(projectDir, storageDir, sha, { log: shadowLog });
      } catch (e) {
        shadowLog(`stop fill error: ${(e as Error)?.message ?? String(e)}`);
      } finally {
        await writeState(storageDir, false); // must always unlock, before any optional work
      }
      if (sha) await maybeGc(projectDir, storageDir, { log: shadowLog }).catch(() => {});
      await flush();
      return;
    }

    if (!json) return await log(storageDir, event, parseError ?? 'no input');
    const tool = str(json.tool_name);
    if (tool === 'Bash' || tool === 'PowerShell') {
      // Lazy snapshot: only turns that actually run a shell (Bash, or PowerShell on Windows) pay for it, once, before the first command.
      if ((await readState(storageDir)).running && (await trackBash(storageDir))) {
        // Parallel Bash calls: the first one snapshots, the others wait and then see its snapshot.
        const sd: string = storageDir;
        const locked = await withSnapshotLock(sd, async () => {
          const state = await readState(sd);
          if (!state.running || state.snapshot) return true;
          const sha = await snapshot(projectDir, sd, { log: shadowLog });
          if (!sha) return true;
          const now = await readState(sd); // never overwrite a snapshot taken meanwhile
          if (now.running && !now.snapshot) await writeState(sd, true, sha);
          return true;
        });
        if (locked === undefined && (await readState(storageDir)).running) {
          shadowLog('snapshot lock busy; continuing without waiting further');
        }
      }
      await flush();
      return;
    }
    if (!tool || !TRACKED_TOOLS.has(tool)) return;
    const input = (json.tool_input ?? {}) as Record<string, unknown>;
    const file = str(input.file_path) ?? str(input.notebook_path);
    if (!file) return await log(storageDir, event, `${tool}: no file path`);
    await captureBaseline(projectDir, file, env);
  } catch (e) {
    await log(storageDir, event, `error: ${(e as Error)?.message ?? String(e)}`);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

if (typeof require !== 'undefined' && require.main === module) {
  (async () => {
    try {
      await runHook(process.argv.slice(2), await readStdin(), process.env);
    } catch {
      // never break Claude
    }
    process.exit(0);
  })();
}
