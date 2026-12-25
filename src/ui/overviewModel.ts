import { plural } from '../shared/plural';
import type { FileKind, PendingFile } from '../shared/types';
import type { HistoryEntry } from '../store/history';
import { buildDiffRows, deletedFileRows, type DiffRow } from './diffRows';
import { historyItem, promptLine, type HistoryItem } from './historyModel';

export interface OverviewRow {
  folderKey: string;
  folderName: string;
  relPath: string;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
  isBinary: boolean;
  kind: FileKind;
  /** Displayed diff (empty for binary files or when the baseline text is unavailable). */
  diff: DiffRow[];
  /** Syntax-highlighted HTML per line (0-based) of the baseline and current text, when available. */
  hl?: { base?: string[]; cur?: string[] };
}

export interface OverviewModel {
  running: boolean;
  fileCount: number;
  changeCount: number;
  /** Visible binary files (listed in each folder's `binaries`, not in `rows`). */
  binaryCount: number;
  /** Binary files the `showBinaryFiles` setting keeps out of the page. */
  hiddenBinaryCount: number;
  groups: { folderKey: string; folderName: string; rows: OverviewRow[]; binaries: OverviewRow[] }[];
  /** Folders that have history. */
  history: { folderKey: string; folderName: string; prompt?: string; items: HistoryItem[] }[];
}

/** What a folder's history is built from. */
export interface FolderHistory {
  folderKey: string;
  folderName: string;
  /** Claude is working in this folder. */
  running: boolean;
  /** Newest first. */
  entries: readonly HistoryEntry[];
}

/** Shortcut texts shown on the controls ('' hides the hint). */
export interface OverviewKeys {
  keep: string;
  undo: string;
  next: string;
  prev: string;
}

const NO_KEYS: OverviewKeys = { keep: '', undo: '', next: '', prev: '' };

export function buildOverviewModel(
  running: boolean,
  files: { folderKey: string; folderName: string; file: PendingFile; baseText?: string }[],
  showBinary = true,
  folders: readonly FolderHistory[] = [],
  now = Date.now(),
): OverviewModel {
  const byFolder = new Map<string, OverviewModel['groups'][number]>();
  let changeCount = 0;
  let binaryCount = 0;
  let hiddenBinaryCount = 0;
  let fileCount = 0;
  for (const { folderKey, folderName, file, baseText } of files) {
    const binary = file.kind === 'binary';
    if (binary && !showBinary) {
      hiddenBinaryCount++;
      continue;
    }
    fileCount++;
    if (binary) binaryCount++;
    changeCount += file.hunks.length;
    let group = byFolder.get(folderKey);
    if (!group) byFolder.set(folderKey, (group = { folderKey, folderName, rows: [], binaries: [] }));
    let diff: DiffRow[] = [];
    if (!file.isBinary && baseText !== undefined) {
      diff = file.status === 'deleted' && file.hunks.length === 0 ? deletedFileRows(baseText) : buildDiffRows(baseText, file.hunks);
    }
    (binary ? group.binaries : group.rows).push({
      folderKey,
      folderName,
      relPath: file.relPath,
      status: file.status,
      added: file.hunks.reduce((n, h) => n + h.curLines.length, 0),
      removed: file.hunks.reduce((n, h) => n + h.baseLines.length, 0),
      isBinary: file.isBinary,
      kind: file.kind,
      diff,
    });
  }
  const groups = [...byFolder.values()];
  const byPath = (a: OverviewRow, b: OverviewRow) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0);
  for (const g of groups) {
    g.rows.sort(byPath);
    g.binaries.sort(byPath);
  }
  const history = folders
    .filter((f) => f.entries.length > 0)
    .map((f) => ({
      folderKey: f.folderKey,
      folderName: f.folderName,
      prompt: promptLine(f.entries, f.running),
      items: f.entries.map((e) => historyItem(e, f.running, now)),
    }));
  return { running, fileCount, changeCount, binaryCount, hiddenBinaryCount, groups, history };
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const BADGE = { added: 'A', modified: 'M', deleted: 'D' } as const;

