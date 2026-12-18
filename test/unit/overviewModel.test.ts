import { describe, expect, it } from 'vitest';
import type { PendingFile } from '../../src/shared/types';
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

  it('header shows the Commit message button only when a git repository is open', () => {
    const withRepo = renderOverviewParts(buildOverviewModel(false, [], true, true));
    expect(withRepo.top).toContain('<button class="ghost" data-action="generateCommitMessage"');
    expect(withRepo.top).toContain('✨ Commit message');
    expect(renderOverviewParts(buildOverviewModel(false, [], true, false)).top).not.toContain('generateCommitMessage');
    expect(renderOverviewParts(buildOverviewModel(false, [])).top).not.toContain('generateCommitMessage');
  });

  it('header Commit message button sits before Undo All / Keep All and stays enabled while Claude edits', () => {
    const top = renderOverviewParts(buildOverviewModel(true, [entry(file('a.ts'))], true, true)).top;
    expect(top.indexOf('generateCommitMessage')).toBeLessThan(top.indexOf('rejectAll'));
    expect(top).toMatch(/data-action="generateCommitMessage"[^>]*>/);
    expect(top.match(/data-action="generateCommitMessage"[^>]*>/)![0]).not.toContain('disabled');
  });

  it('page script does not move the current change after the Commit message button', () => {
    const html = renderOverviewHtml(buildOverviewModel(false, []), 'n', 'c');
    expect(html).toContain("d.action !== 'generateCommitMessage'");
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
