import { promises as fsp, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The small part of the VS Code API that the History commands and documents use. */
const vs = vi.hoisted(() => ({
  commands: new Map<string, (...a: unknown[]) => Promise<void>>(),
  asked: [] as { message: string; detail?: string; buttons: string[] }[],
  answers: [] as (string | undefined)[],
  notes: [] as string[],
  noteAnswers: [] as (string | undefined)[],
  executed: [] as unknown[][],
  picks: [] as ((items: { label: string }[]) => unknown)[],
  noChanges: false,
  progress: [] as string[],
}));
vi.mock('vscode', () => {
  class Uri {
    readonly path: string;
    constructor(
      readonly scheme: string,
      uriPath: string,
      readonly query = '',
    ) {
      // Not a parameter named "path": the mock hoisting would take it for the import.
      this.path = uriPath;
    }
    static from(o: { scheme: string; path: string; query?: string }) {
      return new Uri(o.scheme, o.path, o.query);
    }
    static file(p: string) {
      return new Uri('file', p.replace(/\\/g, '/'));
    }
    static joinPath(base: Uri, ...parts: string[]) {
      return new Uri(base.scheme, [base.path, ...parts].join('/'), base.query);
    }
    get fsPath() {
      return this.path;
    }
    toString() {
      return `${this.scheme}:${this.path}?${this.query}`;
    }
  }
  const note = async (message: string) => {
    vs.notes.push(message);
    return vs.noteAnswers.shift();
  };
  return {
    Uri,
    ProgressLocation: { Notification: 15 },
    window: {
      withProgress: (o: { title: string }, task: () => Promise<void>) => (vs.progress.push(o.title), task()),
      showInformationMessage: note,
      showErrorMessage: note,
      showWarningMessage: async (message: string, options?: { modal?: boolean; detail?: string }, ...buttons: string[]) => {
        if (!options?.modal) return note(message);
        vs.asked.push({ message, detail: options.detail, buttons });
        return vs.answers.shift();
      },
      showQuickPick: async (items: { label: string }[]) => vs.picks.shift()?.(items),
    },
    commands: {
      registerCommand: (id: string, fn: (...a: unknown[]) => Promise<void>) => (vs.commands.set(id, fn), { dispose() {} }),
      executeCommand: async (id: string, ...args: unknown[]) => {
        if (id === 'vscode.changes' && vs.noChanges) throw new Error("command 'vscode.changes' not found");
        vs.executed.push([id, ...args]);
      },
    },
  };
});

import * as vscode from 'vscode';
import { copyPath, historyDir, turnPath } from '../../src/shared/history';
import { storageDirFor } from '../../src/shared/paths';
import { sha256 } from '../../src/shared/record';
import type { RestorePlan, RestoreResult } from '../../src/store/restore';
import { CheckpointProvider, historyUri } from '../../src/ui/checkpointProvider';
import { registerHistoryCommands } from '../../src/ui/historyCommands';
import { RESTORE_ALL, SKIP_EDITED, UNDO_RESTORE } from '../../src/ui/historyText';

const ID = '1700000000000-abcdef01';
const UNDO_ID = '1800000000000-restore0';
const plan = (o: Partial<RestorePlan> = {}): RestorePlan => ({
  turnId: ID,
  files: [{ relPath: 'a.ts', action: 'write', edited: false }],
  same: 0,
  blocked: [],
  incomplete: false,
  turns: 1,
  otherChats: 0,
  ...o,
});

const entry = (turnId: string, files: string[] = ['a.ts'], o: Record<string, unknown> = {}) => ({
  record: { version: 1, turnId, kind: turnId.endsWith('restore0') ? 'restore' : 'turn', startedAt: Number(turnId.slice(0, 13)), prompt: 'Add it', sessionId: 's', ...o },
  files: files.map((relPath) => ({ relPath, status: 'modified' })),
  unreadable: 0,
});

interface Fake {
  folder: { name: string; uri: vscode.Uri };
  store: { running: boolean; previewRestore: ReturnType<typeof vi.fn>; restore: ReturnType<typeof vi.fn> };
  entries: ReturnType<typeof entry>[];
}

const fake = (name: string, o: { plan?: Partial<RestorePlan>; result?: Partial<RestoreResult> } = {}): Fake => ({
  folder: { name, uri: vscode.Uri.file(`/p/${name}`) },
  store: {
    running: false,
    previewRestore: vi.fn(async (turnId: string) => plan({ turnId, ...o.plan })),
    restore: vi.fn(async () => ({ restoreTurnId: UNDO_ID, restored: ['a.ts'], skipped: [], ...o.result })),
  },
  entries: [entry(ID)],
});

function register(...folders: Fake[]) {
  const of = (f: unknown) => folders.find((x) => x.folder === f)!;
  const set = { folders: () => folders.map((f) => f.folder), storeFor: (f: unknown) => of(f)?.store };
  const feed = {
    entries: (f: unknown) => of(f)?.entries ?? [],
    find: (ref: { folderKey: string; turnId: string }) => {
      const x = folders.find((f) => f.folder.uri.toString() === ref.folderKey);
      const e = x?.entries.find((y) => y.record.turnId === ref.turnId);
      return x && e && { folder: x.folder, entry: e };
    },
    reload: vi.fn(async () => undefined),
  };
  registerHistoryCommands({ subscriptions: [] } as never, set as never, feed as never, { appendLine: () => undefined } as never);
  return { feed };
}

const ref = (f: Fake, turnId = ID) => ({ folderKey: f.folder.uri.toString(), turnId });
const restore = (arg?: unknown) => vs.commands.get('claudeReview.restoreCheckpoint')!(arg);
const show = (arg?: unknown) => vs.commands.get('claudeReview.showCheckpoint')!(arg);
/** The notification's button is handled after the command returned. */
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  vs.commands.clear();
  for (const list of [vs.asked, vs.answers, vs.notes, vs.noteAnswers, vs.executed, vs.picks, vs.progress]) list.length = 0;
  vs.noChanges = false;
});