const STYLE = `
:root { --pill-radius: 5px; }
* { box-sizing: border-box; }
body { margin: 0; padding: 0 0 72px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
header.top { display: flex; align-items: center; gap: 8px; padding: 10px 16px; position: sticky; top: 0; z-index: 3; background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-panel-border); }
header.top h1 { font-size: 1.05em; font-weight: 600; margin: 0; flex: 1; }
.folder { margin: 16px 16px 4px; font-weight: 600; opacity: .8; }
.file { margin: 12px 16px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
.fhead { display: flex; align-items: center; gap: 8px; padding: 6px 10px; position: sticky; top: var(--top-h, 44px); z-index: 2; border-radius: 6px 6px 0 0; background: var(--vscode-sideBarSectionHeader-background, var(--vscode-editor-background)); border-bottom: 1px solid var(--vscode-panel-border); }
.badge { width: 1.4em; text-align: center; font-weight: 700; }
.badge.added { color: var(--vscode-gitDecoration-addedResourceForeground); }
.badge.modified { color: var(--vscode-gitDecoration-modifiedResourceForeground); }
.badge.deleted { color: var(--vscode-gitDecoration-deletedResourceForeground); }
.path { flex: 1; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.path:hover { text-decoration: underline; }
.counts { opacity: .85; font-variant-numeric: tabular-nums; }
.plus { color: var(--vscode-gitDecoration-addedResourceForeground); }
.minus { color: var(--vscode-gitDecoration-deletedResourceForeground); }
.code { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); line-height: 1.5; container-type: inline-size; overflow-x: auto; scrollbar-width: none; }
.code::-webkit-scrollbar { display: none; }
.rows { width: max-content; min-width: 100%; }
/* The scrollbar of .code, at the bottom of the window while the file is longer than the window. */
.hbar { position: sticky; bottom: 0; z-index: 2; overflow-x: auto; overflow-y: hidden; background: var(--vscode-editor-background); }
.hbar > div { height: 1px; }
.line { --row: transparent; background: var(--row); display: grid; grid-template-columns: 3.2em 3.2em 1.4em 1fr; white-space: pre; tab-size: 4; }
/* These stay in place while the code scrolls sideways, so they must hide the code behind them. */
.line .no, .line .sign { position: sticky; left: 0; z-index: 1; background: linear-gradient(var(--row), var(--row)), var(--vscode-editor-background); }
.line .no + .no { left: 3.2em; }
.line .sign { left: 6.4em; }
.line .no { text-align: right; padding-right: 8px; color: var(--vscode-editorLineNumber-foreground); user-select: none; }
.line .sign { user-select: none; }
.line .txt { padding-right: 12px; }
.line.del { --row: var(--vscode-diffEditor-removedLineBackground, rgba(255,0,0,.15)); }
.line.add { --row: var(--vscode-diffEditor-insertedLineBackground, rgba(0,255,0,.12)); }
.line.del .sign, .line.del .no { color: var(--vscode-gitDecoration-deletedResourceForeground); }
.line.add .sign, .line.add .no { color: var(--vscode-gitDecoration-addedResourceForeground); }
.gap, .more { padding: 2px 0 2px 7.8em; color: var(--vscode-descriptionForeground); background: var(--vscode-editorGutter-background, transparent); font-style: italic; user-select: none; }
.more a { color: var(--vscode-textLink-foreground); cursor: pointer; font-style: normal; }
.hunk { position: relative; scroll-margin: 96px; }
.hunk.current .no:first-child, .hunk.current .end, .hunk.current .more { box-shadow: inset 3px 0 var(--vscode-focusBorder); }
.end, .gap, .more { position: sticky; left: 0; width: 100cqw; }
.end { display: flex; justify-content: flex-end; gap: 6px; padding: 4px 12px 6px; }
button { font-family: inherit; font-size: inherit; cursor: pointer; border: 1px solid transparent; }
button[disabled] { opacity: .45; cursor: default; }
.pill { border-radius: var(--pill-radius); padding: 2px 9px; font-size: .92em; display: inline-flex; gap: 6px; align-items: center; }
.pill .k { opacity: .65; font-size: .9em; }
.pill.undo { color: var(--vscode-foreground); background: var(--vscode-editorWidget-background, #1f2933); border-color: var(--vscode-widget-border, var(--vscode-panel-border)); }
.pill.undo:hover:not([disabled]) { background: var(--vscode-toolbar-hoverBackground); }
.pill.keep { color: #0b1f12; background: #5fb97a; font-weight: 600; }
.pill.keep:hover:not([disabled]) { background: #74c98d; }
body.vscode-light .pill.keep { color: #fff; background: #2e7d32; }
body.vscode-light .pill.keep:hover:not([disabled]) { background: #388e3c; }
.ghost { color: var(--vscode-foreground); background: transparent; border-radius: var(--pill-radius); padding: 2px 8px; }
.ghost:hover:not([disabled]) { background: var(--vscode-toolbar-hoverBackground); }
.binaries { margin: 16px 16px 0; }
.binaries > summary { cursor: pointer; display: flex; align-items: center; gap: 8px; padding: 4px 0; font-weight: 600; opacity: .8; }
.binaries > summary .sp { flex: 1; }
.binaries .file { margin: 8px 0; }
.promptline { margin: 12px 16px 0; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
.history { margin: 16px 16px 0; }
.history > summary { cursor: pointer; padding: 4px 0; font-weight: 600; opacity: .8; }
.history ul { list-style: none; margin: 4px 0 0; padding: 0; border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
.history li { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 10px; }
.history li + li { border-top: 1px solid var(--vscode-panel-border); }
.history .when, .history .meta { color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
.history .what { flex: 1 1 16em; min-width: 0; overflow-wrap: anywhere; }
.history .what .meta { display: block; }
.note { padding: 10px 14px; color: var(--vscode-descriptionForeground); }
.loading { padding: 64px 16px; text-align: center; }
.loading progress { width: min(320px, 80%); height: 6px; accent-color: var(--vscode-progressBar-background); }
.empty { padding: 48px 16px; text-align: center; opacity: .8; font-size: 1.1em; }
.bar { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 5; display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 9px; background: var(--vscode-editorWidget-background, #1f2933); border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); box-shadow: 0 4px 16px rgba(0,0,0,.35); }
.bar .pos { min-width: 3.6em; text-align: center; font-variant-numeric: tabular-nums; }
.bar .sep { width: 1px; align-self: stretch; background: var(--vscode-panel-border); margin: 0 4px; }
.bar .nav { padding: 2px 7px; display: inline-flex; align-items: center; justify-content: center; }
.bar .nav svg { width: 16px; height: 16px; display: block; pointer-events: none; }
`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
const state = vscode.getState() || { current: 0 };
state.openBinaries = state.openBinaries || [];
state.openHistory = state.openHistory || [];
/** Binary groups and History sections the user opened (by folder), kept across re-renders. */
function restoreOpen() {
  document.querySelectorAll('details.binaries').forEach((d) => { d.open = state.openBinaries.includes(d.dataset.folder); });
  document.querySelectorAll('details.history').forEach((d) => { d.open = state.openHistory.includes(d.dataset.folder); });
}
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!d.matches || !d.matches('details.binaries, details.history')) return;
  const f = d.dataset.folder;
  const list = d.classList.contains('history') ? 'openHistory' : 'openBinaries';
  state[list] = state[list].filter((x) => x !== f).concat(d.open ? [f] : []);
  vscode.setState(state);
  // The tab does not close by itself while a History section is open.
  if (list === 'openHistory') vscode.postMessage({ type: 'history', folderKey: f, open: d.open });
}, true);
/** The focused control of a History section, so that a redraw does not take keyboard focus away. */
function historyFocus() {
  const el = document.activeElement;
  const d = el && el.closest && el.closest('details.history');
  return d ? { folder: d.dataset.folder, action: el.dataset.action, turn: el.dataset.turn } : null;
}
function focusHistory(f) {
  if (!f) return;
  const d = [...document.querySelectorAll('details.history')].find((x) => x.dataset.folder === f.folder);
  if (!d) return;
  const el = f.action ? [...d.querySelectorAll('button')].find((b) => b.dataset.action === f.action && b.dataset.turn === f.turn) : d.querySelector('summary');
  if (el) el.focus({ preventScroll: true });
}
const hunks = () => [...document.querySelectorAll('.hunk')];
/** A change's identity across updates: file and content (hunk ids also carry line numbers, which shift). */
function keyOf(h) {
  const b = h && h.querySelector('[data-hunk]');
  return b ? JSON.stringify([b.dataset.folder, b.dataset.path, b.dataset.hunk.split(':').pop()]) : '';
}
/** A stop: each change, and each file with no changes (binary, deleted...), in page order. */
const stops = () => [...document.querySelectorAll('.hunk, .file')].filter((e) => !e.closest('.binaries') && (e.classList.contains('hunk') || !e.querySelector('.hunk')));
function stopKey(e) {
  return e.classList.contains('hunk') ? keyOf(e) : JSON.stringify(['file', e.dataset.folder, e.dataset.path]);
}
/**
 * Set when this page sent an action: the keys of the stops below the button that was pressed, in page order.
 * The next update goes to the first of them that is still on the page and scrolls there (top to bottom).
 */
