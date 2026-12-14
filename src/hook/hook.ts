// Hook input contract verified against https://code.claude.com/docs/en/hooks
// (docs.claude.com redirects there): stdin JSON carries tool_name, tool_input, cwd;
// env CLAUDE_PROJECT_DIR is exported to command hooks; settings shape is
// hooks.<Event>[].matcher + .hooks[].{type:"command",command}. matcher is ignored
// for UserPromptSubmit/Stop. tool_input.notebook_path (NotebookEdit) could not be
// confirmed from the fetched part of the page; handled defensively.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { liveRoot, normalizeProjectDir, readRootMarker, storageDirFor } from '../shared/paths';
import { captureBaseline, routeFor } from './capture';
import { fillBaselinesFromSnapshot, maybeGc, snapshotAll, withSnapshotLock } from './shadow';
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

/** Record `linkedDir` in the session folder's state. Caller holds the session folder's snapshot lock. */
async function addLinked(sessionDir: string, linkedDir: string): Promise<void> {
  const state = await readState(sessionDir);
  const linked = state.linked ?? [];
  if (linked.includes(linkedDir)) return;
  await writeState(sessionDir, state.running, state.snapshot, [...linked, linkedDir], state.lockedBy, state.nestedSnapshots, state.nestedRepos);
}

/** Snapshot every other open folder (from root.json) so Stop can fill their baselines too. Caller holds the lock. */
async function snapshotSiblings(
  projectDir: string,
  sessionDir: string,
  env: NodeJS.ProcessEnv,
  shadowLog: (m: string) => void,
): Promise<void> {
  const self = normalizeProjectDir(projectDir);
  for (const sib of (liveRoot(sessionDir)?.siblings ?? [])) {
    if (normalizeProjectDir(sib) === self) continue;
    const sdir = storageDirFor(sib, env);
    try {
      if (!liveRoot(sdir) || !(await trackBash(sdir))) continue;
      const st = await readState(sdir);
      if (st.running && st.lockedBy !== sessionDir) continue; // busy with its own (or another) session
      await addLinked(sessionDir, sdir); // before locking it, so Stop always finds it
      const snap = await snapshotAll(sib, sdir, { log: shadowLog });
      if (snap) await writeState(sdir, true, snap.tree, st.linked, sessionDir, snap.nested, snap.repos);
    } catch (e) {
      shadowLog(`sibling snapshot error (${sib}): ${(e as Error)?.message ?? String(e)}`);
    }
  }
}

/**
 * Stop-time work for one folder: fill baselines from its snapshot, then always unlock it.
 * `ownedBy`: only act when the folder was locked by that session. `keepLinked`: stays recorded in the unlocked state.
 */
async function finishFolder(
  dir: string,
  projectDir: string | undefined,
  fill: boolean,
  shadowLog: (m: string) => void,
  ownedBy?: string,
  keepLinked?: string[],
): Promise<boolean> {
  let had = false;
  try {
    const st = await readState(dir);
    if (ownedBy !== undefined && st.lockedBy !== ownedBy) return false; // someone else's lock or session
    const sha = st.snapshot;
    had = !!(sha || st.nestedSnapshots);
    if (fill && projectDir && had) {
      await fillBaselinesFromSnapshot(projectDir, dir, sha, { log: shadowLog }, st.nestedSnapshots, st.nestedRepos);
    }
  } catch (e) {
    shadowLog(`stop fill error (${dir}): ${(e as Error)?.message ?? String(e)}`);
  } finally {
    try {
      if (ownedBy === undefined || (await readState(dir)).lockedBy === ownedBy) await writeState(dir, false, undefined, keepLinked); // must always unlock, before any optional work
    } catch (e) {
      shadowLog(`unlock failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
    }
  }
  return had;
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

    if (event === 'UserPromptSubmit') {
      shadowLog(`projectDir=${projectDir}`);
      for (const dir of (await readState(storageDir)).linked ?? []) {
        try {
          if ((await readState(dir)).lockedBy === storageDir) await writeState(dir, false); // left over from a turn whose Stop never ran
        } catch (e) {
          shadowLog(`unlock failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
        }
      }
      await writeState(storageDir, true); // also clears any old snapshot and links
      await flush();
      return;
    }
    if (event === 'Stop') {
      const linked = (await readState(storageDir)).linked ?? [];
      // The session's linked list stays recorded until every linked folder is done, so a hook killed mid-way
      // leaves it for the next UserPromptSubmit to clean up.
      const had = await finishFolder(storageDir, projectDir, true, shadowLog, undefined, linked);
      for (const dir of linked) await finishFolder(dir, readRootMarker(dir).projectDir, true, shadowLog, storageDir);
      if (linked.length > 0) {
        try {
          await writeState(storageDir, false);
        } catch (e) {
          shadowLog(`clearing links failed: ${(e as Error)?.message ?? String(e)}`);
        }
      }
      if (had) await maybeGc(projectDir, storageDir, { log: shadowLog }).catch(() => {});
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
          if (!state.running || state.snapshot || state.nestedSnapshots) return true;
          const snap = await snapshotAll(projectDir, sd, { log: shadowLog });
          if (!snap) return true;
          const now = await readState(sd); // never overwrite a snapshot taken meanwhile
          if (now.running && !now.snapshot && !now.nestedSnapshots) {
            await writeState(sd, true, snap.tree, now.linked, undefined, snap.nested, snap.repos);
            await snapshotSiblings(projectDir, sd, env, shadowLog);
          }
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
    const route = routeFor(projectDir, file, env);
    if (route && normalizeProjectDir(route.root) !== normalizeProjectDir(projectDir)) {
      // Edit lands in another open folder: lock that folder's review for the turn and remember to unlock it at Stop.
      const sd: string = storageDir;
      const ownerDir = storageDirFor(route.root, env);
      const locked = await withSnapshotLock(sd, async () => {
        const o = await readState(ownerDir);
        if (o.running && o.lockedBy !== sd) return false; // its own live session (or another's): leave its state alone
        await addLinked(sd, ownerDir);
        await writeState(ownerDir, true, o.snapshot, o.linked, sd, o.nestedSnapshots, o.nestedRepos);
        return true;
      });
      if (locked === undefined) shadowLog('snapshot lock busy; routed edit not linked');
    }
    await captureBaseline(projectDir, file, env);
    await flush();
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
