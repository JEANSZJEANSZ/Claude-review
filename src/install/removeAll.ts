// Remove our hook entries from every known project. Pure Node: the uninstall entry runs without the vscode API.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeProjectDir, storageRoot } from '../shared/paths';
import {
  listProjects,
  normPath,
  readCreated,
  removeHooksFromFile,
  settingsFilePath,
  updateCreated,
} from './settingsFile';

export interface RemoveAllResult {
  cleaned: string[];
  skipped: { projectDir: string; reason: string }[];
  /** Projects not visited because the time budget ran out. They are left untouched. */
  timedOut: number;
}

const ID_RE = /^[0-9a-f]{16}$/;

function projectDirOf(file: string): string | undefined {
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'))?.projectDir;
    return typeof p === 'string' && p ? p : undefined;
  } catch {
    return undefined;
  }
}

/** Union of <root>/<id>/project.json, <root>/<id>/root.json and enabled-projects.json, de-duplicated. */
export function knownProjects(root: string = storageRoot()): string[] {
  const found: string[] = [];
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(root).filter((n) => ID_RE.test(n));
  } catch {
    // no storage yet
  }
  for (const id of ids) {
    for (const f of ['project.json', 'root.json']) {
      const p = projectDirOf(path.join(root, id, f));
      if (p) found.push(p);
    }
  }
  found.push(...listProjects(root));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of found) {
    const k = normalizeProjectDir(p);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out;
}

/**
 * `deadlineMs` is a time budget counted from the call. It is checked before each project; once it has passed the
 * remaining projects are not touched and counted in `timedOut`.
 */
export async function removeHooksEverywhere(
  opts: {
    root?: string;
    shouldRemove?: (command: string) => boolean;
    log?: (m: string) => void;
    deadlineMs?: number;
    /** The folders to visit. Default: every known project. */
    projects?: string[];
  } = {},
): Promise<RemoveAllResult> {
  const root = opts.root ?? storageRoot();
  const log = opts.log ?? (() => undefined);
  const until = opts.deadlineMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + opts.deadlineMs;
  const result: RemoveAllResult = { cleaned: [], skipped: [], timedOut: 0 };
  const projects = opts.projects ?? knownProjects(root);
  for (let i = 0; i < projects.length; i++) {
    const projectDir = projects[i];
    if (Date.now() >= until) {
      result.timedOut = projects.length - i;
      log(`time budget reached: ${result.timedOut} project(s) left untouched`);
      break;
    }
    try {
      if (!fs.existsSync(projectDir)) {
        result.skipped.push({ projectDir, reason: 'project folder missing' });
        continue;
      }
      const file = settingsFilePath(projectDir);
      const key = normPath(file);
      const created = readCreated(root)[key];
      const outcome = await removeHooksFromFile(file, { created, shouldRemove: opts.shouldRemove });
      if (outcome === 'removed' || outcome === 'deleted-file') {
        result.cleaned.push(projectDir);
        log(`${outcome}: ${file}`);
        if (outcome === 'deleted-file') {
          try {
            updateCreated(key, undefined, root);
          } catch {
            // a stale registry entry is the safe side: it only matters if the file is created again by hand
          }
        }
      }
    } catch (e) {
      result.skipped.push({ projectDir, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}

/** The hook script path inside a hook command: the first quoted string that ends in hook.js. */
function hookPathOf(command: string): string | undefined {
  for (const m of command.matchAll(/"([^"]*)"/g)) {
    if (/hook\.js$/i.test(m[1])) return m[1];
  }
  return undefined;
}

/**
 * True only for commands whose hook script lives in the same editor's extensions folder as `extensionDir`.
 * A command with no readable hook path is never matched.
 */
export function ownCommandFilter(extensionDir: string): (command: string) => boolean {
  const folder = canonPath(path.posix.dirname(slashes(extensionDir))).replace(/\/+$/, '') + '/';
  return (command) => {
    const raw = hookPathOf(command);
    if (raw === undefined) return false;
    // A `..` segment is never ours, even one that would normalize back inside: a false "not ours" is the safe side.
    if (slashes(raw).split('/').includes('..')) return false;
    const p = canonPath(raw);
    if (p.startsWith('../') || p.includes('/../')) return false;
    return p.startsWith(folder);
  };
}

function slashes(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Forward slashes, `.`/`..` resolved, and case folded on win32 (via normPath). */
function canonPath(p: string): string {
  return normPath(path.posix.normalize(slashes(p)));
}