let after = null;
/** Keys of the stops after el's change (or after el's file, for a file button), in page order. */
function keysAfter(el) {
  const scope = el.closest('.hunk') || el.closest('.file');
  if (!scope) return [];
  return stops()
    .filter((s) => !scope.contains(s) && (scope.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING))
    .map(stopKey);
}
/** Scroll a change into view with its Undo / Keep buttons visible: centered if it fits, else its buttons centered. */
function reveal(h) {
  const room = window.innerHeight - document.getElementById('top').offsetHeight - 120;
  const end = h.querySelector('.end');
  if (h.offsetHeight <= room || !end) h.scrollIntoView({ block: 'center', behavior: 'smooth' });
  else end.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function step(d) { const n = hunks().length; if (n) setCurrent((state.current + d + n) % n, true); }
function setCurrent(i, scroll) {
  const all = hunks();
  if (all.length === 0) { state.current = 0; state.key = ''; updatePos(); return; }
  state.current = Math.max(0, Math.min(i, all.length - 1));
  state.key = keyOf(all[state.current]);
  all.forEach((h, k) => h.classList.toggle('current', k === state.current));
  if (scroll) reveal(all[state.current]);
  vscode.setState(state);
  updatePos();
}
/** The first stop in keys that is still on the page; the first stop on the page when none is left below. */
function nextStop(keys) {
  const all = stops();
  const now = all.map(stopKey);
  for (const k of keys) {
    const i = now.indexOf(k);
    if (i >= 0) return all[i];
  }
  return all[0];
}
/** Go to a stop. A change becomes current and is revealed; a file stop is centered, and the first change below it is current. */
function goTo(stop) {
  if (!stop) return setCurrent(0, false);
  const isHunk = stop.classList.contains('hunk');
  if (isHunk) setCurrent(hunks().indexOf(stop), true);
  else {
    const i = hunks().findIndex((h) => stop.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING);
    setCurrent(i < 0 ? 0 : i, false);
    // The section, not its sticky header: a stuck header reports where it sticks, not where the file is.
    const r = stop.getBoundingClientRect();
    window.scrollTo({ top: Math.max(0, r.top + window.scrollY - (window.innerHeight - Math.min(r.height, window.innerHeight)) / 2), behavior: 'smooth' });
  }
  const d = (isHunk ? stop.querySelector('[data-hunk]') : stop).dataset;
  vscode.postMessage({ type: 'stop', kind: isHunk ? 'change' : 'file', relPath: d.path || '', current: state.current });
}
function updatePos() {
  const pos = document.querySelector('.bar .pos');
  const n = hunks().length;
  if (pos) pos.textContent = n ? (state.current + 1) + '/' + n : '0/0';
}
/** Index of the current change: found by its key, else (it was resolved) whatever now sits at its index. */
function currentIndex() {
  const at = state.key ? hunks().findIndex((h) => keyOf(h) === state.key) : -1;
  return at >= 0 ? at : state.current;
}
function send(el) {
  const d = el.dataset;
  if (d.action !== 'open' && !el.closest('.binaries') && !el.closest('.history')) after = keysAfter(el);
  vscode.postMessage({ type: d.action, folderKey: d.folder, relPath: d.path, hunkId: d.hunk, turnId: d.turn });
}
function act(type) {
  const h = hunks()[state.current];
  const btn = h && h.querySelector('[data-action="' + type + '"]');
  if (btn && !btn.disabled) send(btn);
}
document.addEventListener('click', (e) => {
  const hunk = e.target.closest('.hunk');
  if (hunk) setCurrent(hunks().indexOf(hunk), false);
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  if (el.closest('summary')) e.preventDefault(); // a button in the group header must not fold the group
  const a = el.dataset.action;
  if (a === 'next') return step(1);
  if (a === 'prev') return step(-1);
  send(el);
});
// The letter on the key. Where the typed character is no Latin letter (Option changes it on a Mac, and so do other
// alphabets), the key's position decides.
function letterOf(e) {
  return /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : (e.code || '').replace(/^Key/, '').toLowerCase();
}
document.addEventListener('keydown', (e) => {
  const k = letterOf(e);
  if (e.ctrlKey && e.altKey && !e.shiftKey && k === 'y') { e.preventDefault(); act('keepHunk'); }
  else if (e.ctrlKey && e.altKey && !e.shiftKey && k === 'n') { e.preventDefault(); act('undoHunk'); }
  else if (e.altKey && !e.ctrlKey && e.key === 'F5') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
});
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m && m.type === 'press') { // test hook: press a file button as a click would
    const b = [...document.querySelectorAll('[data-action]')].find((x) => x.dataset.action === m.action && x.dataset.path === m.relPath);
    if (b && !b.disabled) send(b);
    return;
  }
  if (!m || m.type !== 'render') return;
  // Swap the highlight colors through the CSSOM: rule edits on the nonce'd sheet are not subject to the CSP.
  const sheet = document.getElementById('hl').sheet;
  while (sheet.cssRules.length) sheet.deleteRule(0);
  for (const rule of (m.css || '').split('}')) {
    if (rule.trim()) try { sheet.insertRule(rule + '}', sheet.cssRules.length); } catch (err) { /* skip a bad rule */ }
  }
  document.getElementById('top').innerHTML = m.top;
  const focused = historyFocus();
  const was = sideways();
  document.getElementById('files').innerHTML = m.files;
  document.getElementById('bar').innerHTML = m.bar;
  document.getElementById('bar').hidden = !m.bar;
  restoreOpen();
  focusHistory(focused);
  measureTop();
  measureWidth(was);
  // After an action from this page, go to the next stop below it (a change, or a file with no changes) and scroll
  // there. On Claude's or other updates, keep the same change current and never scroll.
  if (after) goTo(nextStop(after));
  else setCurrent(currentIndex(), false);
  after = null;
  probe();
});
/** Tell the host what color the first highlighted token is actually painted (diagnostics and tests). */
function probe() {
  const s = document.querySelector('.txt span[class]');
  vscode.postMessage({ type: 'probe', cls: s ? s.className : '', color: s ? getComputedStyle(s).color : '', rules: document.getElementById('hl').sheet.cssRules.length });
}
/** How far each file is scrolled sideways, so that a redraw keeps it. */
function sideways() {
  return new Map([...document.querySelectorAll('.code')].map((c) => [fileKey(c), c.scrollLeft]));
}
const fileKey = (c) => JSON.stringify([c.parentElement.dataset.folder, c.parentElement.dataset.path]);
/** Show a scrollbar under each file that has a line wider than the page. */
function measureWidth(was) {
  document.querySelectorAll('.code').forEach((c) => {
    const bar = c.nextElementSibling;
    bar.firstElementChild.style.width = c.scrollWidth + 'px';
    bar.hidden = c.scrollWidth <= c.clientWidth;
    if (was) c.scrollLeft = was.get(fileKey(c)) || 0;
    bar.scrollLeft = c.scrollLeft;
  });
}
document.addEventListener('scroll', (e) => {
  const c = e.target.classList;
  if (!c) return;
  const other = c.contains('code') ? e.target.nextElementSibling : c.contains('hbar') ? e.target.previousElementSibling : null;
  if (other && other.scrollLeft !== e.target.scrollLeft) other.scrollLeft = e.target.scrollLeft;
}, true);
window.addEventListener('resize', () => measureWidth());
function measureTop() {
  const top = document.getElementById('top');
  if (top) document.documentElement.style.setProperty('--top-h', top.offsetHeight + 'px');
}
window.addEventListener('resize', measureTop);
measureTop();
restoreOpen();
measureWidth();
setCurrent(currentIndex(), false);
probe();
// After a reload (the page is rebuilt from its first HTML) the host answers with the current content.
vscode.postMessage({ type: 'ready' });
`;

function lineHtml(r: DiffRow, hl?: OverviewRow['hl']): string {
  const code = (text: string, lines: string[] | undefined, no: number) => lines?.[no - 1] ?? esc(text);
  switch (r.kind) {
    case 'ctx':
      return `<div class="line ctx"><span class="no">${r.oldNo}</span><span class="no">${r.newNo}</span><span class="sign"> </span><span class="txt">${code(r.text, hl?.cur, r.newNo)}</span></div>`;
    case 'del':
      return `<div class="line del"><span class="no">${r.oldNo}</span><span class="no"></span><span class="sign">−</span><span class="txt">${code(r.text, hl?.base, r.oldNo)}</span></div>`;
    case 'add':
      return `<div class="line add"><span class="no"></span><span class="no">${r.newNo}</span><span class="sign">+</span><span class="txt">${code(r.text, hl?.cur, r.newNo)}</span></div>`;
    case 'gap':
      return `<div class="gap">⋯ ${plural(r.count, 'unchanged line')}</div>`;
    case 'more':
      return `<div class="more">⋯ ${plural(r.count, 'more changed line')} — <a data-action="open" DATA>open in editor</a></div>`;
    case 'end':
      return '';
  }
}

const pill = (cls: string, action: string, label: string, key: string, data: string, dis: string, title: string) =>
  `<button class="pill ${cls}" data-action="${action}" ${data} title="${esc(title)}"${dis}>${esc(label)}${key ? `<span class="k">${esc(key)}</span>` : ''}</button>`;

function renderFile(r: OverviewRow, disabled: boolean, keys: OverviewKeys): string {
  const data = `data-folder="${esc(r.folderKey)}" data-path="${esc(r.relPath)}"`;
  const dis = disabled ? ' disabled' : '';
  let counts = '';
  if (r.isBinary) counts = 'binary';
  else {
    if (r.added > 0) counts += `<span class="plus">+${r.added}</span> `;
    if (r.removed > 0) counts += `<span class="minus">−${r.removed}</span>`;
  }
  const isDeleted = r.status === 'deleted';
  const head =
    `<div class="fhead"><span class="badge ${r.status}" title="${r.status}">${BADGE[r.status]}</span>` +
    `<span class="path" data-action="open" ${data} title="Open in editor: ${esc(r.relPath)}">${esc(r.relPath)}</span>` +
    `<span class="counts">${counts.trim()}</span>` +
    `<button class="ghost" data-action="open" ${data}>Open in Editor</button>` +
    `<button class="ghost" data-action="reject" ${data}${dis}>${isDeleted ? 'Restore File' : 'Undo File'}</button>` +
    `<button class="pill keep" data-action="accept" ${data}${dis}>${isDeleted ? 'Delete File' : 'Keep File'}</button></div>`;
  let body = '';
  if (r.isBinary) body = '<div class="note">Binary file — use the file buttons above.</div>';
  else if (r.diff.length === 0) body = '<div class="note">No preview available — open it in the editor.</div>';
  else {
    let chunk = '';
    for (const row of r.diff) {
      if (row.kind === 'end') {
        const hdata = `${data} data-hunk="${esc(row.hunkId)}"`;
        body +=
          `<div class="hunk">${chunk}<div class="end">` +
          pill('undo', 'undoHunk', isDeleted ? 'Restore' : 'Undo', keys.undo, hdata, dis, isDeleted ? 'Restore this file' : 'Reject this change') +
          pill('keep', 'keepHunk', isDeleted ? 'Delete' : 'Keep', keys.keep, hdata, dis, isDeleted ? 'Accept the deletion' : 'Accept this change') +
          '</div></div>';
        chunk = '';
      } else if (row.kind === 'gap') {
        body += chunk + lineHtml(row);
        chunk = '';
      } else if (row.kind === 'more') {
        // A function: a file name may hold `$&` and the like, which a replacement text would expand.
        chunk += lineHtml(row).replace('DATA', () => data);
      } else {
        // Context and changed lines join the next change's block (flushed at its `end`, or at the file end).
        chunk += lineHtml(row, r.hl);
      }
    }
    body += chunk;
  }
  return `<section class="file" ${data}>${head}<div class="code"><div class="rows">${body}</div></div><div class="hbar" tabindex="-1" aria-hidden="true" hidden><div></div></div></section>`;
}

/** One folder's collapsed `Binary files (N)` group: header buttons for the whole group, each row keeps its own. */
function renderBinaries(g: OverviewModel['groups'][number], disabled: boolean, keys: OverviewKeys): string {
  if (g.binaries.length === 0) return '';
  const dis = disabled ? ' disabled' : '';
  const data = `data-folder="${esc(g.folderKey)}"`;
  return (
    `<details class="binaries" ${data}><summary><span>Binary files (${g.binaries.length})</span><span class="sp"></span>` +
    `<button class="ghost" data-action="rejectBinaries" ${data}${dis}>Undo All Binaries</button>` +
    `<button class="pill keep" data-action="acceptBinaries" ${data}${dis}>Keep All Binaries</button></summary>` +
    g.binaries.map((r) => renderFile(r, disabled, keys)).join('') +
    '</details>'
  );
}

/** One folder's collapsed History section: every prompt and restore, newest first. */
function renderHistory(h: OverviewModel['history'][number], disabled: boolean, showFolder: boolean): string {
  const folder = `data-folder="${esc(h.folderKey)}"`;
  const items = h.items.map((i) => {
    const data = `${folder} data-turn="${esc(i.turnId)}"`;
    const label = i.restore ? 'Undo restore' : 'Restore';
    const about = `${i.time}, ${i.text}`;
    const meta = [i.count, i.running ? 'still running' : '', i.note].filter(Boolean).join(' · ');
    return (
      `<li><span class="when">${esc(i.time)}</span>` +
      `<span class="what"><span title="${esc(i.prompt)}">${esc(i.text)}</span>` +
      (i.summary ? `<span class="meta">${esc(i.summary)}</span>` : '') +
      `</span><span class="meta">${esc(meta)}</span>` +
      `<button class="ghost" data-action="showCheckpoint" ${data} aria-label="${esc(`Show changes: ${about}`)}">Show changes</button>` +
      (i.running
        ? ''
        : `<button class="pill undo" data-action="restore" ${data} aria-label="${esc(`${label}: ${about}`)}" title="${
            i.restore ? 'Bring back the files as they were before this restore' : 'Put the files back as they were before this prompt'
          }"${disabled ? ' disabled' : ''}>${label}</button>`) +
      '</li>'
    );
  });
  const title = showFolder ? `History — ${h.folderName}` : 'History';
  return `<details class="history" ${folder}><summary>${esc(title)}</summary><ul>${items.join('')}</ul></details>`;
}

