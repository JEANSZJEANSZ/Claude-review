import * as vscode from 'vscode';
import { decodeBaseline, decodeTextBuffer } from '../core/text';
import { storageDirFor } from '../shared/paths';
import type { BaselineRecord } from '../shared/types';
import { readAfter, readCopy } from '../store/history';
import type { StoreSet } from './stores';

export const HISTORY_SCHEME = 'claude-review-history';

/** `empty`: the side of a file that did not exist. */
export type HistorySide = 'before' | 'after' | 'empty';

/**
 * The path ends with the file's own path, so the editor picks the right language. `next`: for `after`, the turn whose copy
 * that is, when the caller knows it: the document then does not have to search the history for it.
 */
export function historyUri(folder: vscode.WorkspaceFolder, turnId: string, relPath: string, side: HistorySide, next?: string): vscode.Uri {
  const query = JSON.stringify({ f: folder.uri.toString(), t: turnId, s: side, n: next });
  return vscode.Uri.from({ scheme: HISTORY_SCHEME, path: `/${relPath}`, query });
}

/** The text a copy holds; undefined when it is not text. */
export function copyText(rec: BaselineRecord): string | undefined {
  const data = decodeBaseline(rec);
  return typeof data === 'string' ? data : decodeTextBuffer(data)?.text;
}

/** Read-only documents for Show changes: a file before or after a prompt. */
export class CheckpointProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly set: StoreSet) {}

  /** Throws rather than show an empty text: that would read as "the file was empty". */
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { f, t, s, n } = JSON.parse(uri.query) as { f: string; t: string; s: HistorySide; n?: string };
    if (s === 'empty') return '';
    const folder = this.set.folders().find((x) => x.uri.toString() === f);
    if (!folder) throw new Error('The folder of this file is not open.');
    const dir = storageDirFor(folder.uri.fsPath);
    const relPath = uri.path.replace(/^\//, '');
    const rec = s === 'before' ? await readCopy(dir, t, relPath) : n ? await readCopy(dir, n, relPath) : await readAfter(dir, t, relPath);
    if (!rec || rec === 'current') throw new Error('The saved copy of this file is missing or damaged.');
    if (!rec.existed) return '';
    const text = copyText(rec);
    if (text === undefined) throw new Error('This file cannot be shown: it is not a text file.');
    return text;
  }
}
