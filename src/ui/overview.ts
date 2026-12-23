import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import * as path from 'node:path';
import { currentFromHunks } from './diffRows';
import type { PageHighlighter, ThemeSource } from './highlight';
import { highlightInTurn } from './highlightQueue';
import type { HistoryFeed } from './historyFeed';
import type { StoreSet } from './stores';
import { buildOverviewModel, renderOverviewHtml, renderOverviewParts, type OverviewKeys, type OverviewModel } from './overviewModel';

const CLOSE_DELAY_MS = 1500;
/** The user who opens the tab gets a message when its colors take longer than this. */
const PREPARE_NOTE_MS = 500;

type Sources = Map<string, { base: string; cur: string; relPath: string }>;

/** The tab is about to open: its code is being colored. */
interface Opening {
  background: boolean;
  /** The pending files or the theme changed meanwhile. */
  changed: boolean;
  done: Promise<void>;
}

const COMMANDS = new Map<string, string>([
  ['accept', 'claudeReview.acceptFile'],
  ['reject', 'claudeReview.rejectFile'],
  ['acceptAll', 'claudeReview.acceptAll'],
  ['rejectAll', 'claudeReview.rejectAll'],
  ['acceptBinaries', 'claudeReview.acceptBinaries'],
  ['rejectBinaries', 'claudeReview.rejectBinaries'],
]);

const HISTORY_COMMANDS = new Map<string, string>([
  ['restore', 'claudeReview.restoreCheckpoint'],
  ['showCheckpoint', 'claudeReview.showCheckpoint'],
]);

const HUNK_COMMANDS = new Map<string, string>([
  ['keepHunk', 'claudeReview.acceptHunk'],
  ['undoHunk', 'claudeReview.rejectHunk'],
]);

/**
 * The `Claude Review` editor tab: every pending change as a diff with Undo / Keep buttons, file actions and a
 * floating Undo All / Keep All bar, and the history of each folder. A view over the stores, no state of its own.
 */
