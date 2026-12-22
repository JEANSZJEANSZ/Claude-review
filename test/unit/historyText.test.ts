import { describe, expect, it } from 'vitest';
import type { RestorePlan, RestoreResult } from '../../src/store/restore';
import { listNames, nothingText, oneLine, promptLabel, restoreQuestion, restoreReport, SKIP_EDITED, RESTORE_ALL, pickItem } from '../../src/ui/historyText';

const plan = (o: Partial<RestorePlan> = {}): RestorePlan => ({
  turnId: '1700000000000-abcdef01',
  files: [{ relPath: 'a.ts', action: 'write', edited: false }],
  same: 0,
  blocked: [],
  incomplete: false,
  turns: 1,
  otherChats: 0,
  ...o,
});
const file = (relPath: string, edited = false, action: 'write' | 'remove' = 'write') => ({ relPath, edited, action });
const ask = (p: RestorePlan, o: { undo?: boolean } = {}) =>
  restoreQuestion({ label: '"Add the login page"', undo: !!o.undo, plans: [{ name: 'app', plan: p }], failed: [], turns: p.turns, otherChats: p.otherChats });
const all = (q: { message: string; detail: string }) => `${q.message} ${q.detail}`.trim();

describe('labels', () => {
  it('cuts a prompt to one short line', () => {
    expect(oneLine('a\n\n  b')).toBe('a b');
    const long = oneLine('x'.repeat(200));
    expect(long).toHaveLength(60);
    expect(long.endsWith('…')).toBe(true);
    expect(oneLine(`${'x'.repeat(58)}😀yyyy`)).toBe(`${'x'.repeat(58)}…`);
  });

  it('keeps a link in a prompt from becoming clickable', () => {
    expect(oneLine('[go](command:x)')).not.toContain('](');
  });

  it('names a prompt without text by its time', () => {
    expect(promptLabel({ prompt: '', startedAt: 1700000000000 })).toMatch(/^the prompt of \S/);
    expect(promptLabel({ prompt: 'Add it', startedAt: 0 })).toBe('"Add it"');
  });

  it('names at most 5 files', () => {
    expect(listNames(['a', 'b'])).toBe('a, b');
    expect(listNames(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe('a, b, c, d, e and 2 more');
  });
});

describe('the restore question', () => {
  it('asks for a plain restore with one button', () => {
    const q = ask(plan({ files: [file('a.ts'), file('b.ts')], turns: 3 }));
    expect(q.message).toBe('Restore 2 files to before "Add the login page"?');
    expect(q.detail).toBe('This undoes 3 prompts. Your current files are saved first, and "Undo restore" brings them back.');
    expect(q.buttons).toEqual([RESTORE_ALL]);
  });

  it('names the edited files and offers to skip them', () => {
    const q = ask(plan({ files: [file('a.ts', true), file('b.ts', true), file('c.ts')] }));
    expect(q.detail).toContain('2 files may have other edits since then: a.ts, b.ts.');
    expect(q.detail).toContain('"Restore all" replaces those edits.');
    expect(q.buttons).toEqual([RESTORE_ALL, SKIP_EDITED]);
  });

  it('does not offer to skip when every file is edited', () => {
    expect(ask(plan({ files: [file('a.ts', true)] })).buttons).toEqual([RESTORE_ALL]);
  });

  it('says which files are deleted', () => {
    expect(all(ask(plan({ files: [file('new.ts', false, 'remove'), file('a.ts')] })))).toContain('1 file that did not exist then is deleted: new.ts.');
  });

  it('says that another chat is undone too', () => {
    expect(all(ask(plan({ turns: 3, otherChats: 2 })))).toContain('This also undoes 2 prompts from another chat.');
  });

  it('names blocked files with the reason', () => {
    const text = all(ask(plan({ blocked: [{ relPath: 'x.ts', reason: 'other-chat' }, { reason: 'unreadable' }] })));
    expect(text).toContain('1 file stays as it is, because another chat was changing it then: x.ts.');
    expect(text).toContain('1 file stays as it is, because its saved copy cannot be used: (name unknown).');
  });

  it('warns when changes may be missing', () => {
    expect(all(ask(plan({ incomplete: true })))).toContain('Some changes since then may not have been saved.');
  });

  it('names the folders and prefixes the files when there are several', () => {
    const q = restoreQuestion({
      label: '"x"', undo: false, turns: 1, otherChats: 0,
      plans: [{ name: 'app', plan: plan({ files: [file('a.ts', true)] }) }, { name: 'api', plan: plan() }],
      failed: [{ name: 'web', message: 'no access' }],
    });
    expect(q.message).toBe('Restore 2 files to before "x"?');
    expect(q.detail).toContain('This covers the folders app and api.');
    expect(q.detail).toContain('app/a.ts');
    expect(q.detail).toContain('The folder web cannot be restored and stays as it is: no access.');
  });

  it('words the undo of a restore', () => {
    expect(ask(plan({ turns: 0 }), { undo: true }).message).toBe('Undo the restore to before "Add the login page"? This changes 1 file.');
  });
});

describe('the question, more', () => {
  const many = (action: 'write' | 'remove', edited: boolean) => Array.from({ length: 23 }, (_, i) => file(`f${i + 10}`, edited, action));

  it('names up to 20 deleted and 20 edited files', () => {
    for (const files of [many('remove', false), many('write', true)]) expect(ask(plan({ files })).detail).toContain('f28, f29 and 3 more.');
  });

  it('says that later restores are taken back', () => {
    expect(ask(plan({ restores: 2 }), { undo: true }).detail).toContain('This also takes back 2 later restores.');
  });

  it('words unsaved and unreadable files', () => {
    const text = all(ask(plan({ blocked: [{ relPath: 'a', reason: 'unsaved' }, { relPath: 'b', reason: 'unsaved' }, { relPath: 'c', reason: 'no-access' }] })));
    expect(text).toContain('2 files stay as they are, because they have unsaved changes: a, b. Save or revert them, then restore again.');
    expect(text).toContain('1 file stays as it is, because it cannot be read right now: c.');
    expect(all(ask(plan({ blocked: [{ relPath: 'a', reason: 'unsaved' }] })))).toContain('because it has unsaved changes: a. Save or revert it, then restore again.');
    expect(restoreReport([{ name: 'app', result: { restored: [], skipped: [{ relPath: 'a', reason: 'unsaved' }] } }], []).text).toBe(
      'No file was restored. Not restored: a (it has unsaved changes; save or revert it, then restore again).',
    );
  });
});

describe('nothing to restore', () => {
  const of = (p: RestorePlan) => nothingText('"x"', [{ name: 'app', plan: p }], []);

  it('is a message when every file is already as it was', () => {
    expect(of(plan({ files: [], same: 2 }))).toBe('Nothing to restore: the files are already as they were before "x".');
  });

  it('names what is blocked', () => {
    expect(of(plan({ files: [], blocked: [{ relPath: 'a', reason: 'unreadable' }] }))).toBe('Nothing can be restored. 1 file stays as it is, because its saved copy cannot be used: a.');
  });

  it('does not speak of the prompt when a restore is undone', () => {
    expect(nothingText('"x"', [{ name: 'app', plan: plan({ files: [] }) }], [], true)).toBe('Nothing to undo: the files are already as they were before the restore.');
  });

  it('is undefined when there is something to do', () => {
    expect(of(plan())).toBeUndefined();
  });
});

describe('the text after a restore', () => {
  const report = (result: RestoreResult) => restoreReport([{ name: 'app', result }], []);

  it('counts the files and offers undo', () => {
    expect(report({ restoreTurnId: 'r', restored: ['a', 'b'], skipped: [] })).toEqual({ text: 'Restored 2 files.', warn: false, undo: true });
  });

  it('names skipped files with the reason', () => {
    const r = report({
      restoreTurnId: 'r', restored: ['a'],
      skipped: [{ relPath: 'b', reason: 'edited' }, { relPath: 'c', reason: 'changed-meanwhile' }, { relPath: 'd', reason: 'running' }, { relPath: 'e', reason: 'failed', message: 'disk full' }],
    });
    expect(r.text).toBe('Restored 1 file. Not restored: b (it has other edits), c (it changed during the restore), d (Claude started working), e (disk full).');
    expect(r.warn).toBe(true);
  });

  it('offers no undo when nothing was changed', () => {
    expect(report({ restored: [], skipped: [] })).toEqual({ text: 'No file was restored.', warn: false, undo: false });
  });

  it('reports a folder that failed', () => {
    const r = restoreReport([{ name: 'app', result: { restoreTurnId: 'r', restored: ['a'], skipped: [] } }], [{ name: 'api', message: 'boom' }]);
    expect(r.text).toBe('Restored 1 file. The folder api could not be restored: boom. If some of its files changed, use "Undo restore" in History.');
    expect(r.warn).toBe(true);
  });
});

describe('the list of prompts', () => {
  it('shows prompt, time and number of files', () => {
    const item = pickItem({ kind: 'turn', prompt: 'Add $(zap) it', startedAt: 1700000000000 }, 2, []);
    expect(item.label).not.toContain('$(');
    expect(item.description).toContain('2 files');
  });

  it('labels a restore', () => {
    expect(pickItem({ kind: 'restore', prompt: 'x', startedAt: 0 }, 1, ['app']).label).toBe('Restored to before "x"');
  });
});
