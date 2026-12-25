import { promises as fsp, type Stats } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { StaleHunkError } from '../core/apply';
import { isTextBuffer } from '../core/text';
import { toRelPath } from '../shared/paths';
import { retryTransient } from '../shared/retry';
import { setMode, type CurrentFileIO } from '../store/io';
import {
  canRestampAfterReload,
  diskStamp,
  editPreservesBytes,
  isStaleWrite,
  readSettled,
  type DocSnapshot,
  type DocState,
  type ReadStamp,
} from './freshness';

const isWin = process.platform === 'win32';
const keyOf = (p: string) => (isWin ? path.resolve(p).toLowerCase() : path.resolve(p));

function openDoc(absPath: string): vscode.TextDocument | undefined {
  const key = keyOf(absPath);
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && keyOf(d.uri.fsPath) === key);
}

function snapshot(doc: vscode.TextDocument | undefined): DocSnapshot | undefined {
  return doc && { version: doc.version, isDirty: doc.isDirty, text: doc.getText() };
}

function docState(doc: vscode.TextDocument | undefined): DocState {
  return doc && { version: doc.version, isDirty: doc.isDirty };
}

const MAX_READ_ATTEMPTS = 3;

/** Undefined: nothing is there. */
async function lstatIfThere(p: string): Promise<Stats | undefined> {
  try {
    return await fsp.lstat(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw e;
  }
}

/**
 * Refuse to change a file that is outside its folder because of a link: a command may have put one where a file or folder
 * was, and Undo would then write the old content over a file elsewhere. `removing`: deleting a link leaves its target.
 */
async function refuseOutsideLink(absPath: string, removing: boolean): Promise<void> {
  const root = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(absPath))?.uri.fsPath;
  const rel = root === undefined ? undefined : toRelPath(root, absPath);
  if (root === undefined || rel === undefined) return;
  const parts = rel.split('/');
  if (removing) parts.pop();
  let at = root;
  for (let i = 0; i < parts.length; i++) {
    at = path.join(at, parts[i]);
    const st = await lstatIfThere(at);
    if (!st) return; // nothing further down, so no link either
    if (!st.isSymbolicLink()) continue;
    const real = await fsp.realpath(at).catch(() => undefined);
    const realRoot = await fsp.realpath(root);
    if (real === undefined || (path.relative(realRoot, real) !== '' && toRelPath(realRoot, real) === undefined)) {
      throw new Error(`${rel} is a link that leads outside this folder, so Claude Reviewer does not change it. Check where ${parts.slice(0, i + 1).join('/')} points.`);
    }
    at = real;
  }
}

function isNotFound(e: unknown): boolean {
  return e instanceof vscode.FileSystemError && e.code === 'FileNotFound';
}

/** No file to read: nothing is there, a folder is, or a file stands in place of a parent folder. */
function isNoFile(e: unknown): boolean {
  return e instanceof vscode.FileSystemError && ['FileNotFound', 'FileIsADirectory', 'FileNotADirectory'].includes(e.code);
}

async function readDisk(uri: vscode.Uri): Promise<Buffer | undefined> {
  try {
    return Buffer.from(await retryTransient(() => vscode.workspace.fs.readFile(uri)));
  } catch (e) {
    if (isNoFile(e)) return undefined;
    throw e;
  }
}

/**
 * CurrentFileIO backed by VS Code: sees unsaved editor buffers and writes through open
 * documents so the user can Ctrl+Z a Reject.
 *
 * Byte fidelity beats Ctrl+Z. The document model normalizes line endings (a mixed-EOL file is
 * shown with one EOL) and treats a BOM as encoding, so `getText()` can differ from the bytes on
 * disk. Therefore:
 * - `read` returns the document text only when it has unsaved edits (that text is what the
 *   user sees and would save); otherwise it reads the disk bytes.
 * - `write` goes through a full-range WorkspaceEdit + save only when that reproduces the exact
 *   bytes: text whose single EOL matches `doc.eol` (or has no EOL) and no BOM. After saving it
 *   re-reads the disk, because save participants (format on save, trim whitespace, final
 *   newline) may alter the bytes. Otherwise (mixed EOLs, other EOL, BOM, binary, or a save that
 *   changed bytes) it writes the bytes with workspace.fs and VS Code reloads the document.
 * - `write` / `remove` refuse with StaleHunkError when the open document changed after the
 *   store's `read(…, { forWrite: true })`, or when an open document has no such stamp
 *   (see freshness.ts). Reads without forWrite (store refreshes) never stamp.
 * - One exception: a version bump caused only by VS Code reloading a clean document (see
 *   `ensureFresh` and canRestampAfterReload) is retried once, when it is provably not a user edit.
 */
