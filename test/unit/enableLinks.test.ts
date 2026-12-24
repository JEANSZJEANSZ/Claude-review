import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({
  commands: new Map<string, () => Promise<void>>(),
  errors: [] as string[],
  folders: [] as { name: string; uri: { fsPath: string; toString(): string } }[],
}));
vi.mock('vscode', () => ({
  commands: {
    registerCommand: (id: string, fn: () => Promise<void>) => (ui.commands.set(id, fn), { dispose() {} }),
    executeCommand: async () => {},
  },
  window: {
    showErrorMessage: async (m: string) => void ui.errors.push(m),
    showInformationMessage: async (m: string) => (m.startsWith('Write hook entries') ? 'Write' : undefined),
    showWarningMessage: async () => undefined,
    tabGroups: { all: [] },
  },
  workspace: {
    get workspaceFolders() {
      return ui.folders;
    },
    registerTextDocumentContentProvider: () => ({ dispose() {} }),
    onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
    getConfiguration: () => ({ get: (_: string, d: unknown) => d }),
  },
  extensions: { getExtension: () => ({ packageJSON: { version: '2.1.400' } }), all: [] },
  Uri: { file: (p: string) => p, from: (o: unknown) => o },
  TabInputTextDiff: class {},
}));

import { registerInstaller } from '../../src/install/installer';
import { mergeHooks, isEnabled, parseSettings } from '../../src/install/settings';
import { linkLeavingProject, removeHooksFromFile, settingsFilePath } from '../../src/install/settingsFile';

let tmp: string;
let project: string;
let outside: string;
const home = process.env.CLAUDE_REVIEW_HOME;
const subscriptions: { dispose(): void }[] = [];
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-enable-')));
  project = path.join(tmp, 'demo-workspace');
  outside = path.join(tmp, 'global');
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  process.env.CLAUDE_REVIEW_HOME = path.join(tmp, 'storage');
  ui.errors.length = 0;
});
afterEach(() => {
  subscriptions.splice(0).forEach((s) => s.dispose());
  if (home === undefined) delete process.env.CLAUDE_REVIEW_HOME;
  else process.env.CLAUDE_REVIEW_HOME = home;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

async function enable(dir: string): Promise<void> {
  ui.folders.splice(0, ui.folders.length, { name: 'demo-workspace', uri: { fsPath: dir, toString: () => dir } });
  const ctx = { extensionPath: path.join(tmp, 'ext'), subscriptions, globalState: { get: (_: string, d: unknown) => d, update: async () => {} } };
  registerInstaller(ctx as never, { appendLine() {} } as never);
  await ui.commands.get('claudeReview.enable')!();
}
const link = (target: string, at: string) => fs.symlinkSync(target, at, 'junction');

describe('Enable and links', () => {
  it('writes into a normal project', async () => {
    await enable(project);
    expect(isEnabled(parseSettings(fs.readFileSync(settingsFilePath(project), 'utf8')))).toBe(true);
    expect(ui.errors).toEqual([]);
  });
  it('refuses a .claude folder that leads outside the project', async () => {
    link(outside, path.join(project, '.claude'));
    await enable(project);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(ui.errors.join()).toContain('.claude is a link that leads outside this project');
  });
  it('works in a project that as a whole is opened through a link', async () => {
    const through = path.join(tmp, 'link');
    link(project, through);
    await enable(through);
    expect(fs.existsSync(settingsFilePath(project))).toBe(true);
    expect(ui.errors).toEqual([]);
  });
  it('allows a .claude link that stays inside the project', () => {
    fs.mkdirSync(path.join(project, 'config'));
    link(path.join(project, 'config'), path.join(project, '.claude'));
    expect(linkLeavingProject(project)).toBeUndefined();
  });
  it('refuses a link to nothing', () => {
    link(path.join(tmp, 'missing'), path.join(project, '.claude'));
    expect(linkLeavingProject(project)).toBe('.claude');
  });
  // A link to a file needs special rights on Windows.
  it.skipIf(process.platform === 'win32')('refuses a settings file that leads outside', () => {
    fs.mkdirSync(path.join(project, '.claude'));
    fs.symlinkSync(path.join(outside, 'settings.json'), settingsFilePath(project));
    expect(linkLeavingProject(project)).toBe('.claude/settings.local.json');
  });
  it('can still remove hooks that were written through such a link', async () => {
    const file = path.join(outside, 'settings.local.json');
    fs.writeFileSync(file, JSON.stringify(mergeHooks({ model: 'demo' }, path.join(tmp, 'ext', 'dist', 'hook.js'))));
    link(outside, path.join(project, '.claude'));
    expect(await removeHooksFromFile(settingsFilePath(project))).toBe('removed');
    expect(isEnabled(parseSettings(fs.readFileSync(file, 'utf8')))).toBe(false);
  });
});
