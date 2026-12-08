import { describe, expect, it } from 'vitest';
import type { PendingFile } from '../../src/shared/types';
import { buildOverviewModel, renderOverviewHtml } from '../../src/ui/overviewModel';

const hunk = (id: string, base: string[], cur: string[]) => ({ id, baseStart: 0, baseLines: base, curStart: 0, curLines: cur });
const file = (relPath: string, over: Partial<PendingFile> = {}): PendingFile => ({
  relPath,
  absPath: `/ws/${relPath}`,
  status: 'modified',
  isBinary: false,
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

  it('running disables buttons', () => {
    const html = renderOverviewHtml(buildOverviewModel(true, [entry(file('a.ts'))]), 'n', 'c');
    expect(html).toContain('Claude editing…');
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const b of buttons) expect(b).toContain('disabled');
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
