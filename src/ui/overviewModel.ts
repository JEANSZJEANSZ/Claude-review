import { plural } from '../shared/plural';
import type { PendingFile } from '../shared/types';

export interface OverviewRow {
  folderKey: string;
  folderName: string;
  relPath: string;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
  isBinary: boolean;
}

export interface OverviewModel {
  running: boolean;
  fileCount: number;
  changeCount: number;
  groups: { folderName: string; rows: OverviewRow[] }[];
}

export function buildOverviewModel(
  running: boolean,
  files: { folderKey: string; folderName: string; file: PendingFile }[],
): OverviewModel {
  const byFolder = new Map<string, { folderName: string; rows: OverviewRow[] }>();
  let changeCount = 0;
  for (const { folderKey, folderName, file } of files) {
    changeCount += file.hunks.length;
    let group = byFolder.get(folderKey);
    if (!group) byFolder.set(folderKey, (group = { folderName, rows: [] }));
    group.rows.push({
      folderKey,
      folderName,
      relPath: file.relPath,
      status: file.status,
      added: file.hunks.reduce((n, h) => n + h.curLines.length, 0),
      removed: file.hunks.reduce((n, h) => n + h.baseLines.length, 0),
      isBinary: file.isBinary,
    });
  }
  const groups = [...byFolder.values()];
  for (const g of groups) g.rows.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { running, fileCount: files.length, changeCount, groups };
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const BADGE = { added: 'A', modified: 'M', deleted: 'D' } as const;

const STYLE = `
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 16px 16px; }
header { display: flex; align-items: center; gap: 8px; padding: 12px 0; border-bottom: 1px solid var(--vscode-panel-border); position: sticky; top: 0; background: var(--vscode-editor-background); }
header h1 { font-size: 1.15em; font-weight: 600; margin: 0; flex: 1; }
.folder { margin: 16px 0 4px; font-weight: 600; opacity: .8; }
.row { display: flex; align-items: center; gap: 8px; padding: 4px 6px; border-radius: 3px; }
.row:hover { background: var(--vscode-list-hoverBackground); }
.badge { width: 1.4em; text-align: center; font-weight: 600; }
.badge.added { color: var(--vscode-gitDecoration-addedResourceForeground); }
.badge.modified { color: var(--vscode-gitDecoration-modifiedResourceForeground); }
.badge.deleted { color: var(--vscode-gitDecoration-deletedResourceForeground); }
.path { flex: 1; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.path:hover { text-decoration: underline; }
.counts { opacity: .8; font-variant-numeric: tabular-nums; }
.plus { color: var(--vscode-gitDecoration-addedResourceForeground); }
.minus { color: var(--vscode-gitDecoration-deletedResourceForeground); }
button { font-family: inherit; font-size: inherit; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: none; border-radius: 2px; padding: 3px 10px; cursor: pointer; }
button:hover:not([disabled]) { background: var(--vscode-button-secondaryHoverBackground); }
button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button.primary:hover:not([disabled]) { background: var(--vscode-button-hoverBackground); }
button[disabled] { opacity: .5; cursor: default; }
.empty { padding: 24px 0; opacity: .8; }
`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  vscode.postMessage({ type: el.dataset.action, folderKey: el.dataset.folder, relPath: el.dataset.path });
});
`;

function renderRow(r: OverviewRow, disabled: boolean): string {
  const data = `data-folder="${esc(r.folderKey)}" data-path="${esc(r.relPath)}"`;
  const dis = disabled ? ' disabled' : '';
  let counts = '';
  if (r.isBinary) counts = 'binary';
  else {
    if (r.added > 0) counts += `<span class="plus">+${r.added}</span> `;
    if (r.removed > 0) counts += `<span class="minus">−${r.removed}</span>`;
  }
  return (
    `<div class="row"><span class="badge ${r.status}" title="${r.status}">${BADGE[r.status]}</span>` +
    `<span class="path" data-action="open" ${data} title="${esc(r.relPath)}">${esc(r.relPath)}</span>` +
    `<span class="counts">${counts.trim()}</span>` +
    `<button data-action="accept" ${data}${dis}>Accept</button>` +
    `<button data-action="reject" ${data}${dis}>Reject</button></div>`
  );
}

export function renderOverviewHtml(model: OverviewModel, nonce: string, cspSource: string): string {
  const dis = model.running ? ' disabled' : '';
  const title = model.running
    ? 'Claude editing…'
    : model.fileCount === 0
      ? 'Claude Review'
      : `Claude Review — ${plural(model.fileCount, 'file')}, ${plural(model.changeCount, 'change')}`;
  const actions =
    model.fileCount > 0
      ? `<button class="primary" data-action="acceptAll"${dis}>Accept All</button><button data-action="rejectAll"${dis}>Reject All</button>`
      : '';
  const showFolders = model.groups.length > 1;
  const body =
    model.fileCount === 0
      ? '<div class="empty">All changes reviewed.</div>'
      : model.groups
          .map(
            (g) =>
              (showFolders ? `<div class="folder">${esc(g.folderName)}</div>` : '') +
              g.rows.map((r) => renderRow(r, model.running)).join(''),
          )
          .join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>Claude Review</title>
<style nonce="${nonce}">${STYLE}</style></head>
<body><header><h1>${esc(title)}</h1>${actions}</header>${body}
<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
}