describe('restore', () => {
  it('asks, restores and reports', async () => {
    const app = fake('app');
    const { feed } = register(app);
    vs.answers.push(RESTORE_ALL);
    await restore(ref(app));
    expect(vs.asked[0].message).toBe('Restore 1 file to before "Add it"?');
    expect(app.store.restore).toHaveBeenCalledWith(expect.objectContaining({ turnId: ID }), { skipEdited: false, at: expect.any(Number) });
    expect(feed.reload).toHaveBeenCalled();
    expect(vs.notes).toEqual(['Restored 1 file.']);
  });

  it('reads the history again first, so that a folder whose turn just ended is not left out', async () => {
    const app = fake('app');
    const api = fake('api');
    api.entries = [];
    const { feed } = register(app, api);
    feed.reload.mockImplementationOnce(async () => void (api.entries = [entry(ID)]));
    vs.answers.push(RESTORE_ALL);
    await restore(ref(app));
    expect(api.store.restore).toHaveBeenCalled();
  });

  it('takes a tree element id', async () => {
    const app = fake('app');
    register(app);
    vs.answers.push(RESTORE_ALL);
    await restore(['H', app.folder.uri.toString(), ID].join('\u0001'));
    expect(app.store.restore).toHaveBeenCalled();
  });

  it('changes nothing when the question is closed', async () => {
    const app = fake('app');
    register(app);
    await restore(ref(app));
    expect(app.store.restore).not.toHaveBeenCalled();
  });

  it('passes the choice to skip edited files', async () => {
    const app = fake('app', {
      plan: { files: [{ relPath: 'a.ts', action: 'write', edited: true }, { relPath: 'b.ts', action: 'write', edited: false }] },
    });
    register(app);
    vs.answers.push(SKIP_EDITED);
    await restore(ref(app));
    expect(app.store.restore.mock.calls[0][1]).toEqual({ skipEdited: true, at: expect.any(Number) });
  });

  it('is refused while Claude runs', async () => {
    const app = fake('app');
    app.store.running = true;
    register(app);
    await restore(ref(app));
    expect(vs.notes).toEqual(['Claude is still working — wait until it finishes.']);
    expect(vs.asked).toEqual([]);
  });

  it('shows a message when there is nothing to restore', async () => {
    const app = fake('app', { plan: { files: [], same: 1 } });
    register(app);
    await restore(ref(app));
    expect(vs.asked).toEqual([]);
    expect(vs.notes[0]).toContain('Nothing to restore');
  });

  it('asks which prompt without an argument, one line for a prompt of two folders', async () => {
    const app = fake('app');
    const api = fake('api');
    api.entries = [entry(ID), entry('1600000000000-abcdef01', ['a.ts'], { prompt: 'Older' })];
    register(app, api);
    let labels: string[] = [];
    vs.picks.push((items) => ((labels = items.map((i) => i.label)), items[0]));
    vs.answers.push(RESTORE_ALL);
    await restore();
    expect(labels).toEqual(['Add it', 'Older']);
    expect(vs.asked).toHaveLength(1);
    expect(app.store.restore).toHaveBeenCalled();
    expect(api.store.restore).toHaveBeenCalled();
    // The same moment, so that the entries of both folders get one id.
    expect(app.store.restore.mock.calls[0][1].at).toBe(api.store.restore.mock.calls[0][1].at);
  });

  it('goes on with the other folders when one fails', async () => {
    const app = fake('app');
    const api = fake('api');
    app.store.restore.mockRejectedValue(new Error('boom'));
    register(app, api);
    vs.answers.push(RESTORE_ALL);
    await restore(ref(app));
    expect(api.store.restore).toHaveBeenCalled();
    expect(vs.notes[0]).toContain('The folder app could not be restored: boom.');
  });

  it('says so when the preview fails', async () => {
    const app = fake('app');
    app.store.previewRestore.mockRejectedValue(new Error('gone'));
    register(app);
    await restore(ref(app));
    expect(vs.notes[0]).toContain('gone');
    expect(app.store.restore).not.toHaveBeenCalled();
  });
});

