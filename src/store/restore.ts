// Goes back to the files as they were before a prompt, or before an earlier restore.
//
// Every write and removal here follows the same order: work out again what is safe, save the current files as a history
// entry of its own, and only then change them. The entry is what undoes the restore.
import crypto from 'node:crypto';
import { promises as fsp, type Stats } from 'node:fs';
import path from 'node:path';
import { StaleHunkError } from '../core/apply';
import { decodeBaseline, decodeTextBuffer, sameIgnoringEol } from '../core/text';
import { encodeContent } from '../hook/capture';
import { withSnapshotLock } from '../hook/shadow';
import { readState } from '../hook/state';
import { contentTime, copyPath, historyDir, removedPendingPath, restoreIdOf, turnDir, turnPath } from '../shared/history';
import { deleteBaselineFile } from '../shared/keep';
import { baselinePath, fileId, toRelPath } from '../shared/paths';
import { recordHash, sha256 } from '../shared/record';
import { retryTransient } from '../shared/retry';
import type { BaselineRecord, TurnRecord } from '../shared/types';
import { listTurns, readCopyFile, type StoredTurn } from './history';
import type { CurrentFileIO } from './io';

export interface RestoreFile {
  relPath: string;
  action: 'write' | 'remove';
  /** Changed since Claude's last turn on it, by the user or by Undo, or that is not known. */
  edited: boolean;
  /**
   * sha256 of the file when the plan was made, and of the content the restore would give it; null: no file. The restore
   * leaves a file alone when either one is no longer true.
   */
  from?: string | null;
  to?: string | null;
}

export interface RestorePlan {
  turnId: string;
  files: RestoreFile[];
  /** Files that already are as they were before the prompt. */
  same: number;
  /** Files that are left alone. `relPath` is absent when only a damaged copy names the file. */
  blocked: { relPath?: string; reason: 'other-chat' | 'unreadable' | 'unsaved' | 'no-access' }[];
  /** Earlier restores that are taken back too; only set when a restore is undone. */
  restores?: number;
  /** Some changes since then may not have been saved. */
  incomplete: boolean;
  /** Prompts that are undone, and how many of them belong to another session than the chosen one. */
  turns: number;
  otherChats: number;
}

export interface RestoreResult {
  /** The history entry that undoes this restore; absent when nothing was changed. */
  restoreTurnId?: string;
  restored: string[];
  skipped: { relPath: string; reason: 'edited' | 'changed-meanwhile' | 'running' | 'failed' | 'unsaved'; message?: string }[];
}

/** A copy file written this much before the chosen prompt cannot show a later state: more than any file system clock is off. */
const MTIME_SLACK_MS = 5000;
/** While a restore holds the folder's lock it renews it this often: a lock older than two minutes counts as left behind. */
const LOCK_RENEW_MS = 10_000;
const isWin = process.platform === 'win32';
/** Names that Windows opens as a device, or changes before it opens them: `a.` and `a ` are `a`, `a:b` is a stream of `a`. */
const WIN_UNSAFE = /:|[. ]$|^(con|prn|aux|nul|com[\d\u00b9\u00b2\u00b3]|lpt[\d\u00b9\u00b2\u00b3])(\.|$)/i;

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const byPath = (a: { relPath?: string }, b: { relPath?: string }): number => ((a.relPath ?? '') < (b.relPath ?? '') ? -1 : (a.relPath ?? '') > (b.relPath ?? '') ? 1 : 0);
const hashOf = (buf: Buffer | undefined): string | null => (buf === undefined ? null : sha256(buf));

// ---- the project's files ----

interface Place {
  abs: string;
  kind: 'file' | 'folder' | 'missing' | 'other';
  /** Permission bits of a file; not on Windows. */
  mode?: number;
}

