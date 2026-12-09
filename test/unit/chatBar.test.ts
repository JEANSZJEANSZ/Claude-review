import { describe, expect, it } from 'vitest';
import { buildChatBarModel, renderChatBarBody, renderChatBarHtml } from '../../src/ui/chatBarModel';

const hunk = (base: string[], cur: string[]) => ({ id: 'h', baseStart: 1, baseLines: base, curStart: 1, curLines: cur });

describe('chat bar', () => {
  const model = buildChatBarModel(false, [
    { folderKey: 'file:///w', file: { relPath: 'src/donut.py', status: 'modified', hunks: [hunk(['a'], ['b', 'c']), hunk(['d'], [])] } },
    { folderKey: 'file:///w', file: { relPath: 'new.txt', status: 'added', hunks: [hunk([], ['x'])] } },
  ]);

  it('counts added and removed lines per file', () => {
    expect(model.files.map((f) => [f.relPath, f.added, f.removed])).toEqual([
      ['src/donut.py', 2, 2],
      ['new.txt', 1, 0],
    ]);
  });

  it('shows "N Files", Undo All / Keep All / Review and a row per file', () => {
    const html = renderChatBarBody(model);
    expect(html).toContain('2 Files');
    expect(html).toContain('data-a="rejectAll">Undo All');
    expect(html).toContain('data-a="acceptAll">Keep All');
    expect(html).toContain('data-a="review">Review');
    expect(html).toContain('<span class="name">donut.py</span><span class="dir">src</span>');
    expect(html).toContain('<span class="plus">+2</span><span class="minus">−2</span>');
    expect(html).toContain('<span class="st A">A</span>');
    expect(html).not.toContain('disabled');
  });

  it('one file says "1 File"; while Claude runs the actions are disabled but Review still works', () => {
    const one = buildChatBarModel(true, [{ folderKey: 'k', file: { relPath: 'a.txt', status: 'modified', hunks: [hunk(['a'], ['b'])] } }]);
    const html = renderChatBarBody(one);
    expect(html).toContain('1 File<');
    expect(html).toContain('Claude editing');
    expect(html).toMatch(/data-a="acceptAll" disabled/);
    expect(html).toContain('<button class="ghost" data-a="review">Review</button>');
  });

  it('escapes paths and sets a nonce CSP', () => {
    const m = buildChatBarModel(false, [{ folderKey: 'k', file: { relPath: 'a<b>"c.txt', status: 'modified', hunks: [hunk(['a'], ['b'])] } }]);
    expect(renderChatBarBody(m)).not.toContain('<b>');
    const html = renderChatBarHtml(m, 'N1', 'vscode-csp');
    expect(html).toContain("script-src 'nonce-N1'");
    expect(html).toContain('<script nonce="N1">');
  });

  it('empty model shows a quiet message', () => {
    expect(renderChatBarBody({ running: false, files: [] })).toContain('No pending Claude changes.');
  });
});