describe('undo restore', () => {
  it('undoes every folder without a second question', async () => {
    const app = fake('app');
    const api = fake('api');
    register(app, api);
    vs.answers.push(RESTORE_ALL);
    vs.noteAnswers.push(UNDO_RESTORE);
    await restore(ref(app));
    await settle();
    expect(vs.asked).toHaveLength(1);
    for (const f of [app, api]) {
      expect(f.store.previewRestore).toHaveBeenLastCalledWith(UNDO_ID);
      expect(f.store.restore).toHaveBeenLastCalledWith(expect.objectContaining({ turnId: UNDO_ID }), { skipEdited: false, at: expect.any(Number) });
    }
  });

  it('asks again when a restored file was edited since', async () => {
    const app = fake('app');
    app.store.previewRestore.mockImplementation(async (turnId: string) =>
      plan({ turnId, files: [{ relPath: 'a.ts', action: 'write', edited: turnId === UNDO_ID }] }),
    );
    register(app);
    vs.answers.push(RESTORE_ALL, undefined);
    vs.noteAnswers.push(UNDO_RESTORE);
    await restore(ref(app));
    await settle();
    expect(vs.asked).toHaveLength(2);
    expect(vs.asked[1].message).toContain('Undo the restore');
    expect(app.store.restore).toHaveBeenCalledTimes(1);
  });

  it('asks again when a prompt ran after the restore', async () => {
    const app = fake('app');
    register(app);
    app.store.restore.mockImplementation(async () => {
      app.entries.unshift(entry('1900000000000-abcdef01'));
      return { restoreTurnId: UNDO_ID, restored: ['a.ts'], skipped: [] };
    });
    vs.answers.push(RESTORE_ALL, undefined);
    vs.noteAnswers.push(UNDO_RESTORE);
    await restore(ref(app));
    await settle();
    expect(vs.asked).toHaveLength(2);
    expect(app.store.restore).toHaveBeenCalledTimes(1);
  });
});