export class OverviewPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private opening: Opening | undefined;
  private closeTimer: NodeJS.Timeout | undefined;
  private lastHtml = '';
  /** Parts key of the HTML the page was loaded from, and the latest parts (resent when a reloaded page is behind). */
  private loadedHtml = '';
  private lastParts: ReturnType<typeof renderOverviewParts> | undefined;
  private fullHtml: string | undefined;
  private nonce = '';
  private hadFiles = false;
  /** Folders whose History section the user has open: the tab stays open then. */
  private readonly openHistory = new Set<string>();
  private generation = 0;
  private highlighterLoaded = false;
  private highlighterInstance: PageHighlighter | undefined;
  private readonly subs: { dispose(): void }[];

  constructor(
    private readonly set: StoreSet,
    private readonly history: HistoryFeed,
    private readonly keys?: OverviewKeys,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    this.subs = [
      set.onDidChange(() => this.refresh()),
      this.history.onDidChange(() => this.refresh()),
      vscode.window.onDidChangeActiveColorTheme(() => {
        this.highlighterInstance?.setTheme(activeThemeSource());
        this.refresh();
      }),
    ];
  }

  /** Current HTML of the open tab (test hook); undefined when closed. */
  get html(): string | undefined {
    return this.panel ? this.fullHtml : undefined;
  }

  /** What the page last reported painting for its first highlighted token (test hook). */
  lastProbe: { cls: string; color: string; rules: number } | undefined;

  /** Where the page last went after one of its own actions (test hook). */
  lastStop: { kind: string; relPath: string; current: number } | undefined;

  /** Press a button on the page as a click would (test hook). */
  press(action: string, relPath: string): void {
    void this.panel?.webview.postMessage({ type: 'press', action, relPath });
  }

  get isOpen(): boolean {
    return this.panel !== undefined;
  }

  /**
   * Open the tab, or reveal and refresh it when already open. It always opens as a tab in the active editor group
   * (no split); `background` (auto-open on Stop) leaves keyboard focus where it was. A new tab opens when all its code
   * is colored; meanwhile Keep All and Undo All work from the other views.
   */
  show(background = false): void {
    if (this.panel) return this.open(background);
    if (this.opening) {
      if (background || !this.opening.background) return;
      this.opening.background = false; // now the user asks for it
      this.noteOpening(this.opening);
      return;
    }
    if (this.set.running || this.build().missing.length === 0) return this.open(background);
    const opening: Opening = { background, changed: false, done: Promise.resolve() };
    this.opening = opening;
    opening.done = this.prepare(opening)
      .catch((e) => this.log(`review tab: coloring failed: ${e instanceof Error ? e.message : String(e)}`))
      .then(() => {
        if (this.opening !== opening) return;
        this.opening = undefined;
        // Kept or undone meanwhile, or a new prompt runs (its own Stop opens the tab): nothing to pop up for.
        if (opening.background && (this.set.running || this.set.shown().length === 0)) return;
        this.open(opening.background);
      });
    this.noteOpening(opening);
  }

  /** Color all code of the page into the highlighter's cache; again for what changes meanwhile. Not while Claude runs. */
  private async prepare(opening: Opening): Promise<void> {
    do {
      opening.changed = false;
      if (this.set.running) return;
      const { missing } = this.build();
      if (missing.length === 0) return;
      const hl = this.highlighter!;
      const isCurrent = () => this.opening === opening && !opening.changed;
      await highlightInTurn(missing, (text, relPath) => hl.lines(text, relPath), isCurrent, () => this.set.busy);
    } while (this.opening === opening && opening.changed);
  }

  /** Say why no tab is there yet: in the status bar, and as a message for a user who waits for it. */
  private noteOpening(opening: Opening): void {
    const title = 'Claude Review: preparing the review page…';
    if (opening.background) {
      void vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, () => opening.done);
      return;
    }
    setTimeout(() => {
      if (this.opening === opening) void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, () => opening.done);
    }, PREPARE_NOTE_MS);
  }

  private open(background: boolean): void {
    if (this.panel) {
      this.panel.reveal(undefined, background);
    } else {
      const panel = vscode.window.createWebviewPanel(
        'claudeReview.overview',
        'Claude Review',
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: background },
        { enableScripts: true, retainContextWhenHidden: true },
      );
      this.panel = panel;
      this.lastHtml = '';
      this.loadedHtml = '';
      this.lastParts = undefined;
      this.fullHtml = undefined;
      this.lastProbe = undefined;
      this.lastStop = undefined;
      this.hadFiles = false;
      this.openHistory.clear();
      panel.webview.onDidReceiveMessage((m) => this.handle(m));
      panel.onDidDispose(() => {
        this.clearTimer();
        this.panel = undefined;
      });
    }
    this.refresh();
  }

  /** Handle a webview message (also the test entry point). */
  handle(msg: unknown): void {
    const m = msg as { type?: unknown; folderKey?: unknown; relPath?: unknown; hunkId?: unknown; turnId?: unknown; open?: unknown } | undefined;
    if (!m || typeof m.type !== 'string') return;
    if (m.type === 'probe') {
      const p = m as { cls?: unknown; color?: unknown; rules?: unknown };
      const probe = { cls: String(p.cls ?? ''), color: String(p.color ?? ''), rules: Number(p.rules) || 0 };
      const changed = JSON.stringify(probe) !== JSON.stringify(this.lastProbe);
      this.lastProbe = probe;
      if (changed) this.log(`review tab: first token class "${probe.cls}" painted ${probe.color || '(none)'}; ${probe.rules} color rules`);
      return;
    }
    if (m.type === 'stop') {
      const s = m as { kind?: unknown; relPath?: unknown; current?: unknown };
      this.lastStop = { kind: String(s.kind), relPath: String(s.relPath ?? ''), current: Number(s.current) };
      return;
    }
    if (m.type === 'ready') {
      // The page (re)loaded from its first HTML, e.g. after "Reload Webviews": bring it up to date.
      if (this.panel && this.lastParts && this.lastHtml !== this.loadedHtml) void this.panel.webview.postMessage({ type: 'render', ...this.lastParts });
      return;
    }
    if (m.type === 'history') {
      if (typeof m.folderKey !== 'string' || typeof m.open !== 'boolean') return;
      if (!m.open) this.openHistory.delete(m.folderKey);
      else {
        this.openHistory.add(m.folderKey);
        this.clearTimer();
      }
      return;
    }
    const historyCommand = HISTORY_COMMANDS.get(m.type);
    if (historyCommand) {
      if (typeof m.folderKey !== 'string' || typeof m.turnId !== 'string') return;
      void vscode.commands.executeCommand(historyCommand, { folderKey: m.folderKey, turnId: m.turnId });
      return;
    }
    const hunkCommand = HUNK_COMMANDS.get(m.type);
    if (hunkCommand) {
      if (typeof m.folderKey !== 'string' || typeof m.relPath !== 'string' || typeof m.hunkId !== 'string') return;
      void vscode.commands.executeCommand(hunkCommand, m.relPath, m.hunkId, m.folderKey);
      return;
    }
    const command = m.type === 'open' ? 'claudeReview.openFile' : COMMANDS.get(m.type);
    if (!command) return;
    if (m.type === 'acceptAll' || m.type === 'rejectAll') {
      void vscode.commands.executeCommand(command);
      return;
    }
    if (m.type === 'acceptBinaries' || m.type === 'rejectBinaries') {
      if (typeof m.folderKey === 'string') void vscode.commands.executeCommand(command, { folderKey: m.folderKey });
      return;
    }
    if (typeof m.folderKey !== 'string' || typeof m.relPath !== 'string') return;
    const arg = { relPath: m.relPath, folderKey: m.folderKey };
    if (m.type === 'open') void vscode.commands.executeCommand(command, { ...arg, viewColumn: this.diffColumn() });
    else void vscode.commands.executeCommand(command, arg);
  }

  /** Group for the inline diff: the review tab's own group, so it opens as another tab (no split). */
  private diffColumn(): vscode.ViewColumn {
    return this.panel?.viewColumn ?? vscode.ViewColumn.Active;
  }

  dispose(): void {
    for (const sub of this.subs) sub.dispose();
    this.clearTimer();
    const p = this.panel;
    this.panel = undefined;
    this.opening = undefined;
    p?.dispose();
  }

  /** The page's content now, with the colors that are ready, and the texts that still need them. */
  private build(): { model: OverviewModel; sources: Sources; missing: [string, string][] } {
    const sources = new Map() as Sources;
    const model = buildOverviewModel(
      this.set.running,
      this.set.pending().map((p) => {
        const folderKey = p.folder.uri.toString();
        const baseText = p.store.baselineText(p.file.relPath);
        if (baseText !== undefined && !p.file.isBinary) {
          sources.set(`${folderKey}\u0000${p.file.relPath}`, { base: baseText, cur: currentFromHunks(baseText, p.file.hunks), relPath: p.file.relPath });
        }
        return { folderKey, folderName: p.folder.name, file: p.file, baseText };
      }),
      this.set.showBinaryFiles,
      this.set.folders().map((f) => ({
        folderKey: f.uri.toString(),
        folderName: f.name,
        running: this.set.storeFor(f)?.running ?? false,
        entries: this.history.entries(f),
      })),
    );
    return { model, sources, missing: this.attachHighlights(model, sources) };
  }

  private refresh(): void {
    if (this.opening) this.opening.changed = true;
    const panel = this.panel;
    if (!panel) return;
    const { model, sources, missing } = this.build();
    // A section that is gone cannot be closed by the user any more.
    for (const key of this.openHistory) if (!model.history.some((h) => h.folderKey === key)) this.openHistory.delete(key);
    this.publish(model, panel);
    // Tokenizing is synchronous on the shared extension host: not while Claude is still editing. Stop refreshes.
    if (missing.length > 0 && !this.set.running) {
      // Highlight in the background, then re-render once (only if nothing newer was rendered meanwhile).
      const gen = ++this.generation;
      const hl = this.highlighter!;
      const isCurrent = () => gen === this.generation && this.panel === panel;
      void highlightInTurn(missing, (text, relPath) => hl.lines(text, relPath), isCurrent, () => this.set.busy).then((done) => {
        if (hl.lastError) {
          this.log(`review tab: highlighting failed: ${hl.lastError}`);
          hl.lastError = undefined;
        }
        if (!done) return;
        this.attachHighlights(model, sources);
        this.publish(model, panel);
      });
    } else this.generation++;
    if (model.fileCount > 0 || model.hiddenBinaryCount > 0) {
      this.hadFiles = true;
      this.clearTimer();
    } else if (this.openHistory.size > 0) {
      this.clearTimer();
    } else if (this.hadFiles && !this.closeTimer) {
      this.closeTimer = setTimeout(() => {
        this.closeTimer = undefined;
        this.panel?.dispose();
      }, CLOSE_DELAY_MS);
    }
  }

  /** The syntax highlighter, loaded from dist/highlight.js on first use; undefined if it cannot be loaded. */
  private get highlighter(): PageHighlighter | undefined {
    if (!this.highlighterLoaded) {
      this.highlighterLoaded = true;
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const mod = require(path.join(__dirname, 'highlight.js')) as typeof import('./highlight');
        const source = activeThemeSource();
        this.log(`review tab: highlighting with ${source.file ?? `the default ${source.light ? 'light' : 'dark'} theme (active theme file not found)`}`);
        this.highlighterInstance = new mod.PageHighlighter(source);
      } catch (e) {
        this.log(`review tab: highlighter failed to load, showing plain text: ${e instanceof Error ? e.message : String(e)}`);
        this.highlighterInstance = undefined; // plain text
      }
    }
    return this.highlighterInstance;
  }

  /** Put cached highlights on the model's rows; returns the texts that still need highlighting. */
  private attachHighlights(model: OverviewModel, sources: Sources): [string, string][] {
    const missing: [string, string][] = [];
    const hl = this.highlighter;
    if (!hl) return missing;
    for (const g of model.groups) {
      for (const r of [...g.rows, ...g.binaries]) {
        const src = sources.get(`${r.folderKey}\u0000${r.relPath}`);
        if (!src || r.diff.length === 0) continue;
        for (const text of [src.base, src.cur]) if (!hl.has(text, src.relPath)) missing.push([text, src.relPath]);
        r.hl = { base: hl.cached(src.base, src.relPath), cur: hl.cached(src.cur, src.relPath) };
      }
    }
    return missing;
  }

  private publish(model: OverviewModel, panel: vscode.WebviewPanel): void {
    const css = this.highlighter?.css() ?? '';
    const parts = renderOverviewParts(model, this.keys, css);
    const key = JSON.stringify(parts);
    if (key === this.lastHtml) return;
    if (!this.lastHtml) this.nonce = crypto.randomBytes(16).toString('base64');
    this.fullHtml = renderOverviewHtml(model, this.nonce, panel.webview.cspSource, this.keys, css);
    this.lastParts = parts;
    // First render sets the page; later ones patch it in place so scroll and the current change survive.
    if (!this.lastHtml) {
      panel.webview.html = this.fullHtml;
      this.loadedHtml = key;
    } else void panel.webview.postMessage({ type: 'render', ...parts });
    this.lastHtml = key;
  }

  private clearTimer(): void {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
  }
}

/** The active color theme's file (from the extension contributing it) and whether it is light. */
export function activeThemeSource(): ThemeSource {
  const kind = vscode.window.activeColorTheme.kind;
  const light = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
  const id = vscode.workspace.getConfiguration('workbench').get<string>('colorTheme');
  if (!id) return { light };
  for (const ext of vscode.extensions.all) {
    const themes = (ext.packageJSON?.contributes?.themes ?? []) as { id?: string; label?: string; path?: string }[];
    const t = themes.find((x) => (x.id ?? x.label) === id || x.label === id);
    if (t?.path) return { file: path.join(ext.extensionPath, t.path), light };
  }
  return { light };
}

/** Open the overview when Claude finishes a turn (running true -> false) with pending files. */
export function watchStop(set: StoreSet, panel: OverviewPanel): vscode.Disposable {
  let wasRunning = set.running;
  return set.onDidChange(() => {
    const running = set.running;
    const stopped = wasRunning && !running;
    wasRunning = running;
    if (!stopped || set.shown().length === 0) return;
    if (!vscode.workspace.getConfiguration('claudeReview').get<boolean>('openOverviewOnStop', true)) return;
    panel.show(true); // pop up visibly, but never take keyboard focus from what the user is doing
  });
}
