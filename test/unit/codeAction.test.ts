import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The small part of the VS Code API that the light-bulb entry uses. */
const vs = vi.hoisted(() => ({
  commands: new Map<string, (...a: unknown[]) => Promise<void>>(),
  notes: [] as string[],
  provider: undefined as any,
  metadata: undefined as any,
  doc: undefined as any,
  edits: [] as any[],
}));
vi.mock('vscode', () => {
  class Position {
    constructor(
      readonly line: number,
      readonly character: number,
    ) {}
  }
  class Range {
    readonly start: Position;
    readonly end: Position;
    constructor(a: number, b: number, c: number, d: number) {
      this.start = new Position(a, b);
      this.end = new Position(c, d);
    }
  }
  class CodeAction {
    command: { command: string; arguments: unknown[] } | undefined;
    diagnostics: unknown;
    isPreferred: boolean | undefined;
    constructor(
      readonly title: string,
      readonly kind: string,
    ) {}
  }
  const note = async (m: string) => void vs.notes.push(m);
  return {
    Position,
    Range,
    CodeAction,
    CodeActionKind: { QuickFix: 'quickfix' },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    window: { showInformationMessage: note, showWarningMessage: note, showErrorMessage: note, activeTextEditor: undefined },
    workspace: {
      workspaceFolders: [{ name: 'demo-workspace', uri: 'demo' }],
      getWorkspaceFolder: (uri: any) => (uri.folder ? { name: uri.folder, uri: uri.folder === 'demo-workspace' ? 'demo' : 'other' } : undefined),
      asRelativePath: (uri: any) => uri.rel,
      openTextDocument: async () => vs.doc,
    },
    languages: {
      registerCodeActionsProvider: (_s: unknown, provider: unknown, metadata: unknown) => {
        vs.provider = provider;
        vs.metadata = metadata;
        return { dispose() {} };
      },
    },
    commands: {
      registerCommand: (id: string, fn: (...a: unknown[]) => Promise<void>) => {
        vs.commands.set(id, fn);
        return { dispose() {} };
      },
    },
  };
});
vi.mock('../../src/edit/command', () => ({ runInlineEdit: async (...a: unknown[]) => void vs.edits.push(a[2]) }));

import * as vscode from 'vscode';
import { registerFixWithClaude } from '../../src/edit/codeAction';

const set = {} as any;
const uri = { scheme: 'file', folder: 'demo-workspace', rel: 'src/demo.ts', fsPath: '/demo-workspace/src/demo.ts' };

const document = (lineCount: number, more: object = {}) => ({
  uri,
  lineCount,
  lineAt: (n: number) => ({ range: { end: new vscode.Position(n, 7) } }),
  ...more,
});

const diagnostic = (line: number, message: string, more: object = {}) => ({
  range: new vscode.Range(line, 0, line, 3),
  severity: 0,
  message,
  ...more,
});

const actions = (diagnostics: unknown[], doc: any = vs.doc) =>
  vs.provider.provideCodeActions(doc, new vscode.Range(0, 0, 0, 0), { diagnostics }) as any[];

const run = async (action: any) => vs.commands.get(action.command.command)!(...action.command.arguments);

beforeEach(() => {
  Object.assign(vs, { notes: [], edits: [] });
  vs.doc = document(100);
  registerFixWithClaude({ subscriptions: [] } as any, set, { appendLine() {} } as any);
});

describe('light bulb', () => {
  it('offers one entry for several errors and warnings, and not as preferred', () => {
    const got = actions([diagnostic(3, 'a'), diagnostic(4, 'b', { severity: 1 })]);
    expect(got.map((a) => a.title)).toEqual(['Fix with Claude']);
    expect(got.map((a) => a.kind)).toEqual(['quickfix']);
    expect(got.some((a) => a.isPreferred)).toBe(false);
    expect(vs.metadata.providedCodeActionKinds).toEqual(['quickfix']);
  });

  it('offers nothing for hints, other documents, or files outside an open folder', () => {
    expect(actions([diagnostic(3, 'a', { severity: 2 }), diagnostic(3, 'b', { severity: 3 })])).toEqual([]);
    expect(actions([diagnostic(3, 'a')], document(10, { uri: { ...uri, scheme: 'untitled' } }))).toEqual([]);
    expect(actions([diagnostic(3, 'a')], document(10, { uri: { ...uri, folder: undefined } }))).toEqual([]);
  });
});

describe('Fix with Claude', () => {
  it('selects the problem lines and 10 lines around them', async () => {
    await run(actions([diagnostic(30, 'late', { source: 'ts', code: { value: 2322 } }), diagnostic(28, 'early', { code: 'E1' })])[0]);
    const { range, instruction } = vs.edits[0];
    expect([range.start.line, range.start.character, range.end.line, range.end.character]).toEqual([18, 0, 40, 7]);
    expect(instruction).toContain('- Line 11 of the selected code (E1): early\n- Line 13 of the selected code (ts 2322): late');
  });

  it('leaves out problems too far below the first one, and cuts one that is too long', async () => {
    vs.doc = document(2000);
    await run(actions([diagnostic(30, 'first'), diagnostic(900, 'far away')])[0]);
    expect([vs.edits[0].range.start.line, vs.edits[0].range.end.line]).toEqual([20, 40]);
    expect(vs.edits[0].instruction).not.toContain('far away');
    await run(actions([diagnostic(30, 'long', { range: new vscode.Range(30, 0, 1500, 0) })])[0]);
    const { range } = vs.edits[1];
    expect(range.start.line).toBe(20);
    expect(range.end.line - range.start.line + 1).toBeLessThanOrEqual(400);
  });

  it('stays inside the file', async () => {
    vs.doc = document(5);
    await run(actions([diagnostic(2, 'a')])[0]);
    const { range } = vs.edits[0];
    expect([range.start.line, range.end.line]).toEqual([0, 4]);
  });
});