describe('undo restore with nothing to change in the files', () => {
  const unchanged = (o: Partial<RestorePlan> = {}) => {
    const app = fake('app', { plan: { files: [], same: 1, turns: 0, ...o }, result: { restoreTurnId: undefined, restored: [] } });
    app.entries = [entry(UNDO_ID)];
    register(app);
    return app;
  };

  it('still gives the review back, and says so', async () => {
    const app = unchanged();
    await restore(ref(app, UNDO_ID));
    expect(app.store.restore).toHaveBeenCalledWith(expect.objectContaining({ turnId: UNDO_ID }), expect.anything());
    expect(vs.asked).toEqual([]);
    expect(vs.notes).toEqual(['The files already are as they were before the restore. Changes that were waiting for review then are listed again.']);
  });

  it('keeps naming what is blocked', async () => {
    const app = unchanged({ blocked: [{ relPath: 'b.ts', reason: 'unreadable' }] });
    await restore(ref(app, UNDO_ID));
    expect(vs.notes[0]).toContain('because its saved copy cannot be used: b.ts.');
    expect(vs.notes[0]).toContain('listed again');
  });

  it('does not claim it when the store refused', async () => {
    const app = unchanged();
    app.store.restore.mockRejectedValue(new Error('boom'));
    await restore(ref(app, UNDO_ID));
    expect(vs.notes[0]).toContain('boom');
    expect(vs.notes[0]).not.toContain('listed again');
  });

  it('does not restore for a prompt whose files are unchanged', async () => {
    const app = fake('app', { plan: { files: [], same: 1 } });
    register(app);
    await restore(ref(app));
    expect(app.store.restore).not.toHaveBeenCalled();
  });
});

