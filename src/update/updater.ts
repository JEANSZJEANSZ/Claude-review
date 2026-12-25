// Checks metadata.json on the release site for a newer Claude Reviewer and offers to install it.
// The download is checked against the sha256 in metadata.json before anything is installed. Only https is used.
// A copy from an extension store (`claudeReviewStore` in its package.json) does none of this: the store updates it.
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { checkDownload, checkSha256, pickRelease, type Release } from './release';

const MAX_JSON = 1024 * 1024;
const MAX_VSIX = 100 * 1024 * 1024;
const FIRST_CHECK_MS = 5000;
const FOCUS_RECHECK_MS = 5 * 60 * 1000;
const SKIPPED_KEY = 'update.skipped';

type Mode = 'notify' | 'auto' | 'off';

/** GET an https address into memory, following up to 3 https redirects, refusing more than `limit` bytes. */
function get(address: string, timeoutMs: number, limit: number, redirects = 3): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(address);
    } catch {
      return reject(new Error(`not a valid address: ${address}`));
    }
    if (target.protocol !== 'https:') return reject(new Error('only https update addresses are allowed'));
    const req = https.get(target, { headers: { 'Cache-Control': 'no-cache' } }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(get(new URL(res.headers.location, target).toString(), timeoutMs, limit, redirects - 1));
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error(`${target.host} answered ${status}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > limit) req.destroy(new Error('the download is larger than allowed'));
        else chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

export class Updater implements vscode.Disposable {
  private busy = false;
  private lastCheck = 0;
  /** Version already offered in this window, so a dismissed prompt does not come back every check. */
  private announced = '';
  private readonly disposables: vscode.Disposable[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private first: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly out: vscode.OutputChannel,
  ) {}

  private fromStore(): boolean {
    return this.ctx.extension.packageJSON.claudeReviewStore === true;
  }

  private settings(): { mode: Mode; url: string; minutes: number } {
    const c = vscode.workspace.getConfiguration('claudeReview.update');
    const mode = c.get<string>('mode', 'notify');
    return {
      mode: mode === 'auto' || mode === 'off' ? mode : 'notify',
      url: (c.get<string>('url') ?? '').trim(),
      minutes: Math.max(5, Number(c.get<number>('intervalMinutes')) || 30),
    };
  }

  /** Background checks: 5 s after start, every interval, and on returning to the window after 5 minutes. */
  start(): void {
    if (this.fromStore()) return;
    this.first = setTimeout(() => void this.check(), FIRST_CHECK_MS);
    this.timer = setInterval(() => void this.check(), this.settings().minutes * 60 * 1000);
    this.disposables.push(
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused && Date.now() - this.lastCheck > FOCUS_RECHECK_MS) void this.check();
      }),
    );
  }

  /** `manual`: from the command, so it says something even when there is nothing to do or the check fails. */
  async check(manual = false): Promise<void> {
    if (this.fromStore()) {
      // The extension's page in the Extensions view is where the editor shows and installs updates from its store.
      if (manual) await vscode.commands.executeCommand('extension.open', this.ctx.extension.id);
      return;
    }
    if (this.busy) return;
    this.lastCheck = Date.now();
    const { mode, url } = this.settings();
    if (mode === 'off' && !manual) return;
    if (!url) {
      if (manual) void vscode.window.showInformationMessage('Set claudeReview.update.url to the metadata.json address to check for updates.');
      return;
    }
    this.busy = true;
    try {
      const meta: unknown = JSON.parse((await get(url, 10000, MAX_JSON)).toString('utf8'));
      const current = String(this.ctx.extension.packageJSON.version);
      const release = pickRelease(meta, current, vscode.version, url);
      this.out.appendLine(`update check: have ${current}, site has ${JSON.stringify((meta as { version?: unknown } | null)?.version ?? '?').slice(0, 40)}${release ? ' (newer)' : ''}`);
      if (!release) {
        if (manual) void vscode.window.showInformationMessage(`Claude Reviewer ${current} is up to date.`);
        return;
      }
      if (!manual && !release.mandatory && this.ctx.globalState.get<string>(SKIPPED_KEY) === release.version) return;
      if (!manual && mode !== 'auto' && this.announced === release.version) return;
      this.announced = release.version;
      if (mode === 'auto' && !manual) return await this.install(release);
      await this.offer(release, current);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.out.appendLine(`update check failed: ${message}`);
      // Offline is normal; only speak up when the person asked.
      if (manual) void vscode.window.showWarningMessage(`Could not check for Claude Reviewer updates: ${message}`);
    } finally {
      this.busy = false;
    }
  }

  private async offer(release: Release, current: string): Promise<void> {
    const UPDATE = 'Update Now';
    const NOTES = "What's New";
    const SKIP = 'Skip This Version';
    const buttons = release.mandatory ? [UPDATE] : [UPDATE, NOTES, SKIP];
    const text = `Claude Reviewer ${release.version} is available (you have ${current}).${release.mandatory ? ' This update is required.' : ''}`;
    for (;;) {
      const choice = await vscode.window.showInformationMessage(text, ...buttons);
      if (choice === NOTES) {
        const doc = await vscode.workspace.openTextDocument({
          language: 'markdown',
          content: `# Claude Reviewer ${release.version}\n\n${release.notes || 'No release notes.'}\n`,
        });
        await vscode.window.showTextDocument(doc, { preview: true });
        continue;
      }
      if (choice === UPDATE) {
        // The person asked for this install, so a failure is shown even from a background check.
        try {
          await this.install(release);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          this.out.appendLine(`update install failed: ${message}`);
          void vscode.window.showWarningMessage(`Could not update Claude Reviewer: ${message}`);
        }
      } else if (choice === SKIP) await this.ctx.globalState.update(SKIPPED_KEY, release.version);
      return;
    }
  }

  private async download(release: Release): Promise<string> {
    checkSha256(release.sha256);
    const data = await get(release.url, 60000, MAX_VSIX);
    checkDownload(data, release.sha256);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-review-update-'));
    // A fixed name: nothing from the update site decides where the file is written.
    const file = path.join(folder, 'claude-review-update.vsix');
    fs.writeFileSync(file, data);
    return file;
  }

  private async install(release: Release): Promise<void> {
    const file = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Downloading Claude Reviewer ${release.version}` },
      () => this.download(release),
    );
    try {
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
    } finally {
      try {
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
      } catch {
        // Temp folder; the OS cleans it up.
      }
    }
    this.out.appendLine(`update installed: ${release.version}`);
    const RELOAD = 'Reload Window';
    const choice = await vscode.window.showInformationMessage(`Claude Reviewer ${release.version} is installed. Reload the window to use it.`, RELOAD);
    if (choice === RELOAD) void vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  dispose(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    for (const d of this.disposables) d.dispose();
  }
}

/** Starts background checks (installed copies only, never in development or tests) and registers the command. */
export function registerUpdater(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): void {
  const updater = new Updater(ctx, out);
  ctx.subscriptions.push(updater, vscode.commands.registerCommand('claudeReview.checkForUpdates', () => updater.check(true)));
  if (ctx.extensionMode === vscode.ExtensionMode.Production) updater.start();
}
