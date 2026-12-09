import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { currentFromHunks } from '../../src/ui/diffRows';
import { computeHunks } from '../../src/core/diff';
import { languageFor, loadVsCodeTheme, PageHighlighter, parseJsonc } from '../../src/ui/highlight';

describe('languageFor', () => {
  it('maps common extensions and special names', () => {
    expect(languageFor('src/a.ts')).toBe('typescript');
    expect(languageFor('donut.py')).toBe('python');
    expect(languageFor('x/Dockerfile')).toBe('docker');
    expect(languageFor('lib.mjs')).toBe('javascript');
    expect(languageFor('notes.unknownext')).toBe('');
    expect(languageFor('README')).toBe('');
  });
});

describe('parseJsonc', () => {
  it('drops comments and trailing commas but keeps strings', () => {
    expect(parseJsonc('{ // c\n "a": "http://x", /* b */ "b": [1,2,], }')).toEqual({ a: 'http://x', b: [1, 2] });
  });
});

describe('loadVsCodeTheme', () => {
  it('follows include chains: parent rules first, own colors win', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-theme-'));
    fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify({ colors: { 'editor.foreground': '#111111' }, tokenColors: [{ scope: 'comment', settings: { foreground: '#00ff00' } }] }));
    fs.writeFileSync(
      path.join(dir, 'child.json'),
      '{ "include": "./base.json", // comment\n "colors": { "editor.background": "#222222" }, "tokenColors": [{ "scope": "keyword", "settings": { "foreground": "#ff0000" } },], }',
    );
    const t = loadVsCodeTheme(path.join(dir, 'child.json'), false)!;
    expect(t.type).toBe('dark');
    expect(t.colors).toEqual({ 'editor.foreground': '#111111', 'editor.background': '#222222' });
    expect(t.settings.map((s) => s.scope)).toEqual(['comment', 'keyword']);
  });

  it('missing file gives undefined', () => {
    expect(loadVsCodeTheme(path.join(os.tmpdir(), 'nope-theme.json'), true)).toBeUndefined();
  });
});

describe('PageHighlighter', () => {
  it('highlights per line with CSS classes and caches the result', async () => {
    const hl = new PageHighlighter({ light: false });
    const text = 'const a = 1; // hi\nreturn <b>;\n';
    expect(hl.has(text, 'a.ts')).toBe(false);
    const lines = (await hl.lines(text, 'a.ts'))!;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/<span class="t\d+">const<\/span>/);
    expect(lines[1]).toContain('&lt;');
    expect(lines.join('')).not.toContain('<b>');
    expect(hl.css()).toMatch(/\.t0\{color:#[0-9A-Fa-f]{6}/);
    expect(hl.has(text, 'a.ts')).toBe(true);
    expect(hl.cached(text, 'a.ts')).toEqual(lines);
  });

  it('a lone CR stays inside its line, so lines match the diff rows', async () => {
    const hl = new PageHighlighter({ light: false });
    expect(await hl.lines('a\rb\nc\n', 'a.ts')).toHaveLength(2);
    expect(await hl.lines('a\r\nb\r\n', 'a.ts')).toHaveLength(2);
  });

  it('very long lines are left plain', async () => {
    const hl = new PageHighlighter({ light: false });
    const long = 'const a = 1; '.repeat(100);
    const lines = (await hl.lines(`const b = 2;\n${long}\n`, 'a.ts'))!;
    expect(lines[0]).toMatch(/<span class="t\d+">const<\/span>/);
    expect(lines[1]).toBe(long);
  });

  it('texts over the line cap are cached as not highlightable', async () => {
    const hl = new PageHighlighter({ light: false });
    const text = 'x\n'.repeat(9000);
    expect(await hl.lines(text, 'a.ts')).toBeUndefined();
    expect(hl.has(text, 'a.ts')).toBe(true);
  });

  it('a theme switch during highlighting drops the old result instead of caching it', async () => {
    const hl = new PageHighlighter({ light: false });
    const text = 'const a = 1;\n';
    const pending = hl.lines(text, 'a.ts');
    hl.setTheme({ light: true });
    expect(await pending).toBeUndefined();
    expect(hl.lastError).toBeUndefined();
    expect(hl.has(text, 'a.ts')).toBe(false);
    expect((await hl.lines(text, 'a.ts'))![0]).toMatch(/<span class="t\d+">const<\/span>/);
    expect(hl.has(text, 'a.ts')).toBe(true);
  });

  it('theme colors that are not plain hex never reach the CSS', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-theme-'));
    const file = path.join(dir, 'bad.json');
    fs.writeFileSync(file, JSON.stringify({ tokenColors: [{ scope: 'keyword', settings: { foreground: 'red}</style><b>' } }, { scope: 'comment', settings: { foreground: '#00ff00' } }] }));
    const hl = new PageHighlighter({ file, light: false });
    await hl.lines('const a = 1; // c\n', 'a.ts');
    expect(hl.css()).not.toMatch(/[<>]|red/);
    expect(hl.css()).toMatch(/^(\.t\d+\{[^{}]*\})+$/);
  });

  it('unknown language: nothing to highlight', async () => {
    const hl = new PageHighlighter({ light: true });
    expect(hl.has('x', 'a.zzz')).toBe(true);
    expect(await hl.lines('x', 'a.zzz')).toBeUndefined();
  });
});

describe('currentFromHunks', () => {
  it('rebuilds the current text from baseline and hunks', () => {
    const base = 'a\nb\nc\nd\n';
    const cur = 'a\nB\nc\nd\nE\n';
    expect(currentFromHunks(base, computeHunks(base, cur))).toBe(cur);
    expect(currentFromHunks('', computeHunks('', 'x\r\ny\r\n'))).toBe('x\r\ny\r\n');
  });
});