async function lstatIfThere(p: string): Promise<Stats | undefined> {
  try {
    return await fsp.lstat(p);
  } catch (e) {
    if (errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR') return undefined;
    throw e;
  }
}

/**
 * Where a file of a copy is on disk. Undefined when writing or removing it could touch something outside the project: a
 * path that leads out, a link (or junction) to a folder elsewhere, or a file that is itself a link.
 */
async function place(projectDir: string, relPath: string): Promise<Place | undefined> {
  const abs = path.join(projectDir, relPath);
  const parts = relPath.split('/');
  if (relPath.includes('\0') || toRelPath(projectDir, abs) !== relPath || parts.some((p) => p === '' || p === '.' || p === '..' || (isWin && WIN_UNSAFE.test(p)))) return undefined;
  const root = await fsp.realpath(projectDir);
  let dir = projectDir;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    const st = await lstatIfThere(dir);
    if (!st) return { abs, kind: 'missing' };
    if (st.isSymbolicLink()) {
      const real = await fsp.realpath(dir).catch(() => undefined);
      if (real === undefined || (path.relative(root, real) !== '' && toRelPath(root, real) === undefined)) return undefined;
    } else if (!st.isDirectory()) return { abs, kind: 'missing' }; // a file stands where a folder was
  }
  const st = await lstatIfThere(abs);
  if (!st) return { abs, kind: 'missing' };
  if (st.isSymbolicLink()) return undefined;
  if (st.isDirectory()) return { abs, kind: 'folder' };
  if (!st.isFile()) return { abs, kind: 'other' };
  return { abs, kind: 'file', ...(isWin ? {} : { mode: st.mode & 0o777 }) };
}

/**
 * The content of a file as the editor has it; undefined when there is none. `forWrite` reads are remembered in `read`,
 * to be released. A missing file is read too: the editor may still hold its unsaved text.
 */
async function contentOf(io: CurrentFileIO, at: Place, read?: Set<string>): Promise<Buffer | undefined> {
  if (at.kind === 'folder') return undefined;
  read?.add(at.abs);
  return io.read(at.abs, read ? { forWrite: true } : undefined);
}

/**
 * Remove a folder that holds nothing but folders, and return what was removed. Throws, with everything in place, when
 * there is a file in it.
 */
export async function removeEmptyFolders(dir: string): Promise<string[]> {
  const folders: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      if (!e.isDirectory()) throw new Error('A folder with files in it is in the way. Move it, then try again.');
      await walk(path.join(d, e.name));
    }
    folders.push(d); // children first
  };
  await walk(dir);
  const removed: string[] = [];
  try {
    for (const d of folders) {
      await fsp.rmdir(d); // refuses a folder that got a file meanwhile
      removed.push(d);
    }
  } catch (e) {
    await putBackFolders(removed);
    throw e;
  }
  return removed;
}

/** `folders`: children first. */
export async function putBackFolders(folders: string[]): Promise<void> {
  for (const d of [...folders].reverse()) await fsp.mkdir(d, { recursive: true }).catch(() => undefined);
}

// ---- the history ----

/** One readable copy, without its content: there can be hundreds of megabytes. */
interface Copy {
  turn: StoredTurn;
  relPath: string;
  at: number;
  hash: string | null;
  mode?: number;
}

interface Target {
  relPath: string;
  copy: Copy;
}

interface Computed {
  plan: RestorePlan;
  chosen: TurnRecord;
  since: number;
  /** By file id: the copy each file of `plan.files` goes back to. */
  targets: Map<string, Target>;
  /** Ids of the files that already are as they were. */
  same: Map<string, Target>;
}

const sessionPart = (turnId: string): string => turnId.slice(turnId.indexOf('-') + 1);

/**
 * When each prompt was over at the latest. A chat works on one prompt at a time, so one whose end was never reported (Esc
 * with an older Claude Code, a crash) was over when that chat sent the next. Infinity: not known.
 */
function endsOf(turns: StoredTurn[]): Map<string, number> {
  const ends = new Map<string, number>();
  const next = new Map<string, number>(); // chat -> start of its next prompt
  for (const { record: r } of [...turns].reverse()) {
    const chat = sessionPart(r.turnId);
    ends.set(r.turnId, r.endedAt ?? next.get(chat) ?? Infinity);
    next.set(chat, r.startedAt);
  }
  return ends;
}

/** The turn.json entries by file id. */
function fileEntries(record: TurnRecord): Map<string, { relPath: string; before?: string | null; after?: string | null }> {
  return new Map(Object.entries(record.files ?? {}).map(([relPath, f]) => [fileId(relPath), { relPath, ...(f ?? {}) }]));
}

