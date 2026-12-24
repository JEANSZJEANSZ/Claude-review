import * as crypto from 'node:crypto';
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

// codeToTokens is synchronous on the shared extension host: keep each call short.
const MAX_CHARS = 150_000;
const MAX_LINES = 8_000;
/** Lines this long (minified or generated code) are left plain instead of tokenized. */
const MAX_LINE_LENGTH = 1_000;
/** Per-line tokenizer budget in ms; past it the rest of the line stays plain. */
const LINE_TIME_LIMIT_MS = 500;
/** Cache budget in characters of highlighted HTML (least recently used entries go first). */
const CACHE_CHARS = 20_000_000;
/** Theme colors are copied into CSS: accept plain hex colors only. */
const HEX_COLOR = /^#[0-9a-f]{3,8}$/i;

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

/** Languages that are not in the package because of their license. The same list as in scripts/lib/leaveOut.mjs. */
export const LEFT_OUT: ReadonlySet<string> = new Set(['ada', 'gnuplot', 'nginx', 'racket']);

/** shiki language id for a file path ('' when unknown or left out). */
export function languageFor(relPath: string): string {
  const base = path.basename(relPath).toLowerCase();
  const special: Record<string, string> = { dockerfile: 'docker', makefile: 'make', 'cmakelists.txt': 'cmake' };
  if (Object.hasOwn(special, base)) return special[base]; // a file may be named `constructor`
  const ext = path.extname(base).slice(1);
  if (!ext) return '';
  const extra: Record<string, string> = { mjs: 'js', cjs: 'js', mts: 'ts', cts: 'ts', h: 'c', hpp: 'cpp', cc: 'cpp', htm: 'html', ps1: 'powershell', psm1: 'powershell' };
  const want = Object.hasOwn(extra, ext) ? extra[ext] : ext;
  const info = bundledLanguagesInfo.find((l) => l.id === want || (l.aliases ?? []).includes(want));
  return info && !LEFT_OUT.has(info.id) ? info.id : '';
}

/**
 * Syntax highlighting for the review page with the user's active color theme (falls back to Dark+ / Light+).
 * Colors become CSS classes so the page keeps a strict CSP (no inline styles).
 */
export class PageHighlighter {
  private core: Promise<{ hl: HighlighterCore; theme: string; warm: Set<string> }> | undefined;
  /** Bumped on every theme switch; a highlight started under an older epoch is dropped. */
  private epoch = 0;
  private readonly classes = new Map<string, string>();
  private readonly cache = new Map<string, { lines: string[] | undefined; size: number }>();
  private cacheChars = 0;

  constructor(private source: ThemeSource) {}

  /** Switch theme (e.g. on a color theme change); clears caches. */
  setTheme(source: ThemeSource): void {
    this.source = source;
    this.core = undefined;
    this.epoch++;
    this.classes.clear();
    this.cache.clear();
    this.cacheChars = 0;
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
    if (!lang || text.length > MAX_CHARS) return undefined;
    const key = cacheKey(lang, text);
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    this.cache.delete(key); // most recently used goes last
    this.cache.set(key, entry);
    return entry.lines;
  }

  /** Whether `cached` has an answer (possibly "not highlightable") for `text`. */
  has(text: string, relPath: string): boolean {
    const lang = languageFor(relPath);
    return !lang || text.length > MAX_CHARS || this.cache.has(cacheKey(lang, text));
  }

  /** HTML for each line of `text`, or undefined when the language is unknown or the text too large. */
  async lines(text: string, relPath: string): Promise<string[] | undefined> {
    const lang = languageFor(relPath);
    if (!lang || text.length > MAX_CHARS) return undefined;
    const key = cacheKey(lang, text);
    if (this.cache.has(key)) return this.cached(text, relPath);
    const epoch = this.epoch;
    // Only CRLF counts as one break: a lone CR stays inside its line, as in splitLinesKeepEnds (the diff rows).
    const body = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
    let result: string[] | undefined;
    if (body.split('\n').length <= MAX_LINES) {
      try {
        const core = await this.ensure();
        if (!core.hl.getLoadedLanguages().includes(lang)) await core.hl.loadLanguage(bundledLanguages[lang as keyof typeof bundledLanguages]);
        if (epoch !== this.epoch) return undefined; // the theme changed meanwhile: this core and its classes are gone
        const options = { lang, theme: core.theme, tokenizeMaxLineLength: MAX_LINE_LENGTH, tokenizeTimeLimit: LINE_TIME_LIMIT_MS };
        if (!core.warm.has(lang)) {
          // A grammar's first pass compiles its regexes (WASM) as it goes. Under load that can run past the per-line
          // limit and leave the rest of a line uncolored, so the first text of each language is tokenized twice.
          core.hl.codeToTokens(body, options);
          core.warm.add(lang);
        }
        const { tokens } = core.hl.codeToTokens(body, options);
        result = tokens.map((line) => line.map((t) => this.span(t.content, t.color, t.fontStyle ?? 0)).join(''));
      } catch (e) {
        if (epoch !== this.epoch) return undefined;
        this.lastError = e instanceof Error ? e.message : String(e);
        result = undefined;
      }
    }
    this.store(key, result);
    return result;
  }

  private store(key: string, lines: string[] | undefined): void {
    const size = key.length + (lines ?? []).reduce((n, l) => n + l.length, 0);
    const old = this.cache.get(key); // two refreshes can highlight the same text concurrently
    if (old) {
      this.cache.delete(key);
      this.cacheChars -= old.size;
    }
    this.cache.set(key, { lines, size });
    this.cacheChars += size;
    for (const [k, v] of this.cache) {
      if (this.cacheChars <= CACHE_CHARS || k === key) break;
      this.cache.delete(k);
      this.cacheChars -= v.size;
    }
  }

  private span(content: string, color: string | undefined, fontStyle: number): string {
    let style = color && HEX_COLOR.test(color) ? `color:${color};` : '';
    if (fontStyle & 1) style += 'font-style:italic;';
    if (fontStyle & 2) style += 'font-weight:bold;';
    if (fontStyle & 4) style += 'text-decoration:underline;';
    if (!style) return esc(content);
    let cls = this.classes.get(style);
    if (!cls) this.classes.set(style, (cls = `t${this.classes.size}`));
    return `<span class="${cls}">${esc(content)}</span>`;
  }

  private ensure(): Promise<{ hl: HighlighterCore; theme: string; warm: Set<string> }> {
    if (!this.core) {
      const { file, light } = this.source;
      const custom = file ? loadVsCodeTheme(file, light) : undefined;
      const fallback = light ? 'light-plus' : 'dark-plus';
      const theme = custom?.name ?? fallback;
      this.core = createHighlighterCore({
        themes: [custom ?? bundledThemes[fallback]],
        langs: [],
        // Oniguruma (WASM), the regex engine VS Code itself uses for TextMate grammars: same tokens as the editor,
        // and independent of the host's JS RegExp (Cursor's extension host rejected the JS engine's d/v flags).
        engine: createOnigurumaEngine(import('shiki/wasm')),
      }).then((hl) => ({ hl, theme, warm: new Set<string>() }));
    }
    return this.core;
  }
}

/** Cache key: a digest, so the cache does not hold a second copy of every file's text. */
function cacheKey(lang: string, text: string): string {
  return crypto.createHash('sha1').update(lang).update('\u0000').update(text).digest('base64');
}