describe('show changes', () => {
  let tmp: string;
  let prevHome: string | undefined;
  let app: Fake;

  const copy = (turnId: string, relPath: string, content: string | Buffer, existed = true) => {
    const file = copyPath(storageDirFor(app.folder.uri.fsPath), turnId, relPath);
    mkdirSync(nodePath.dirname(file), { recursive: true });
    const binary = Buffer.isBuffer(content);
    writeFileSync(
      file,
      JSON.stringify({ version: 1, relPath, existed, isBinary: binary, encoding: binary ? 'base64' : 'utf8', content: binary ? content.toString('base64') : content, capturedAt: new Date(Number(turnId.slice(0, 13))).toISOString() }),
    );
    writeFileSync(turnPath(storageDirFor(app.folder.uri.fsPath), turnId), JSON.stringify({ version: 1, turnId, kind: 'turn', startedAt: Number(turnId.slice(0, 13)), prompt: 'p' }));
  };
  const text = (uri: unknown) => new CheckpointProvider({ folders: () => [app.folder] } as never).provideTextDocumentContent(uri as vscode.Uri);

  beforeEach(async () => {
    tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'cr-hist-'));
    prevHome = process.env.CLAUDE_REVIEW_HOME;
    process.env.CLAUDE_REVIEW_HOME = nodePath.join(tmp, 'home');
    app = fake('app');
    app.folder = { name: 'app', uri: vscode.Uri.file(nodePath.join(tmp, 'proj')) };
    mkdirSync(app.folder.uri.fsPath, { recursive: true });
  });
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.CLAUDE_REVIEW_HOME;
    else process.env.CLAUDE_REVIEW_HOME = prevHome;
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it('opens the multi-file diff with added, deleted and changed files', async () => {
    app.entries = [entry(ID, ['a.ts', 'gone.ts', 'new.ts'])];
    copy(ID, 'a.ts', 'old');
    copy(ID, 'gone.ts', 'bye');
    copy(ID, 'new.ts', '', false);
    writeFileSync(nodePath.join(app.folder.uri.fsPath, 'a.ts'), 'now');
    writeFileSync(nodePath.join(app.folder.uri.fsPath, 'new.ts'), 'hi');
    register(app);
    await show(ref(app));
    const [id, title, list] = vs.executed[0] as [string, string, (vscode.Uri | undefined)[][]];
    expect([id, title]).toEqual(['vscode.changes', 'Changes of "Add it"']);
    expect(list.map((r) => r.map((u) => u?.scheme))).toEqual([
      ['file', 'claude-review-history', 'file'],
      ['file', 'claude-review-history', undefined],
      ['file', undefined, 'file'],
    ]);
    expect(await text(list[0][1])).toBe('old');
  });

  it('takes the after side from the next copy, also UTF-16', async () => {
    copy(ID, 'a.ts', 'one');
    copy('1700000001000-abcdef01', 'a.ts', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('two', 'utf16le')]));
    register(app);
    await show(ref(app));
    const list = vs.executed[0][2] as vscode.Uri[][];
    expect(list[0][2].scheme).toBe('claude-review-history');
    expect(await text(list[0][2])).toBe('two');
  });

  const historyListings = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter((c) => c[0] === historyDir(storageDirFor(app.folder.uri.fsPath))).length;

  it('lists the history once, and the documents not at all', async () => {
    app.entries = [entry(ID, ['a.ts', 'b.ts'])];
    for (const f of ['a.ts', 'b.ts']) {
      copy(ID, f, 'one');
      copy('1700000001000-abcdef01', f, 'two');
    }
    register(app);
    const spy = vi.spyOn(fsp, 'readdir');
    try {
      await show(ref(app));
      expect(historyListings(spy)).toBe(1);
      const list = vs.executed[0][2] as vscode.Uri[][];
      expect(await text(list[0][2])).toBe('two');
      expect(await text(list[1][2])).toBe('two');
      expect(historyListings(spy)).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(vs.progress).toEqual([]);
  });

  it('shows progress when it takes a while', async () => {
    copy(ID, 'a.ts', 'one');
    register(app);
    const real = fsp.readdir.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fsp, 'readdir').mockImplementation((async (...a: unknown[]) => {
      await new Promise((r) => setTimeout(r, 700));
      return real(...a);
    }) as never);
    try {
      await show(ref(app));
    } finally {
      spy.mockRestore();
    }
    expect(vs.progress).toEqual(['Claude Reviewer: reading the changes…']);
  });

  it('a file that is now a folder does not stop the others', async () => {
    app.entries = [entry(ID, ['a.ts', 'b.ts'])];
    copy(ID, 'a.ts', 'old');
    copy(ID, 'b.ts', 'old');
    mkdirSync(nodePath.join(app.folder.uri.fsPath, 'a.ts'));
    writeFileSync(nodePath.join(app.folder.uri.fsPath, 'b.ts'), 'now');
    register(app);
    await show(ref(app));
    expect((vs.executed[0][2] as unknown[]).length).toBe(1);
    expect(vs.notes).toEqual(['Not shown: a.ts (it is a folder now).']);
  });

  it('says when the view also contains later edits', async () => {
    const after = (content: string) => ({ before: sha256('old'), after: sha256(content) });
    app.entries = [entry(ID, ['same.ts', 'mine.ts', 'gone.ts'], { files: { 'same.ts': after('now'), 'mine.ts': after('now'), 'gone.ts': after('now') } })];
    for (const f of ['same.ts', 'mine.ts', 'gone.ts']) copy(ID, f, 'old');
    writeFileSync(nodePath.join(app.folder.uri.fsPath, 'same.ts'), 'now');
    writeFileSync(nodePath.join(app.folder.uri.fsPath, 'mine.ts'), 'now and mine');
    register(app);
    await show(ref(app));
    expect(vs.notes).toEqual(['This view also contains later edits to: mine.ts, gone.ts.']);
  });

  it('says which files cannot be shown', async () => {
    app.entries = [entry(ID, ['bin', 'lost'])];
    copy(ID, 'bin', Buffer.from([0, 1, 2]));
    register(app);
    await show(ref(app));
    expect(vs.executed).toEqual([]);
    expect(vs.notes[0]).toBe('Not shown: bin (not a text file), lost (its saved copy is missing or damaged).');
  });

  it('a document of a missing copy is an error, never an empty file', async () => {
    register(app);
    await expect(text(historyUri(app.folder as never, ID, 'a.ts', 'before'))).rejects.toThrow('missing or damaged');
    expect(await text(historyUri(app.folder as never, ID, 'a.ts', 'empty'))).toBe('');
  });

  it('opens one diff from a list when the multi-file diff is missing', async () => {
    vs.noChanges = true;
    copy(ID, 'a.ts', 'old');
    writeFileSync(nodePath.join(app.folder.uri.fsPath, 'a.ts'), 'now');
    register(app);
    vs.picks.push((items) => items[0]);
    await show(ref(app));
    expect(vs.executed[0][0]).toBe('vscode.diff');
  });
});
