// Remove our hook entries from every known project. Pure Node: the uninstall entry runs without the vscode API.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeProjectDir, realDir, storageRoot } from '../shared/paths';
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

/**
 * Union of <root>/<id>/project.json, <root>/<id>/root.json and enabled-projects.json, de-duplicated. A project
 * known by a link and by its real path counts once, in the spelling that Enable used: created-settings.json has that one.
 */
export function knownProjects(root: string = storageRoot()): string[] {
  const found: string[] = [...listProjects(root)];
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
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of found) {
    const k = normalizeProjectDir(realDir(p));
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
export function hookPathOf(command: string): string | undefined {
  for (const m of command.matchAll(/"([^"]*)"/g)) {
    if (/hook\.js$/i.test(m[1])) return m[1];
  }
  return undefined;
}

/**
 * True only for commands whose hook script lives in the same editor's extensions folder as `extensionDir`.
 * A command with no readable hook path is never matched. With `links`, an entry that names the same extensions folder
 * by another spelling (through a link) matches too: when the paths as written differ, the real paths of the two
 * extensions folders are compared. That lookup is synchronous and can hang on a disconnected drive, so only the
 * uninstall script asks for it, never the extension host.
 */
export function ownCommandFilter(extensionDir: string, opts: { links?: boolean } = {}): (command: string) => boolean {
  const own = path.posix.dirname(slashes(extensionDir));
  const folder = canonPath(own).replace(/\/+$/, '') + '/';
  const known = new Map<string, string | undefined>();
  const real = (dir: string): string | undefined => {
    if (!known.has(dir)) known.set(dir, realFolder(dir));
    return known.get(dir);
  };
  return (command) => {
    const raw = hookPathOf(command);
    if (raw === undefined) return false;
    // A `..` segment is never ours, even one that would normalize back inside: a false "not ours" is the safe side.
    if (slashes(raw).split('/').includes('..')) return false;
    const p = canonPath(raw);
    if (p.startsWith('../') || p.includes('/../')) return false;
    if (p.startsWith(folder)) return true;
    if (!opts.links) return false;
    // Only the extensions folder is resolved, never the version folder in it: two editors can link that one to the
    // same place (a development copy), and they stay two editors.
    const theirs = /^(.+)\/[^/]+\/dist\/hook\.js$/i.exec(slashes(raw))?.[1];
    if (theirs === undefined || !path.isAbsolute(theirs)) return false;
    const there = real(theirs);
    return there !== undefined && there === real(own);
  };
}

/** The folder with every link resolved, in the form normPath gives; undefined when it cannot be resolved. */
function realFolder(dir: string): string | undefined {
  try {
    return normPath(fs.realpathSync.native(dir));
  } catch {
    return undefined;
  }
}

function slashes(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Forward slashes, `.`/`..` resolved, and case folded on win32 (via normPath). */
function canonPath(p: string): string {
  return normPath(path.posix.normalize(slashes(p)));
}

/**
 * True when another version folder of this extension (same `publisher.name-` prefix, containing dist/hook.js) sits
 * next to `extensionDir`. Then an uninstall is probably an update or a downgrade, and the hooks must stay. When
 * unsure, answer false only if the folder cannot be read: a hook whose file is gone is silent, a removed one records nothing.
 */
export function otherVersionPresent(extensionDir: string): boolean {
  const ours = path.basename(extensionDir);
  const m = /^(.*?)-\d+\.\d+\.\d+/.exec(ours);
  if (!m) return false;
  const prefix = (m[1] + '-').toLowerCase();
  let names: string[];
  try {
    names = fs.readdirSync(path.dirname(extensionDir));
  } catch {
    return false;
  }
  const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  // VS Code lists folders it has replaced or uninstalled but not yet deleted in <extensions>/.obsolete (keys are names).
  let obsolete: string[] = [];
  try {
    const v: unknown = JSON.parse(fs.readFileSync(path.join(path.dirname(extensionDir), '.obsolete'), 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) obsolete = Object.keys(v);
  } catch {
    // missing or unreadable: none are obsolete
  }
  return names.some((n) => {
    if (same(n, ours) || obsolete.some((o) => same(o, n))) return false;
    const l = n.toLowerCase();
    if (!l.startsWith(prefix) || !/\d/.test(l.charAt(prefix.length))) return false;
    return fs.existsSync(path.join(path.dirname(extensionDir), n, 'dist', 'hook.js'));
  });
}
