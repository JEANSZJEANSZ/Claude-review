// Names from a project must not break the Review tab, and its shortcuts must work on every keyboard.
import { describe, expect, it } from 'vitest';
import type { PendingFile } from '../../src/shared/types';
import { languageFor, PageHighlighter } from '../../src/ui/highlight';
import { buildOverviewModel, renderOverviewHtml } from '../../src/ui/overviewModel';

const file = (relPath: string, lines: string[]): PendingFile => ({
  relPath,
  absPath: `/ws/${relPath}`,
  status: 'modified',
  isBinary: false,
  kind: 'text',
  hunks: [{ id: 'h', baseStart: 0, baseLines: ['x\n'], curStart: 0, curLines: lines }],
});
const page = (f: PendingFile) =>
  renderOverviewHtml(buildOverviewModel(false, [{ folderKey: 'file:///ws', folderName: 'ws', file: f, baseText: 'x\n' }]), 'n', 'c');

describe('file names in the Review tab', () => {
  it('a name with replacement patterns stays as it is in the "open in editor" link', () => {
    const many = Array.from({ length: 500 }, (_, i) => `${i}\n`);
    for (const name of ['a$`b.ts', 'a$$b.ts', "a$'b.ts", 'a$&b.ts']) {
      const html = page(file(name, many));
      const link = /<a data-action="open" ([^>]*)>open in editor/.exec(html)?.[1];
      const escaped = name.replace(/&/g, '&amp;').replace(/'/g, '&#39;');
      expect(link).toBe(`data-folder="file:///ws" data-path="${escaped}"`);
    }
  });

  it('a file named like a built-in property has no language and breaks nothing', () => {
    const hl = new PageHighlighter({ light: false });
    for (const name of ['constructor', 'toString', '__proto__', 'a.constructor']) {
      expect(languageFor(name)).toBe('');
      expect(hl.has('text', name)).toBe(true);
      expect(hl.cached('text', name)).toBeUndefined();
    }
  });
});

/** Runs the page's own script against a page with one change; returns what a key press sends to the extension. */
function keyboard(): (event: Record<string, unknown>) => string | undefined {
  const script = /<script nonce="n">([\s\S]*)<\/script>/.exec(page(file('a.ts', ['y\n'])))![1];
  const sent: { type: string }[] = [];
  const listeners: Record<string, (e: unknown) => void> = {};
  const button = (action: string) => ({ disabled: false, dataset: { action, hunk: 'h' }, closest: () => null });
  const hunk = {
    classList: { toggle: () => undefined, contains: () => true },
    querySelector: (s: string) => button(/data-action="(\w+)"/.exec(s)?.[1] ?? ''),
    offsetHeight: 0,
    scrollIntoView: () => undefined,
  };
  const element = { offsetHeight: 0, sheet: { cssRules: [] } };
  const document = {
    querySelectorAll: (s: string) => (s === '.hunk' ? [hunk] : []),
    querySelector: () => null,
    getElementById: () => element,
    addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] = fn),
    documentElement: { style: { setProperty: () => undefined } },
  };
  const window = { addEventListener: () => undefined, innerHeight: 600 };
  const api = () => ({ postMessage: (m: { type: string }) => sent.push(m), getState: () => undefined, setState: () => undefined });
  new Function('document', 'window', 'acquireVsCodeApi', script)(document, window, api);
  return (event) => {
    sent.length = 0;
    listeners.keydown({ ctrlKey: true, altKey: true, shiftKey: false, preventDefault: () => undefined, ...event });
    return sent[0]?.type;
  };
}

describe('shortcuts of the Review tab', () => {
  const press = keyboard();

  it('works where Option or another alphabet changes the typed character', () => {
    expect(press({ key: '¥', code: 'KeyY' })).toBe('keepHunk'); // macOS, Option+Y
    expect(press({ key: 'Dead', code: 'KeyN' })).toBe('undoHunk'); // macOS, Option+N
    expect(press({ key: 'н', code: 'KeyY' })).toBe('keepHunk'); // Cyrillic
  });

  it('follows the letter on the key where the layout moves it', () => {
    expect(press({ key: 'y', code: 'KeyZ' })).toBe('keepHunk'); // German: Y sits where Z is in the US layout
    expect(press({ key: 'z', code: 'KeyY' })).toBeUndefined();
    expect(press({ key: 'n', code: 'KeyB' })).toBe('undoHunk');
  });

  it('needs Ctrl and Alt without Shift', () => {
    expect(press({ key: 'y', code: 'KeyY', ctrlKey: false })).toBeUndefined();
    expect(press({ key: 'y', code: 'KeyY', shiftKey: true })).toBeUndefined();
  });
});
