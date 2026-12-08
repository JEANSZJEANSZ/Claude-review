import * as path from 'node:path';
import * as vscode from 'vscode';
import { StaleHunkError } from '../core/apply';
import { isTextBuffer } from '../core/text';
import { retryTransient } from '../shared/retry';
import type { CurrentFileIO } from '../store/io';
import {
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

function isNotFound(e: unknown): boolean {
  return e instanceof vscode.FileSystemError && e.code === 'FileNotFound';
}

async function readDisk(uri: vscode.Uri): Promise<Buffer | undefined> {
  try {
    return Buffer.from(await retryTransient(() => vscode.workspace.fs.readFile(uri)));
  } catch (e) {
    if (isNotFound(e)) return undefined;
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
 */
export function createVscodeIO(): CurrentFileIO {
  const stamps = new Map<string, ReadStamp>();

  const checkFresh = (absPath: string): vscode.TextDocument | undefined => {
    const key = keyOf(absPath);
    const doc = openDoc(absPath);
    if (isStaleWrite(stamps.get(key), snapshot(doc))) {
      throw new StaleHunkError(`${path.basename(absPath)} changed in the editor since it was read`);
    }
    stamps.delete(key);
    return doc;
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
          stamp({ version: before?.version, text: bytes && isTextBuffer(bytes) ? bytes.toString('utf8') : undefined });
          return bytes;
        }
      }
    },

    async write(absPath, data) {
      const doc = checkFresh(absPath);
      const uri = vscode.Uri.file(absPath);
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
      const text = typeof data === 'string' ? data : isTextBuffer(data) ? data.toString('utf8') : undefined;

      if (doc && text !== undefined) {
        const exact = editPreservesBytes(text, doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
        // A dirty document must be saved first even on the byte-exact path below; otherwise it
        // would keep the user's old unsaved text and conflict with the new file on disk.
        if (exact || doc.isDirty) {
          const edit = new vscode.WorkspaceEdit();
          edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
          if ((await vscode.workspace.applyEdit(edit)) && doc.isDirty) await doc.save();
          if (exact) {
            const disk = await readDisk(uri);
            if (disk && disk.equals(bytes)) return;
          }
        }
      }
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(absPath)));
      // Retry: right after doc.save() Windows may still hold the file (EBUSY).
      await retryTransient(() => vscode.workspace.fs.writeFile(uri, bytes));
    },

    async remove(absPath) {
      checkFresh(absPath);
      try {
        await retryTransient(() => vscode.workspace.fs.delete(vscode.Uri.file(absPath), { useTrash: false }));
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    },
  };
}

export const vscodeIO: CurrentFileIO = createVscodeIO();