async function compute(o: { projectDir: string; storageDir: string; turnId: string; io: CurrentFileIO }): Promise<Computed> {
  const turns = await listTurns(o.storageDir);
  const chosen = turns.find((t) => t.record.turnId === o.turnId)?.record;
  if (!chosen) throw new Error('This entry is no longer in the history.');
  const since = chosen.startedAt;
  const ends = endsOf(turns);

  const copies = new Map<string, Copy[]>(); // at or after `since`
  const damaged = new Set<string>();
  /** Per other prompt that ran while the chosen one started: the files it had copied before that moment. */
  const early = new Map<StoredTurn, Set<string>>();
  const names = new Map<string, string>(); // file id -> relPath, from any source
  const overlapping: StoredTurn[] = []; // other prompts that ran while the chosen one started
  const undone = new Set<StoredTurn>();
  let incomplete = false;
  for (const turn of turns) {
    const r = turn.record;
    // Over before that moment. A background agent can still have added copies to it afterwards, so those count.
    const over = r.startedAt < since && (r.endedAt === undefined ? ends.get(r.turnId)! <= since : r.endedAt < since);
    const later = r.startedAt >= since;
    const overlaps = !over && !later && r.kind === 'turn' && r.turnId !== o.turnId;
    if (overlaps) {
      overlapping.push(turn);
      early.set(turn, new Set());
    }
    if (later) undone.add(turn);
    if (r.incomplete && (later || overlaps)) incomplete = true;
    const entries = fileEntries(r);
    for (const [id, e] of entries) if (!names.has(id)) names.set(id, e.relPath);
    for (const id of turn.copies) {
      const file = path.join(turnDir(o.storageDir, r.turnId), 'files', `${id}.json`);
      // Old copies are many and can be large. One that was written before `since` cannot show a later state.
      if (over && (await fsp.stat(file).then((s) => s.mtimeMs < since - MTIME_SLACK_MS, () => false))) continue;
      const rec = await readCopyFile(file);
      if (rec === 'missing' || rec === 'unreadable') {
        damaged.add(id); // it may show the state that is asked for: no other copy stands in for it
        continue;
      }
      names.set(id, rec.relPath);
      // A copy is never older than its turn: a clock that was set back during a turn says otherwise.
      const at = Math.max(contentTime(rec), r.startedAt);
      if (at < since) {
        early.get(turn)?.add(id);
        continue;
      }
      const list = copies.get(id) ?? [];
      list.push({ turn, relPath: rec.relPath, at, hash: recordHash(rec), mode: rec.mode });
      copies.set(id, list);
      if (!later) undone.add(turn);
    }
    // A copy that turn.json names and that is gone counts like a damaged one.
    if (later || overlaps) for (const [id, e] of entries) if (e.before !== e.after && !turn.copies.includes(id)) damaged.add(id);
  }
  for (const list of copies.values()) list.sort((a, b) => a.at - b.at || (a.turn.record.turnId < b.turn.record.turnId ? -1 : 1));

  const otherChat = new Set<string>();
  for (const turn of overlapping) {
    const entries = fileEntries(turn.record);
    const end = ends.get(turn.record.turnId)!;
    const anotherChat = sessionPart(turn.record.turnId) !== sessionPart(chosen.turnId);
    for (const id of new Set([...turn.copies, ...entries.keys()])) {
      const e = entries.get(id);
      if (e && e.after !== undefined && e.before === e.after) continue; // it did not change the file
      // A restore saved the file itself, right before it changed it: nothing about another prompt makes that copy uncertain.
      if (chosen.kind === 'restore' && copies.get(id)?.some((c) => c.turn.record === chosen)) continue;
      // It may have changed the file again after that moment, so a later copy does not say how the file was then.
      if ((anotherChat && early.get(turn)!.has(id)) || !copies.get(id)?.some((c) => c.at <= end)) otherChat.add(id);
    }
  }

  const plan: RestorePlan = { turnId: o.turnId, files: [], same: 0, blocked: [], incomplete, turns: 0, otherChats: 0 };
  const targets = new Map<string, Target>();
  const same = new Map<string, Target>();
  for (const id of new Set([...copies.keys(), ...damaged, ...otherChat])) {
    const relPath = copies.get(id)?.[0].relPath ?? names.get(id);
    if (damaged.has(id) || otherChat.has(id)) {
      plan.blocked.push({ ...(relPath === undefined ? {} : { relPath }), reason: damaged.has(id) ? 'unreadable' : 'other-chat' });
      continue;
    }
    const list = copies.get(id)!;
    const target = list[0];
    let where: Place | undefined;
    let current: string | null;
    try {
      where = await place(o.projectDir, target.relPath);
      if (!where || where.kind === 'other') {
        plan.blocked.push({ relPath: target.relPath, reason: 'unreadable' });
        continue;
      }
      // Before the comparison: the unsaved text can equal the old state while the file on disk does not.
      if (o.io.hasUnsavedChanges?.(where.abs)) {
        plan.blocked.push({ relPath: target.relPath, reason: 'unsaved' });
        continue;
      }
      current = hashOf(await contentOf(o.io, where));
    } catch {
      plan.blocked.push({ relPath: target.relPath, reason: 'no-access' }); // the other files can still be restored
      continue;
    }
    if (current === target.hash) {
      plan.same++;
      same.set(id, { relPath: target.relPath, copy: target });
      continue;
    }
    // Claude's own changes form a chain: each turn leaves the file as the next copy has it, and the last one as it is now.
    const edited = list.some((c, i) => {
      const after = fileEntries(c.turn.record).get(id)?.after;
      return after === undefined || after !== (i + 1 < list.length ? list[i + 1].hash : current);
    });
    targets.set(id, { relPath: target.relPath, copy: target });
    plan.files.push({ relPath: target.relPath, action: target.hash === null ? 'remove' : 'write', edited, from: current, to: target.hash });
  }
  // Where case is ignored, a file renamed only in case can be two entries: removing the new name would take away the
  // file that already is as asked under the old one.
  if (process.platform !== 'linux') {
    const kept = new Set([...same.values()].filter((t) => t.copy.hash !== null).map((t) => t.relPath.toLowerCase()));
    plan.files = plan.files.filter((f) => f.action !== 'remove' || !kept.has(f.relPath.toLowerCase()));
  }
  plan.files.sort(byPath);
  plan.blocked.sort(byPath);
  const prompts = [...undone].filter((t) => t.record.kind === 'turn');
  plan.turns = prompts.length;
  if (chosen.kind === 'restore') {
    const restores = [...undone].filter((t) => t.record.kind === 'restore' && t.record.turnId !== chosen.turnId).length;
    if (restores > 0) plan.restores = restores;
  }
  if (chosen.kind === 'turn') plan.otherChats = prompts.filter((t) => sessionPart(t.record.turnId) !== sessionPart(chosen.turnId)).length;
  return { plan, chosen, since, targets, same };
}

