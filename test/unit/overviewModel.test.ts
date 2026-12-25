import { describe, expect, it } from 'vitest';
import type { PendingFile, TurnRecord } from '../../src/shared/types';
import { buildOverviewModel, renderOverviewHtml, renderOverviewParts } from '../../src/ui/overviewModel';

const hunk = (id: string, base: string[], cur: string[]) => ({ id, baseStart: 0, baseLines: base, curStart: 0, curLines: cur });
const file = (relPath: string, over: Partial<PendingFile> = {}): PendingFile => ({
  relPath,
  absPath: `/ws/${relPath}`,
  status: 'modified',
  isBinary: false,
  kind: over.isBinary ? 'binary' : 'text',
  hunks: [],
  ...over,
});
const entry = (f: PendingFile, folderKey = 'file:///ws', folderName = 'ws') => ({ folderKey, folderName, file: f });

describe('overview model', () => {
  it('rows sorted by relPath with counts', () => {
    const m = buildOverviewModel(false, [
      entry(file('b.ts', { hunks: [hunk('1', ['x'], ['y', 'z']), hunk('2', [], [])] })),
      entry(file('a.ts')),
    ]);
    expect(m.groups).toHaveLength(1);
    expect(m.groups[0].rows.map((r) => r.relPath)).toEqual(['a.ts', 'b.ts']);
    expect(m.groups[0].rows[1]).toMatchObject({ status: 'modified', added: 2, removed: 1, isBinary: false });
    expect(m.fileCount).toBe(2);
    expect(m.changeCount).toBe(2);
  });

  it('binary row', () => {
    const m = buildOverviewModel(false, [entry(file('logo.png', { isBinary: true }))]);
    const html = renderOverviewHtml(m, 'n', 'csp');
    expect(html).toContain('binary');
    expect(html).not.toMatch(/[+−]\d/);
  });

  it('single folder has no folder header; two folders do', () => {
    const one = renderOverviewHtml(buildOverviewModel(false, [entry(file('a.ts'))]), 'n', 'c');
    expect(one).not.toContain('class="folder"');
    const two = buildOverviewModel(false, [entry(file('a.ts')), entry(file('b.ts'), 'file:///other', 'other')]);
    expect(two.groups.map((g) => g.folderName)).toEqual(['ws', 'other']);
    const html = renderOverviewHtml(two, 'n', 'c');
    expect(html).toContain('class="folder"');
    expect(html).toContain('other');
  });

  it('running disables every accept/reject button; viewing stays enabled', () => {
    const f = file('a.ts', { hunks: [hunk('h1', ['x\n'], ['y\n'])] });
    const html = renderOverviewHtml(buildOverviewModel(true, [{ ...entry(f), baseText: 'x\n' }]), 'n', 'c');
    expect(html).toContain('Claude editing…');
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    const acting = buttons.filter((b) => /data-action="(accept|reject|acceptAll|rejectAll|keepHunk|undoHunk)"/.test(b));
    expect(acting.length).toBeGreaterThan(4);
    for (const b of acting) expect(b).toContain('disabled');
    for (const b of buttons.filter((x) => /data-action="(open|next|prev)"/.test(x))) expect(b).not.toContain('disabled');
  });

  it('keeps a long code line on one line and gives the file a sideways scrollbar', () => {
    const f = file('a.ts', { hunks: [hunk('1', ['x\n'], ['y\n'])] });
    const html = renderOverviewHtml(buildOverviewModel(false, [{ ...entry(f), baseText: 'x\n' }]), 'n', 'c');
    const rule = (sel: string) => html.split('\n').find((l) => l.startsWith(sel + ' {')) ?? '';
    expect(rule('.line')).toContain('white-space: pre;');
    expect(rule('.line .txt')).not.toMatch(/hidden|wrap/);
    expect(rule('.code')).toContain('overflow-x: auto');
    expect(html).toMatch(/<div class="code"><div class="rows">.*<\/div><\/div><div class="hbar"/s);
  });

  it('renders each change as a diff with Undo / Keep pills carrying the hunk id and key hints', () => {
    const base = 'one\ntwo\nthree\n';
    const f = file('a.ts', { hunks: [{ id: 'h-2', baseStart: 1, baseLines: ['two\n'], curStart: 1, curLines: ['<TWO>\n'] }] });
    const keys = { keep: 'Ctrl+Alt+Y', undo: 'Ctrl+Alt+N', next: 'Alt+F5', prev: 'Shift+Alt+F5' };
    const html = renderOverviewHtml(buildOverviewModel(false, [{ ...entry(f), baseText: base }]), 'n', 'c', keys);
    expect(html).toContain('class="line del"');
    expect(html).toContain('class="line add"');
    expect(html).toContain('&lt;TWO&gt;');
    expect(html).not.toContain('<TWO>');
    expect(html).toMatch(/data-action="undoHunk"[^>]*data-hunk="h-2"/);
    expect(html).toMatch(/data-action="keepHunk"[^>]*data-hunk="h-2"/);
    expect(html).toContain('<span class="k">Ctrl+Alt+Y</span>');
    expect(html).toContain('<span class="k">Ctrl+Alt+N</span>');
    expect((html.match(/class="hunk"/g) ?? []).length).toBe(1);
  });

  it('code text containing DATA is left alone', () => {
    const f = file('a.ts', { hunks: [hunk('h', ['x\n'], ['DATA\n'])] });
    const html = renderOverviewHtml(buildOverviewModel(false, [{ ...entry(f), baseText: 'x\n' }]), 'n', 'c');
    expect(html).toContain('<span class="txt">DATA</span>');
  });

  it('deleted file offers Restore / Delete and shows the removed lines', () => {
    const f = file('old.txt', { status: 'deleted', hunks: [] });
    const html = renderOverviewHtml(buildOverviewModel(false, [{ ...entry(f), baseText: 'a\nb\n' }]), 'n', 'c');
    expect(html).toContain('Restore File');
    expect(html).toContain('Delete File');
    expect((html.match(/class="line del"/g) ?? []).length).toBe(2);
  });

  it("a deleted file's change pills read Restore / Delete, like its file buttons", () => {
    const f = file('old.txt', { status: 'deleted', hunks: [hunk('h', ['a\n', 'b\n'], [])] });
    const html = renderOverviewHtml(buildOverviewModel(false, [{ ...entry(f), baseText: 'a\nb\n' }]), 'n', 'c');
    expect(html).toMatch(/data-action="undoHunk"[^>]*>Restore</);
    expect(html).toMatch(/data-action="keepHunk"[^>]*>Delete</);
    expect(html).not.toMatch(/>Undo<|>Keep</);
  });

  it('page script follows the current change by key and scrolls only after its own actions', () => {
    const html = renderOverviewHtml(buildOverviewModel(false, []), 'n', 'c');
    expect(html).toContain('if (after) goTo(nextStop(after));');
    expect(html).toContain('else setCurrent(currentIndex(), false);');
    expect(html).not.toContain('setCurrent(state.current, true)');
    expect(html).toContain("vscode.postMessage({ type: 'ready' })");
  });

  it('page script moves top to bottom after an action and keeps the Undo / Keep buttons in view', () => {
    const html = renderOverviewHtml(buildOverviewModel(false, []), 'n', 'c');
    // An action remembers the changes below its change, or below its file for a file button (binary files too).
    expect(html).toContain("after = keysAfter(el)");
    expect(html).toContain("el.closest('.hunk') || el.closest('.file')");
    // A change taller than the window scrolls its buttons into view instead of its middle.
    expect(html).toContain("end.scrollIntoView({ block: 'center', behavior: 'smooth' })");
  });

  it('page script stops at changes and at files with no changes, and wraps to the first stop', () => {
    const html = renderOverviewHtml(buildOverviewModel(false, []), 'n', 'c');
    // A stop is a change or a file without changes; keys after the pressed button come from the stops, not just the changes.
    expect(html).toContain("e.classList.contains('hunk') || !e.querySelector('.hunk')");
    expect(html).toContain('return stops()');
    // A file stop is centered by its header and makes the first change below it current (the first change overall if none).
    expect(html).toContain('const r = stop.getBoundingClientRect();');
    expect(html).toContain('setCurrent(i < 0 ? 0 : i, false);');
    // Nothing left below: the first stop on the page.
    expect(html).toContain('return all[0];');
  });

  it('file sections carry their folder and path so a file stop has a key', () => {
    const f = file('b.bin', { isBinary: true, hunks: [] });
    const html = renderOverviewHtml(buildOverviewModel(false, [entry(f)]), 'n', 'c');
    expect(html).toMatch(/<section class="file" data-folder="[^"]*" data-path="b\.bin">/);
  });

  it('nav buttons use svg chevrons and navigation wraps around', () => {
    const f = file('a.ts', { hunks: [hunk('h', ['a\n'], ['b\n'])] });
    const html = renderOverviewHtml(buildOverviewModel(false, [{ ...entry(f), baseText: 'a\n' }]), 'n', 'c');
    expect(html).toMatch(/data-action="prev"[^>]*><svg/);
    expect(html).toMatch(/data-action="next"[^>]*><svg/);
    expect(html).not.toContain('⌃');
    expect(html).not.toContain('⌄');
    expect(html).toContain('(state.current + d + n) % n');
  });

  it('the Review tab has no Commit message button (it lives in Source Control)', () => {
    const html = renderOverviewHtml(buildOverviewModel(false, [entry(file('a.ts'))]), 'n', 'c');
    expect(html).not.toContain('generateCommitMessage');
  });

  it('empty model renders All changes reviewed.', () => {
    const html = renderOverviewHtml(buildOverviewModel(false, []), 'n', 'c');
    expect(html).toContain('All changes reviewed.');
  });

  it('html escapes paths', () => {
    const html = renderOverviewHtml(buildOverviewModel(false, [entry(file('a<b>.ts'))]), 'n', 'c');
    expect(html).toContain('a&lt;b&gt;.ts');
    expect(html).not.toContain('a<b>.ts');
  });

  it('csp uses nonce', () => {
    const html = renderOverviewHtml(buildOverviewModel(false, [entry(file('a.ts'))]), 'abc123', 'vscode-resource:');
    expect(html).toContain('nonce-abc123');
    const scripts = html.match(/<script[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) expect(s).toContain('nonce="abc123"');
  });
});

describe('overview history', () => {
  const NOW = new Date(2026, 11, 22, 18, 0).getTime();
  const past = (turnId: string, over: Partial<TurnRecord> = {}) => ({
    record: { version: 1 as const, turnId, kind: 'turn' as const, startedAt: NOW - 1000, endedAt: NOW, prompt: 'Add login', ...over },
    files: [{ relPath: 'a.ts', status: 'modified' as const }],
    unreadable: 0,
  });
  const folder = (entries: ReturnType<typeof past>[], running = false, folderKey = 'file:///ws', folderName = 'ws') => ({ folderKey, folderName, running, entries });
  const html = (history: ReturnType<typeof folder>[], running = false, files = [entry(file('a.ts'))]) =>
    renderOverviewHtml(buildOverviewModel(running, files, true, history, NOW), 'n', 'c');

  it('shows the last prompt above the files and a closed History section below them', () => {
    const out = html([folder([past('t1')])]);
    expect(out).toContain('Prompt: Add login · 1 file');
    expect(out.indexOf('Prompt: Add login')).toBeLessThan(out.indexOf('<section class="file"'));
    expect(out).toContain('<details class="history" data-folder="file:///ws">');
    expect(out.indexOf('<details class="history"')).toBeGreaterThan(out.indexOf('<section class="file"'));
    expect(out).toMatch(/data-action="showCheckpoint" data-folder="file:\/\/\/ws" data-turn="t1"[^>]*>Show changes</);
    expect(out).toMatch(/data-action="restore" data-folder="file:\/\/\/ws" data-turn="t1"[^>]*>Restore</);
  });

  it('shows the history when nothing is pending', () => {
    const out = html([folder([past('t1')])], false, []);
    expect(out).toContain('All changes reviewed.');
    expect(out).toContain('<details class="history"');
    expect(out).not.toContain('class="promptline"');
  });

  it('has no History section for a folder without history', () => {
    expect(html([folder([])])).not.toContain('<details class="history"');
  });

  it('a restore entry offers Undo restore', () => {
    const out = html([folder([past('t2', { kind: 'restore' })])]);
    expect(out).toContain('Restored to before &quot;Add login&quot;');
    expect(out).toMatch(/data-action="restore"[^>]*>Undo restore</);
  });

  it('disables Restore while Claude runs and gives the running turn no Restore button', () => {
    const out = html([folder([past('t2', { endedAt: undefined }), past('t1')], true)], true);
    const restores = out.match(/<button[^>]*data-action="restore"[^>]*>/g) ?? [];
    expect(restores).toHaveLength(1);
    expect(restores[0]).toContain('data-turn="t1"');
    expect(restores[0]).toContain('disabled');
    expect(out).toContain('still running');
  });

  it('escapes prompt text, summaries and folder names, in attributes too', () => {
    const bad = '"><img src=x onerror=alert(1)>\'';
    const e = { ...past('t"1', { prompt: bad }), summary: bad };
    const out = html([folder([e], false, 'file:///"w', bad), folder([past('t3')], false, 'file:///b', 'b')]);
    expect(out).not.toContain('<img');
    expect(out).not.toContain('t"1');
    expect(out).not.toContain('file:///"w');
    expect(out).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&#39;');
  });

  it('page script is valid JavaScript', () => {
    const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(html([folder([past('t1')])]))![1];
    expect(() => new Function(script)).not.toThrow();
  });

  it('page script keeps the History section open across redraws and tells the extension', () => {
    const out = html([folder([past('t1')])]);
    expect(out).toContain("d.open = state.openHistory.includes(d.dataset.folder)");
    expect(out).toContain("vscode.postMessage({ type: 'history', folderKey: f, open: d.open })");
    // A History button must not move the page to the first change on the next update.
    expect(out).toContain("!el.closest('.history')");
  });
});

describe('the page while its code is colored', () => {
  it('shows a progress bar and Keep All, but no changes yet', () => {
    const m = buildOverviewModel(false, [{ ...entry(file('a.ts', { hunks: [hunk('1', ['x\n'], ['y\n'])] })), baseText: 'x\n' }]);
    const p = renderOverviewParts(m, undefined, '', { done: 3, total: 10 });
    expect(p.files).toContain('<progress max="10" value="3"');
    expect(p.files).not.toContain('class="file"');
    expect(p.top).toContain('data-action="acceptAll"');
    expect(p.bar).toBe('');
  });
});
