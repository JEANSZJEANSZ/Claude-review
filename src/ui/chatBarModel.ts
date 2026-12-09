import type { PendingFile } from '../shared/types';

export interface ChatBarFile {
  folderKey: string;
  relPath: string;
  status: PendingFile['status'];
  added: number;
  removed: number;
}

export interface ChatBarModel {
  running: boolean;
  files: ChatBarFile[];
}

export function buildChatBarModel(
  running: boolean,
  pending: { folderKey: string; file: Pick<PendingFile, 'relPath' | 'status' | 'hunks'> }[],
): ChatBarModel {
  return {
    running,
    files: pending.map(({ folderKey, file }) => ({
      folderKey,
      relPath: file.relPath,
      status: file.status,
      added: file.hunks.reduce((n, h) => n + h.curLines.length, 0),
      removed: file.hunks.reduce((n, h) => n + h.baseLines.length, 0),
    })),
  };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Body HTML: "N Files · Undo All · Keep All · Review" and one row per file with +/- counts. */
export function renderChatBarBody(m: ChatBarModel): string {
  if (m.files.length === 0) return '<div class="empty">No pending Claude changes.</div>';
  const n = m.files.length;
  const off = m.running ? ' disabled title="Claude is still editing"' : '';
  const head =
    `<div class="head"><span class="count">${n} File${n === 1 ? '' : 's'}</span>` +
    (m.running ? '<span class="busy">Claude editing…</span>' : '') +
    `<span class="acts"><button class="ghost" data-a="rejectAll"${off}>Undo All</button>` +
    `<button class="keep" data-a="acceptAll"${off}>Keep All</button>` +
    `<button class="ghost" data-a="review">Review</button></span></div>`;
  const rows = m.files
    .map((f) => {
      const slash = f.relPath.lastIndexOf('/');
      const name = f.relPath.slice(slash + 1);
      const dir = slash > 0 ? f.relPath.slice(0, slash) : '';
      const data = `data-f="${esc(f.folderKey)}" data-p="${esc(f.relPath)}"`;
      const tag = f.status === 'added' ? 'A' : f.status === 'deleted' ? 'D' : 'M';
      return (
        `<div class="row" ${data} data-a="open" title="${esc(f.relPath)}"><span class="st ${tag}">${tag}</span>` +
        `<span class="name">${esc(name)}</span><span class="dir">${esc(dir)}</span>` +
        `<span class="diff">${f.added ? `<span class="plus">+${f.added}</span>` : ''}${f.removed ? `<span class="minus">−${f.removed}</span>` : ''}</span>` +
        `<span class="racts"><button class="icon" ${data} data-a="reject" title="Undo File"${off}>↶</button>` +
        `<button class="icon" ${data} data-a="accept" title="Keep File"${off}>✓</button></span></div>`
      );
    })
    .join('');
  return head + `<div class="rows">${rows}</div>`;
}

const STYLE = `
body { margin: 0; padding: 4px 8px 6px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
.head { display: flex; align-items: center; gap: 8px; padding: 2px 0 4px; }
.count { font-weight: 600; }
.busy { opacity: .7; font-size: .92em; }
.acts { margin-left: auto; display: flex; gap: 6px; }
button { font: inherit; cursor: pointer; border-radius: 5px; padding: 1px 9px; border: 1px solid transparent; }
button:disabled { opacity: .45; cursor: default; }
.ghost { background: transparent; color: var(--vscode-foreground); }
.ghost:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
.keep { background: #5fb97a; color: #0b1f12; font-weight: 600; }
.keep:hover:not(:disabled) { filter: brightness(1.08); }
.rows { display: flex; flex-direction: column; }
.row { display: flex; align-items: center; gap: 6px; padding: 2px 4px; border-radius: 4px; cursor: pointer; min-height: 22px; }
.row:hover { background: var(--vscode-list-hoverBackground); }
.st { font-size: .85em; font-weight: 600; width: 1em; text-align: center; }
.st.M { color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d); }
.st.A { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
.st.D { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
.name { white-space: nowrap; }
.dir { opacity: .6; font-size: .9em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0; }
.diff { display: flex; gap: 6px; font-family: var(--vscode-editor-font-family); font-size: .9em; }
.plus { color: #5fb97a; } .minus { color: #e5534b; }
.racts { display: none; gap: 2px; }
.row:hover .racts { display: flex; }
.icon { background: transparent; color: var(--vscode-foreground); padding: 0 5px; }
.icon:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
.empty { opacity: .7; padding: 4px 0; }
`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-a]');
  if (!el || el.disabled) return;
  e.stopPropagation();
  vscode.postMessage({ type: el.dataset.a, folderKey: el.dataset.f, relPath: el.dataset.p });
});
window.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'render') document.getElementById('root').innerHTML = e.data.body;
});
`;

export function renderChatBarHtml(m: ChatBarModel, nonce: string, cspSource: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">${STYLE}</style></head>
<body><div id="root">${renderChatBarBody(m)}</div><script nonce="${nonce}">${SCRIPT}</script></body></html>`;
}