export function createVscodeIO(): CurrentFileIO {
  const stamps = new Map<string, ReadStamp>();

  /**
   * Throws StaleHunkError if the editor changed since the stamped read. Called synchronously
   * right before EVERY mutation attempt (each retry included), never only once up front, so a
   * retry sleeping after a passed check cannot overwrite a newer keystroke. The stamp stays
   * until the write/remove finishes; our own WorkspaceEdit re-stamps it.
   */
  const checkFresh = (absPath: string): vscode.TextDocument | undefined => {
    const doc = openDoc(absPath);
    if (isStaleWrite(stamps.get(keyOf(absPath)), snapshot(doc))) {
      throw new StaleHunkError(`${path.basename(absPath)} changed in the editor since it was read`);
    }
    return doc;
  };

  /**
   * checkFresh, plus one retry for a clean reload: when the check fails, re-read the disk and, if
   * canRestampAfterReload proves the document is clean and the bytes are the ones this operation
   * read, re-base the stamp on the new version (once per stamp) and check again. The re-check is
   * synchronous with the re-base, and every mutation attempt still runs checkFresh right before
   * it, so an edit typed at any moment, including during this retry, is still refused.
   */
  const ensureFresh = async (absPath: string): Promise<vscode.TextDocument | undefined> => {
    try {
      return checkFresh(absPath);
    } catch (e) {
      if (!(e instanceof StaleHunkError)) throw e;
      const key = keyOf(absPath);
      const stamp = stamps.get(key);
      const before = docState(openDoc(absPath));
      const disk = (await readDisk(vscode.Uri.file(absPath))) ?? null;
      const after = openDoc(absPath);
      if (!canRestampAfterReload(stamp, before, disk, docState(after)) || stamps.get(key) !== stamp) throw e;
      stamps.set(key, { ...stamp!, version: after!.version, retried: true });
      return checkFresh(absPath);
    }
  };

  return {
    async read(absPath, opts) {
      const key = keyOf(absPath);
      const stamp = (s: ReadStamp) => {
        // Only an op's own read may stamp; refresh reads must never replace an op's stamp.
        if (opts?.forWrite) stamps.set(key, s);
      };
      for (let attempt = 1; ; attempt++) {
        const doc = openDoc(absPath);
        const before = docState(doc);
        if (doc?.isDirty) {
          // Synchronous: text and version are consistent.
          const text = doc.getText();
          stamp({ version: doc.version, text });
          return Buffer.from(text, 'utf8');
        }
        const bytes = await readDisk(vscode.Uri.file(absPath));
        // The editor may have changed while we awaited the disk. Re-read (bounded); if it never
        // settles, stamp the PRE-read state so write sees the newer version and refuses.
        if (readSettled(before, docState(openDoc(absPath))) || attempt >= MAX_READ_ATTEMPTS) {
          stamp(diskStamp(before?.version, bytes));
          return bytes;
        }
      }
    },

    async write(absPath, data, opts) {
      const key = keyOf(absPath);
      try {
        await refuseOutsideLink(absPath, false);
        await writeChecked(absPath, data);
        await setMode(absPath, opts?.mode);
      } finally {
        stamps.delete(key);
      }
    },

    async remove(absPath) {
      try {
        await refuseOutsideLink(absPath, true);
        await ensureFresh(absPath);
        await retryTransient(() => {
          checkFresh(absPath);
          return vscode.workspace.fs.delete(vscode.Uri.file(absPath), { useTrash: false });
        });
      } catch (e) {
        if (!isNotFound(e)) throw e;
      } finally {
        stamps.delete(keyOf(absPath));
      }
      // Reject wins over unsaved edits: a dirty buffer would recreate the file on Save.
      await discardOpenDocument(absPath);
    },

    release(absPath) {
      stamps.delete(keyOf(absPath));
    },

    hasUnsavedChanges(absPath) {
      return openDoc(absPath)?.isDirty === true;
    },
  };

  /** Revert and close every editor of a removed file, without prompting. */
  async function discardOpenDocument(absPath: string): Promise<void> {
    for (let doc = openDoc(absPath); doc && !doc.isClosed; doc = openDoc(absPath)) {
      await vscode.window.showTextDocument(doc, { preview: false });
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      if (openDoc(absPath) === doc && doc.isDirty) break; // could not revert; do not loop forever
      if (openDoc(absPath) === doc) break;
    }
  }

  async function writeChecked(absPath: string, data: string | Buffer): Promise<void> {
    let doc = await ensureFresh(absPath);
    const uri = vscode.Uri.file(absPath);
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const text = typeof data === 'string' ? data : isTextBuffer(data) ? data.toString('utf8') : undefined;

    if (doc && text !== undefined) {
      const exact = editPreservesBytes(text, doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
      // A dirty document must be saved first even on the byte-exact path below; otherwise it
      // would keep the user's old unsaved text and conflict with the new file on disk.
      if (exact || doc.isDirty) {
        let applied = false;
        // Two attempts: VS Code refuses an edit built on an older version ("has changed in the
        // meantime"); after a clean reload ensureFresh re-bases the stamp once and we rebuild.
        for (let attempt = 1; attempt <= 2 && !applied; attempt++) {
          if (attempt === 2) {
            doc = await ensureFresh(absPath); // throws StaleHunkError unless a clean reload
            if (!doc) break;
          }
          const edit = new vscode.WorkspaceEdit();
          edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
          checkFresh(absPath);
          applied = await vscode.workspace.applyEdit(edit);
        }
        if (!doc) {
          // Closed while retrying: nothing in an editor to lose; write the bytes.
        } else {
          // Our own edit bumped the version: re-stamp so later checks only flag foreign edits.
          const old = stamps.get(keyOf(absPath));
          if (applied) stamps.set(keyOf(absPath), { ...old, version: doc.version, text: doc.getText() });
        }
        if (applied && doc?.isDirty) await doc.save();
        if (exact) {
          const disk = await readDisk(uri);
          if (disk && disk.equals(bytes)) return;
        }
      }
    }
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(absPath)));
    await ensureFresh(absPath);
    // Retry: right after doc.save() Windows may still hold the file (EBUSY). Each attempt
    // re-checks freshness; StaleHunkError is not transient, so it is never retried.
    await retryTransient(() => {
      checkFresh(absPath);
      return vscode.workspace.fs.writeFile(uri, bytes);
    });
  }
}

export const vscodeIO: CurrentFileIO = createVscodeIO();