export async function planRestore(o: { projectDir: string; storageDir: string; turnId: string; io: CurrentFileIO }): Promise<RestorePlan> {
  return (await compute(o)).plan;
}

// ---- the restore ----

/** A history file must survive a crash right after the file it saves is changed. */
async function writeDurable(file: string, text: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const handle = await fsp.open(tmp, 'wx');
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await retryTransient(() => fsp.rename(tmp, file));
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

const readIfThere = async (file: string): Promise<string | undefined> => {
  try {
    return await retryTransient(() => fsp.readFile(file, 'utf8'));
  } catch (e) {
    if (errCode(e) === 'ENOENT') return undefined;
    throw e;
  }
};

/** A new, empty history entry, of the time `at` when that is free. Two restores never share one. */
async function newEntry(storageDir: string, at: number): Promise<{ id: string; startedAt: number; dir: string }> {
  await fsp.mkdir(historyDir(storageDir), { recursive: true });
  for (let startedAt = at; ; startedAt++) {
    const id = restoreIdOf(startedAt);
    const dir = turnDir(storageDir, id);
    try {
      await fsp.mkdir(dir);
      return { id, startedAt, dir };
    } catch (e) {
      if (errCode(e) !== 'EEXIST') throw e;
    }
  }
}

/** Whether the review treats the two copies as equal: it does not show a change of line endings alone. */
function sameForReview(a: BaselineRecord, b: BaselineRecord): boolean {
  if (recordHash(a) === recordHash(b)) return true;
  if (!a.existed || !b.existed) return false;
  const [x, y] = [a, b].map((r) => decodeTextBuffer(Buffer.from(decodeBaseline(r) as string)));
  return !!x && !!y && x.encoding === y.encoding && sameIgnoringEol(x.text, y.text);
}

/** The pending copy of a file, as text, when the restore has to take it out of the review. */
async function pendingToRemove(storageDir: string, t: Target, since: number): Promise<string | undefined> {
  const text = await readIfThere(baselinePath(storageDir, t.relPath));
  if (text === undefined) return undefined;
  const rec = await readCopyFile(baselinePath(storageDir, t.relPath));
  if (typeof rec === 'string') return undefined; // damaged or being written: it stays
  // An older copy stays, so the review still shows that older change. One equal to the restored file would be dropped by
  // the next refresh, so it is saved too.
  if (contentTime(rec) >= since) return text;
  const target = await readCopyFile(copyPath(storageDir, t.copy.turn.record.turnId, t.relPath));
  return typeof target !== 'string' && sameForReview(rec, target) ? text : undefined;
}

/** Put back the pending copy that the restore `turnId` took out, unless the file has one again. */
async function putBackPending(storageDir: string, turnId: string, relPath: string): Promise<void> {
  const text = await readIfThere(removedPendingPath(storageDir, turnId, relPath));
  if (text === undefined) return;
  const target = baselinePath(storageDir, relPath);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, text);
    // Neither replaces a copy that is there: a hook may have made one meanwhile.
    await fsp.link(tmp, target).catch(async (e) => {
      if (errCode(e) !== 'EEXIST') await fsp.copyFile(tmp, target, fsp.constants.COPYFILE_EXCL);
    });
  } catch (e) {
    if (errCode(e) !== 'EEXIST') throw e;
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

interface Item {
  file: RestoreFile;
  id: string;
  target: Target;
  /** sha256 of what was saved. */
  saved: string | null;
  /** The pending copy saved with it. */
  pending?: string;
}

interface Options {
  projectDir: string;
  storageDir: string;
  skipEdited: boolean;
  io: CurrentFileIO;
  log?: (message: string) => void;
  /** Epoch ms of the restore; now when absent. The same for every folder of one restore, so that their entries have one id. */
  at?: number;
}

async function restoreLocked(announced: RestorePlan, o: Options, read: Set<string>): Promise<RestoreResult> {
  const result: RestoreResult = { restored: [], skipped: [] };
  const skip = (relPath: string, reason: RestoreResult['skipped'][number]['reason'], message?: string) =>
    result.skipped.push({ relPath, reason, ...(message ? { message } : {}) });
  const running = async () => (await readState(o.storageDir)).running;
  const log = o.log ?? (() => undefined);
  if (await running()) {
    for (const f of announced.files) skip(f.relPath, 'running');
    return result;
  }

  // The plan the user saw can be old: take only what it announced and what is still true.
  const now = await compute({ projectDir: o.projectDir, storageDir: o.storageDir, turnId: announced.turnId, io: o.io });
  const fresh = new Map(now.plan.files.map((f) => [fileId(f.relPath), f]));
  const items: Omit<Item, 'saved'>[] = [];
  /** Files that already are as asked: an undone restore still owes them their pending copy. */
  const asAsked: string[] = [];
  for (const a of announced.files) {
    const id = fileId(a.relPath);
    const f = fresh.get(id);
    const done = now.same.get(id);
    if (now.plan.blocked.some((b) => b.reason === 'unsaved' && fileId(b.relPath!) === id)) skip(a.relPath, 'unsaved');
    else if (a.edited && o.skipEdited) skip(a.relPath, 'edited');
    else if (done && done.copy.hash === a.to) asAsked.push(done.relPath);
    else if (!f || f.action !== a.action || f.from !== a.from || f.to !== a.to) skip(a.relPath, 'changed-meanwhile');
    else if (f.edited && !a.edited) skip(a.relPath, o.skipEdited ? 'edited' : 'changed-meanwhile');
    else items.push({ file: f, id, target: now.targets.get(id)! });
  }
  const putBackAsAsked = async () => {
    if (now.chosen.kind !== 'restore') return;
    for (const relPath of new Set([...asAsked, ...[...now.same.values()].map((t) => t.relPath)])) {
      await putBackPending(o.storageDir, announced.turnId, relPath).catch((e) => log(`restore: ${relPath} is not back in the review: ${errText(e)}`));
    }
  };
  if (items.length === 0) {
    await putBackAsAsked();
    return result;
  }

  // 1. Save every current file that will change. Nothing is changed unless all of that worked.
  const entry = await newEntry(o.storageDir, o.at ?? Date.now());
  const saved: Item[] = [];
  const record: TurnRecord = { version: 1, turnId: entry.id, kind: 'restore', startedAt: entry.startedAt, prompt: now.chosen.prompt, files: {} };
  const writeRecord = () => writeDurable(turnPath(o.storageDir, entry.id), JSON.stringify(record));
  // Renamed first: a half-deleted entry that is still listed would block its files in every later restore.
  const discard = async () => {
    const trash = path.join(historyDir(o.storageDir), `.del-${entry.id}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      await retryTransient(() => fsp.rename(entry.dir, trash));
      await fsp.rm(trash, { recursive: true, force: true });
    } catch (e) {
      log(`restore: ${entry.dir} stays: ${errText(e)}`);
    }
  };
  try {
    for (const item of items) {
      const relPath = item.target.relPath;
      const where = await place(o.projectDir, relPath);
      if (where && o.io.hasUnsavedChanges?.(where.abs)) {
        skip(relPath, 'unsaved');
        continue;
      }
      const buf = where && where.kind !== 'other' ? await contentOf(o.io, where, read) : undefined;
      if (!where || where.kind === 'other' || hashOf(buf) !== item.file.from) {
        skip(relPath, 'changed-meanwhile');
        continue;
      }
      const copy: BaselineRecord = {
        version: 1,
        relPath,
        ...encodeContent(buf),
        capturedAt: new Date(entry.startedAt).toISOString(),
        contentAt: entry.startedAt,
        ...(buf !== undefined && where.mode !== undefined ? { mode: where.mode } : {}),
      };
      if (recordHash(copy) !== hashOf(buf)) throw new Error(`${relPath} cannot be saved exactly.`);
      await writeDurable(copyPath(o.storageDir, entry.id, relPath), JSON.stringify(copy));
      const pending = await pendingToRemove(o.storageDir, item.target, now.since);
      if (pending !== undefined) await writeDurable(removedPendingPath(o.storageDir, entry.id, relPath), pending);
      saved.push({ ...item, saved: hashOf(buf), pending });
      // `after` says what is meant to happen, so that the entry is usable when this process dies halfway.
      record.files![relPath] = { before: hashOf(buf), after: item.file.to! };
    }
    if (saved.length > 0) await writeRecord(); // last: a restore without it changed nothing
  } catch (e) {
    await discard();
    throw new Error(`Your current files could not be saved, so nothing was changed. ${errText(e)}`);
  }
  if (saved.length === 0) {
    await discard();
    return result;
  }
  await putBackAsAsked();

  // 2. Removals first, so that a file can take the place of a folder and the other way round.
  saved.sort((a, b) => Number(a.file.action === 'write') - Number(b.file.action === 'write'));
  const touched = new Set<string>();
  const removed = new Set<string>();
  let stopped = false;
  for (const item of saved) {
    const { relPath, copy } = item.target;
    let tried = false;
    let folders: string[] = [];
    let written: Buffer | undefined;
    try {
      stopped ||= await running();
      if (stopped) {
        skip(relPath, 'running');
        continue;
      }
      const where = await place(o.projectDir, relPath);
      const unsaved = () => !!where && !!o.io.hasUnsavedChanges?.(where.abs);
      if (unsaved()) {
        skip(relPath, 'unsaved');
        continue;
      }
      const current = where && where.kind !== 'other' ? hashOf(await contentOf(o.io, where)) : undefined;
      // On a file system that ignores case, removing `foo` also takes away what was saved as `Foo`.
      if (!where || (current !== item.saved && !(current === null && removed.has(relPath.toLowerCase())))) {
        skip(relPath, 'changed-meanwhile');
        continue;
      }
      if (item.file.action === 'remove') {
        if (unsaved()) {
          skip(relPath, 'unsaved'); // typed while the file was read
          continue;
        }
        tried = true;
        await o.io.remove(where.abs);
        removed.add(relPath.toLowerCase());
      } else {
        const rec = await readCopyFile(copyPath(o.storageDir, copy.turn.record.turnId, relPath));
        if (typeof rec === 'string' || recordHash(rec) !== item.file.to) {
          skip(relPath, 'changed-meanwhile');
          continue;
        }
        if (unsaved()) {
          skip(relPath, 'unsaved');
          continue;
        }
        const data = decodeBaseline(rec);
        written = Buffer.from(data as string);
        if (where.kind === 'folder') folders = await removeEmptyFolders(where.abs);
        tried = true;
        await o.io.write(where.abs, data, copy.mode === undefined ? undefined : { mode: copy.mode });
      }
      touched.add(item.id);
      result.restored.push(relPath);
    } catch (e) {
      const stale = e instanceof StaleHunkError;
      const abs = path.join(o.projectDir, relPath);
      // Folders that made way for the file come back. A start of the file that the failed write left is in their place.
      if (folders.length > 0) {
        const left = await fsp.readFile(abs).catch(() => undefined);
        if (left && written && written.subarray(0, left.length).equals(left)) await fsp.rm(abs, { force: true }).catch(() => undefined);
        await putBackFolders(folders);
      }
      // A failed write can leave half a file behind. Then the saved one is what brings it back.
      let changed = false;
      if (tried) {
        const after = await fsp.readFile(abs).then(sha256, (err) => (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(errCode(err) ?? '') ? null : undefined));
        changed = after !== item.saved;
        if (changed) {
          touched.add(item.id);
          // After a stale write, other content than the one meant may be the user's: an undo names it as an edit.
          record.files![relPath] = { before: item.saved, after: stale && after !== item.file.to ? undefined : after };
        }
      }
      if (stale && changed) skip(relPath, 'failed', 'it may be only partly restored');
      else if (stale) skip(relPath, 'changed-meanwhile');
      else skip(relPath, 'failed', errText(e));
      continue;
    }
    // 4. The review no longer shows what was just undone.
    try {
      const file = baselinePath(o.storageDir, relPath);
      if (item.pending !== undefined && (await readIfThere(file)) === item.pending) await deleteBaselineFile(file);
      if (now.chosen.kind === 'restore') await putBackPending(o.storageDir, announced.turnId, relPath);
    } catch (e) {
      log(`restore: the review of ${relPath} could not be updated: ${errText(e)}`);
    }
  }

  // 5. The entry keeps only the files that changed: undoing must not touch the others.
  if (touched.size === 0) {
    await discard();
    return result;
  }
  result.restoreTurnId = entry.id;
  try {
    let bytes = 0;
    const unused: string[] = [];
    for (const item of saved) {
      const files = [copyPath(o.storageDir, entry.id, item.target.relPath), removedPendingPath(o.storageDir, entry.id, item.target.relPath)];
      if (!touched.has(item.id)) {
        delete record.files![item.target.relPath];
        unused.push(...files);
      } else for (const f of files) bytes += await fsp.stat(f).then((s) => s.size, () => 0);
    }
    Object.assign(record, { endedAt: Date.now(), how: 'finished', bytes });
    // In this order: a copy that turn.json names and that is gone would count as damaged.
    await writeRecord();
    for (const f of unused) await fsp.rm(f, { force: true });
  } catch (e) {
    log(`restore: ${entry.id} is not complete: ${errText(e)}`); // the first turn.json is still there
  }
  return result;
}

export async function applyRestore(plan: RestorePlan, o: Options): Promise<RestoreResult> {
  const read = new Set<string>();
  const lock = path.join(o.storageDir, 'snapshot.lock');
  const result = await withSnapshotLock(o.storageDir, async () => {
    const renew = setInterval(() => void fsp.utimes(lock, new Date(), new Date()).catch(() => undefined), LOCK_RENEW_MS);
    try {
      return await restoreLocked(plan, o, read);
    } finally {
      clearInterval(renew);
      for (const abs of read) o.io.release?.(abs);
    }
  });
  if (!result) throw new Error('Claude Reviewer is busy with this folder. Nothing was changed. Try again in a moment.');
  return result;
}
