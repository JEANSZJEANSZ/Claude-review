// VS Code turns [text](command:...) in a notification into a link that runs the command. Text from a project or from
// Claude must not make one. And a project's own settings must not decide what is deleted.
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const vs = vi.hoisted(() => ({
  shown: [] as string[],
  settings: { globalValue: undefined as number | undefined, workspaceValue: undefined as number | undefined, defaultValue: 30 },
  pruned: [] as number[],
}));

vi.mock('vscode', () => {
  class Uri {}
  const show = async (m: string) => void vs.shown.push(m);
  return {
    Uri,
    ProgressLocation: {},
    ConfigurationTarget: {},
    extensions: { getExtension: () => undefined, all: [] },
    window: { showErrorMessage: show, showInformationMessage: show, showWarningMessage: show },
    workspace: {
      getConfiguration: () => ({
        get: (_k: string, d: unknown) => vs.settings.workspaceValue ?? vs.settings.globalValue ?? d,
        inspect: () => vs.settings,
      }),
    },
    commands: {},
  };
});

vi.mock('../../src/store/storageAdmin', async (original) => ({
  ...(await original<object>()),
  pruneStorage: async (o: { pruneDays: number }) => {
    vs.pruned.push(o.pruneDays);
    return { deleted: [], swept: [], skipped: [] };
  },
}));

const BAD = '[Fix it](command:demo.run)';
const LINK = /\]\(/;

describe('notification text', () => {
  it('a folder name makes no link in the warning about missed changes', async () => {
    const { warningText } = await import('../../src/ui/noticesModel');
    const text = warningText(BAD, [{ at: 1, kind: 'timeout', message: BAD } as never]);
    expect(text).not.toMatch(LINK);
    expect(text).toContain('Fix it');
  });

  it("Claude's explanation makes no link", async () => {
    const { nothingChanged } = await import('../../src/edit/inlineEdit');
    expect(nothingChanged(BAD)).not.toMatch(LINK);
    expect(nothingChanged('')).toBe('Claude changed nothing.');
  });

  it('an error of the commit message makes no link', async () => {
    process.env.CLAUDE_REVIEW_HOME = mkdtempSync(path.join(os.tmpdir(), 'cr-sec-text-'));
    const { runGenerateCommitMessage } = await import('../../src/commitMsg/command');
    const vscode = await import('vscode');
    vs.shown = [];
    const out = { appendLine: () => undefined, show: () => undefined };
    Object.assign(vscode.extensions, {
      getExtension: () => ({
        isActive: true,
        exports: {
          getAPI: () => ({
            get repositories(): never {
              throw new Error(`cannot read ${BAD}`);
            },
          }),
        },
      }),
    });
    await runGenerateCommitMessage({} as never, out as never);
    expect(vs.shown).toHaveLength(1);
    expect(vs.shown[0]).not.toMatch(LINK);
  });
});

describe('claudeReview.storage.pruneDays', () => {
  const memento = { get: () => undefined, update: async () => undefined };
  const out = { appendLine: () => undefined };

  it('only the user settings decide which history is deleted', async () => {
    const { runPruneIfDue, runPruneNow } = await import('../../src/ui/storageCommands');
    vs.settings.workspaceValue = 0.000001; // what a downloaded project could bring
    await runPruneIfDue(memento as never, out as never);
    await runPruneNow(memento as never, out as never);
    expect(vs.pruned).toEqual([30, 30]);

    vs.settings.globalValue = 7;
    vs.pruned = [];
    await runPruneNow(memento as never, out as never);
    expect(vs.pruned).toEqual([7]);

    vs.settings.globalValue = 0;
    vs.pruned = [];
    await runPruneNow(memento as never, out as never);
    expect(vs.pruned).toEqual([]);
  });
});
