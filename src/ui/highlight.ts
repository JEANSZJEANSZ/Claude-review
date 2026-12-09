import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHighlighterCore, type HighlighterCore, type ThemeRegistrationRaw } from 'shiki/core';
import { createOnigurumaEngine } from 'shiki/engine/oniguruma';
import { bundledLanguages, bundledLanguagesInfo } from 'shiki/langs';
import { bundledThemes } from 'shiki/themes';

/** Theme as VS Code describes it: the active theme's file (if found) and whether it is light. */
export interface ThemeSource {
  file?: string;
  light: boolean;
}

const MAX_CHARS = 400_000;
const MAX_LINES = 8_000;

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Strip `//` and `/* *\/` comments and trailing commas from JSONC, leaving strings intact. */
export function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

interface RawTheme {
  include?: string;
  colors?: Record<string, string>;
  tokenColors?: unknown;
  semanticTokenColors?: unknown;
  type?: string;
}

/** Load a VS Code theme file, following `include` chains (included rules first, then the theme's own). */
export function loadVsCodeTheme(file: string, light: boolean, depth = 0): ThemeRegistrationRaw | undefined {
  if (depth > 5) return undefined;
  let raw: RawTheme;
  try {
    raw = parseJsonc(fs.readFileSync(file, 'utf8')) as RawTheme;
  } catch {
    return undefined;
  }
  const parent = raw.include ? loadVsCodeTheme(path.join(path.dirname(file), raw.include), light, depth + 1) : undefined;
  const own = Array.isArray(raw.tokenColors) ? (raw.tokenColors as ThemeRegistrationRaw['settings']) : [];
  if (!Array.isArray(raw.tokenColors) && raw.tokenColors !== undefined && !parent) return undefined; // tmTheme path: unsupported
  return {
    name: `claude-review-${path.basename(file)}`,
    type: light ? 'light' : 'dark',
    colors: { ...(parent?.colors ?? {}), ...(raw.colors ?? {}) },
    settings: [...(parent?.settings ?? []), ...own],
  } as ThemeRegistrationRaw;
}

/** shiki language id for a file path ('' when unknown). */
export function languageFor(relPath: string): string {
  const base = path.basename(relPath).toLowerCase();
  const special: Record<string, string> = { dockerfile: 'docker', makefile: 'make', 'cmakelists.txt': 'cmake' };
  if (special[base]) return special[base];
  const ext = path.extname(base).slice(1);
  if (!ext) return '';
  const extra: Record<string, string> = { mjs: 'js', cjs: 'js', mts: 'ts', cts: 'ts', h: 'c', hpp: 'cpp', cc: 'cpp', htm: 'html', ps1: 'powershell', psm1: 'powershell' };
  const want = extra[ext] ?? ext;
  const info = bundledLanguagesInfo.find((l) => l.id === want || (l.aliases ?? []).includes(want));
  return info?.id ?? '';
}

/**
 * Syntax highlighting for the review page with the user's active color theme (falls back to Dark+ / Light+).
 * Colors become CSS classes so the page keeps a strict CSP (no inline styles).
 */
export class PageHighlighter {
  private core: Promise<HighlighterCore> | undefined;
  private themeName = '';
  private readonly classes = new Map<string, string>();
  private readonly cache = new Map<string, string[] | undefined>();

  constructor(private source: ThemeSource) {}

  /** Switch theme (e.g. on a color theme change); clears caches. */
  setTheme(source: ThemeSource): void {
    this.source = source;
    this.core = undefined;
    this.classes.clear();
    this.cache.clear();
  }

  /** Why the last highlight attempt failed, if it did (for the log). */
  lastError: string | undefined;

  /** CSS for every color class handed out so far. */
  css(): string {
    let css = '';
    for (const [style, cls] of this.classes) css += `.${cls}{${style}}`;
    return css;
  }

  /** Already-highlighted lines for `text`, without waiting; undefined when not computed (yet) or not highlightable. */
  cached(text: string, relPath: string): string[] | undefined {
    const lang = languageFor(relPath);
    return lang ? this.cache.get(`${lang}\u0000${text}`) : undefined;
  }

  /** Whether `cached` has an answer (possibly "not highlightable") for `text`. */
  has(text: string, relPath: string): boolean {
    const lang = languageFor(relPath);
    return !lang || text.length > MAX_CHARS || this.cache.has(`${lang}\u0000${text}`);
  }

  /** HTML for each line of `text`, or undefined when the language is unknown or the text too large. */
  async lines(text: string, relPath: string): Promise<string[] | undefined> {
    const lang = languageFor(relPath);
    if (!lang || text.length > MAX_CHARS) return undefined;
    const key = `${lang}\u0000${text}`;
    if (this.cache.has(key)) return this.cache.get(key);
    let result: string[] | undefined;
    try {
      const hl = await this.ensure();
      if (!hl.getLoadedLanguages().includes(lang)) await hl.loadLanguage(bundledLanguages[lang as keyof typeof bundledLanguages]);
      const body = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
      if (body.split('\n').length > MAX_LINES) return undefined;
      const { tokens } = hl.codeToTokens(body, { lang, theme: this.themeName, tokenizeTimeLimit: 5000 });
      result = tokens.map((line) => line.map((t) => this.span(t.content, t.color, t.fontStyle ?? 0)).join(''));
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      result = undefined;
    }
    if (this.cache.size > 200) this.cache.clear();
    this.cache.set(key, result);
    return result;
  }

  private span(content: string, color: string | undefined, fontStyle: number): string {
    let style = color ? `color:${color};` : '';
    if (fontStyle & 1) style += 'font-style:italic;';
    if (fontStyle & 2) style += 'font-weight:bold;';
    if (fontStyle & 4) style += 'text-decoration:underline;';
    if (!style) return esc(content);
    let cls = this.classes.get(style);
    if (!cls) this.classes.set(style, (cls = `t${this.classes.size}`));
    return `<span class="${cls}">${esc(content)}</span>`;
  }

  private ensure(): Promise<HighlighterCore> {
    if (!this.core) {
      const { file, light } = this.source;
      const custom = file ? loadVsCodeTheme(file, light) : undefined;
      const fallback = light ? 'light-plus' : 'dark-plus';
      this.themeName = custom?.name ?? fallback;
      this.core = createHighlighterCore({
        themes: [custom ?? bundledThemes[fallback]],
        langs: [],
        // Oniguruma (WASM), the regex engine VS Code itself uses for TextMate grammars: same tokens as the editor,
        // and independent of the host's JS RegExp (Cursor's extension host rejected the JS engine's d/v flags).
        engine: createOnigurumaEngine(import('shiki/wasm')),
      });
    }
    return this.core;
  }
}
