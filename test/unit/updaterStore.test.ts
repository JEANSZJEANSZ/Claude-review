import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const vs = vi.hoisted(() => ({
  requests: [] as string[],
  executed: [] as unknown[][],
  notes: [] as string[],
  settingsRead: 0,
  settings: {} as Record<string, unknown>,
  answers: [] as (string | undefined)[],
  meta: {} as unknown,
}));

vi.mock('node:https', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    get: (target: URL, _options: unknown, onResponse: (res: unknown) => void) => {
      vs.requests.push(target.toString());
      const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, resume() {} });
      queueMicrotask(() => {
        onResponse(res);
        res.emit('data', Buffer.from(target.pathname.endsWith('.json') ? JSON.stringify(vs.meta) : 'package bytes'));
        res.emit('end');
      });
      return Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
    },
  };
});

vi.mock('vscode', () => ({
  version: '1.95.0',
  ProgressLocation: { Notification: 15 },
  Uri: { file: (p: string) => ({ fsPath: p }) },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback?: unknown) => (vs.settingsRead++, key in vs.settings ? vs.settings[key] : fallback),
    }),
  },
  window: {
    onDidChangeWindowState: () => ({ dispose() {} }),
    withProgress: (_o: unknown, task: () => Promise<unknown>) => task(),
    showInformationMessage: async (message: string) => (vs.notes.push(message), vs.answers.shift()),
    showWarningMessage: async (message: string) => (vs.notes.push(message), vs.answers.shift()),
  },
  commands: { executeCommand: async (...args: unknown[]) => void vs.executed.push(args), registerCommand: () => ({ dispose() {} }) },
}));

import { Updater } from '../../src/update/updater';

function updater(packageJSON: Record<string, unknown>): Updater {
  const ctx = {
    extension: { id: 'demo.claude-review', packageJSON: { version: '0.8.0', ...packageJSON } },
    globalState: { get: () => undefined, update: async () => {} },
  };
  return new Updater(ctx as never, { appendLine() {} } as never);
}

beforeEach(() => {
  vs.requests.length = vs.executed.length = vs.notes.length = vs.answers.length = 0;
  vs.settingsRead = 0;
  vs.settings = { url: 'https://updates.example.invalid/metadata.json', mode: 'auto' };
  vs.meta = { version: '9.0.0', file: 'x.vsix', sha256: 'a'.repeat(64) };
});

describe('store package', () => {
  const store = { claudeReviewStore: true };

  it('never contacts the update site and never starts background checks', async () => {
    vi.useFakeTimers();
    try {
      const u = updater(store);
      u.start();
      await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
      await u.check();
      u.dispose();
    } finally {
      vi.useRealTimers();
    }
    expect(vs.requests).toEqual([]);
    expect(vs.executed).toEqual([]);
    expect(vs.settingsRead).toBe(0);
  });

  it('opens the page of the extension on Check for Updates', async () => {
    await updater(store).check(true);
    expect(vs.executed).toEqual([['extension.open', 'demo.claude-review']]);
    expect(vs.requests).toEqual([]);
    expect(vs.settingsRead).toBe(0);
  });
});

describe('package from the update site', () => {
  it('checks the update site', async () => {
    vs.meta = { version: '0.8.0' };
    await updater({}).check(true);
    expect(vs.requests).toEqual(['https://updates.example.invalid/metadata.json']);
  });

  it('refuses a release without a sha256 before downloading it', async () => {
    vs.settings.mode = 'notify';
    vs.meta = { version: '9.0.0', file: 'x.vsix' };
    vs.answers.push('Update Now');
    await updater({}).check(true);
    expect(vs.requests).toHaveLength(1);
    expect(vs.executed).toEqual([]);
    expect(vs.notes.at(-1)).toMatch(/no sha256/);
  });

  it('names the downloaded file without the version', async () => {
    vs.meta = { version: '9.0.0', file: 'x.vsix', sha256: createHash('sha256').update('package bytes').digest('hex') };
    await updater({}).check();
    const [command, file] = vs.executed[0] as [string, { fsPath: string }];
    expect(command).toBe('workbench.extensions.installExtension');
    expect(basename(file.fsPath)).toBe('claude-review-update.vsix');
  });

  it('refuses a download that does not match', async () => {
    await updater({}).check();
    expect(vs.requests).toHaveLength(2);
    expect(vs.executed).toEqual([]);
  });
});