/** How many texts are colored, while the page waits for all of them. */
export interface LoadingState {
  done: number;
  total: number;
}

/** The parts of the page that change on every store update. `loading`: a progress bar in place of the changes. */
export function renderOverviewParts(
  model: OverviewModel,
  keys: OverviewKeys = NO_KEYS,
  css = '',
  loading?: LoadingState,
): { top: string; files: string; bar: string; css: string } {
  const dis = model.running ? ' disabled' : '';
  const title = model.running
    ? 'Claude editing…'
    : model.fileCount === 0
      ? 'Claude Reviewer'
      : model.fileCount === model.binaryCount
        ? `Claude Reviewer — ${plural(model.binaryCount, 'binary file')}`
        : `Claude Reviewer — ${plural(model.fileCount - model.binaryCount, 'file')}, ${plural(model.changeCount, 'change')}`;
  const actions =
    model.fileCount > 0 || model.hiddenBinaryCount > 0
      ? `<button class="ghost" data-action="rejectAll"${dis}>Undo All</button><button class="pill keep" data-action="acceptAll"${dis}>Keep All</button>`
      : '';
  const top = `<h1>${esc(title)}</h1>${actions}`;
  if (loading) {
    const files =
      '<div class="loading"><p role="status">Preparing the changes…</p>' +
      `<progress max="${loading.total}" value="${loading.done}" aria-label="Preparing the changes"></progress></div>`;
    return { top, files, bar: '', css };
  }
  // History may belong to a folder without pending files: then the folder names tell the sections apart.
  const showFolders = new Set([...model.groups, ...model.history].map((g) => g.folderKey)).size > 1;
  const prompts = new Map(model.history.map((h) => [h.folderKey, h.prompt]));
  const promptOf = (folderKey: string) => {
    const line = prompts.get(folderKey);
    return line ? `<div class="promptline">${esc(line)}</div>` : '';
  };
  const pending =
    model.fileCount === 0
      ? `<div class="empty">All changes reviewed.${
          model.hiddenBinaryCount > 0
            ? `<br>${plural(model.hiddenBinaryCount, 'hidden binary file')} still pending. Keep All / Undo All act on ${model.hiddenBinaryCount === 1 ? 'it' : 'them'}.`
            : ''
        }</div>`
      : model.groups
          .map(
            (g) =>
              (showFolders ? `<div class="folder">${esc(g.folderName)}</div>` : '') +
              promptOf(g.folderKey) +
              g.rows.map((r) => renderFile(r, model.running, keys)).join('') +
              renderBinaries(g, model.running, keys),
          )
          .join('');
  const files = pending + model.history.map((h) => renderHistory(h, model.running, showFolders)).join('');
  const k = (s: string) => (s ? ` title="${esc(s)}"` : '');
  const bar =
    model.changeCount === 0
      ? ''
      : `<button class="ghost nav" data-action="prev" aria-label="Previous change"${k(keys.prev)}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg></button><span class="pos"></span>` +
        `<button class="ghost nav" data-action="next" aria-label="Next change"${k(keys.next)}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg></button><span class="sep"></span>` +
        `<button class="ghost" data-action="rejectAll"${dis}>Undo All</button>` +
        `<button class="pill keep" data-action="acceptAll"${dis}>Keep All</button>`;
  return { top, files, bar, css };
}

export function renderOverviewHtml(
  model: OverviewModel,
  nonce: string,
  cspSource: string,
  keys: OverviewKeys = NO_KEYS,
  css = '',
  loading?: LoadingState,
): string {
  const { top, files, bar } = renderOverviewParts(model, keys, css, loading);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>Claude Reviewer</title>
<style nonce="${nonce}">${STYLE}</style><style nonce="${nonce}" id="hl">${css}</style></head>
<body><header class="top" id="top">${top}</header><main id="files">${files}</main><div class="bar" id="bar"${bar ? '' : ' hidden'}>${bar}</div>
<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
}
