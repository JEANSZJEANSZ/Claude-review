// Pure-Node half of the installer: settings file I/O and the created-files registry. No `vscode` import,
// so the uninstall entry can use it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isTransientFsError, retryTransient } from '../shared/retry';
import { storageRoot } from '../shared/paths';
import { isEnabled, parseSettings, removeHooks } from './settings';

const isWin = process.platform === 'win32';

export function settingsFilePath(projectDir: string): string {
  return path.join(projectDir, '.claude', 'settings.local.json');
}

/**
 * The part of the settings path that is a link leading out of the project, else undefined. A downloaded project could
 * point it at the user's own settings. The project folder itself may be reached through a link.
 */
export function linkLeavingProject(projectDir: string): string | undefined {
  for (const name of ['.claude', '.claude/settings.local.json']) {
    const at = path.join(projectDir, name);
    try {
      if (!fs.lstatSync(at).isSymbolicLink()) continue;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return name;
    }
    try {
      const rel = path.relative(fs.realpathSync(projectDir), fs.realpathSync(at));
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return name;
    } catch {
      return name; // where it leads cannot be known
    }
  }
  return undefined;
}

export function normPath(p: string): string {
  const s = p.replace(/\\/g, '/');
  return isWin ? s.toLowerCase() : s;
}

export function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export function serialize(obj: object): string {
  return JSON.stringify(obj, null, 2) + '\n';
}

/** Create the folder and write the file, retrying the brief locks Windows file watchers and antivirus take. */
export function writeText(file: string, text: string): Promise<void> {
  return retryTransient(async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  });
}

export function writeSettings(file: string, obj: object): Promise<void> {
  return writeText(file, serialize(obj));
}

// ---- registry of files Enable created, and of enabled projects (both under the storage root) ----

export interface CreatedEntry {
  dir: boolean;
}
export type CreatedMap = Record<string, CreatedEntry>;

const CREATED_FILE = 'created-settings.json';
const PROJECTS_FILE = 'enabled-projects.json';

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Write via a uniquely named tmp file and rename; retries a brief Windows lock; never leaves the tmp behind. */
function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    for (let i = 1; ; i++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (e) {
        if (i >= 6 || !isTransientFsError(e)) throw e;
        sleepSync(25 * i);
      }
    }
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    throw e;
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export function readCreated(root: string = storageRoot()): CreatedMap {
  const v = readJson(path.join(root, CREATED_FILE));
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: CreatedMap = {};
  for (const [k, e] of Object.entries(v as Record<string, any>)) {
    if (e && typeof e === 'object' && !Array.isArray(e) && typeof e.dir === 'boolean') out[k] = { dir: e.dir };
  }
  return out;
}

/** False when the registry file exists but cannot be read as an object (readCreated then returns {} for it). */
export function createdRegistryReadable(root: string = storageRoot()): boolean {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, CREATED_FILE), 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
  try {
    const v: unknown = JSON.parse(text);
    return !!v && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
}

export function writeCreated(map: CreatedMap, root: string = storageRoot()): void {
  writeJsonAtomic(path.join(root, CREATED_FILE), map);
}

/**
 * Combine two records of created files. An entry exists only when a record says "Enable created this file",
 * so a key in both stays created but is only allowed to remove the `.claude` folder when both agree.
 * A key in one record keeps that record's value. Never mutates its inputs.
 */
export function mergeCreated(a: CreatedMap, b: CreatedMap): CreatedMap {
  const out: CreatedMap = {};
  for (const [k, e] of Object.entries(a)) out[k] = { dir: e.dir && (b[k]?.dir ?? true) };
  for (const [k, e] of Object.entries(b)) if (!(k in out)) out[k] = { dir: e.dir };
  return out;
}

/**
 * One-time import of an editor's globalState record into the file registry. Returns the new "done" flag:
 * true when already done or the import succeeded, false when it failed (retry next activation).
 * Once done it never runs again, so an entry another editor removed is not put back.
 */
export function importCreated(
  stored: CreatedMap,
  alreadyDone: boolean,
  root: string = storageRoot(),
  onError?: (e: unknown) => void,
): boolean {
  if (alreadyDone) return true;
  try {
    const have = readCreated(root);
    const merged = mergeCreated(stored, have);
    if (JSON.stringify(merged) !== JSON.stringify(have)) writeCreated(merged, root);
    return true;
  } catch (e) {
    onError?.(e);
    return false;
  }
}

/** Read-modify-write of one key (add, or remove with `undefined`), so another editor's entries are kept. */
export function updateCreated(key: string, entry: CreatedEntry | undefined, root: string = storageRoot()): void {
  const all = readCreated(root);
  if (entry) all[key] = entry;
  else delete all[key];
  writeCreated(all, root);
}

export function listProjects(root: string = storageRoot()): string[] {
  const v = readJson(path.join(root, PROJECTS_FILE));
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function registerProject(projectDir: string, root: string = storageRoot()): void {
  const file = path.join(root, PROJECTS_FILE);
  if (fs.existsSync(file) && !Array.isArray(readJson(file))) {
    try {
      fs.renameSync(file, `${file}.bad`); // keep what could not be read
    } catch {
      // best effort
    }
  }
  const list = listProjects(root);
  const key = normPath(projectDir);
  if (list.some((p) => normPath(p) === key)) return;
  writeJsonAtomic(file, [...list, projectDir]);
}

export type RemoveOutcome = 'removed' | 'deleted-file' | 'nofile' | 'off';

/** Remove our hook entries from one settings file. Throws SettingsParseError on a malformed file (left untouched). */
export async function removeHooksFromFile(
  file: string,
  opts: { created?: CreatedEntry; shouldRemove?: (command: string) => boolean } = {},
): Promise<RemoveOutcome> {
  const text = readText(file);
  if (text === undefined) return 'nofile';
  const parsed = parseSettings(text);
  const rest = removeHooks(parsed, opts.shouldRemove);
  // Nothing of ours removed (not enabled, or the predicate kept every entry of ours): leave the file alone.
  if (!isEnabled(parsed) || JSON.stringify(rest) === JSON.stringify(parsed)) return 'off';
  if (opts.created && Object.keys(rest).length === 0) {
    // Enable created this file and nothing else is in it now: remove it (and the .claude folder it created, if empty).
    await retryTransient(async () => fs.rmSync(file, { force: true }));
    if (opts.created.dir) {
      try {
        fs.rmdirSync(path.dirname(file));
      } catch {
        // not empty (something else lives there now): keep it
      }
    }
    return 'deleted-file';
  }
  await writeSettings(file, rest);
  return 'removed';
}
