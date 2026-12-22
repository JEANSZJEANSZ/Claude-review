import { describe, expect, it } from 'vitest';
import type { TurnRecord } from '../../src/shared/types';
import type { HistoryEntry } from '../../src/store/history';
import { historyElementId, historyItem, parseHistoryElement, promptLine, shortPrompt, timeText } from '../../src/ui/historyModel';

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();
const NOW = at(2026, 12, 22, 18, 0);
const entry = (rec: Partial<TurnRecord> = {}, files = 1, unreadable = 0, summary?: string): HistoryEntry => ({
  record: { version: 1, turnId: 't1', kind: 'turn', startedAt: at(2026, 12, 22, 14, 5), endedAt: NOW, prompt: 'Add the login page', ...rec },
  files: Array.from({ length: files }, (_, i) => ({ relPath: `f${i}`, status: 'modified' as const })),
  unreadable,
  ...(summary ? { summary } : {}),
});

describe('history model', () => {
  it('shows the time only for today, with the date otherwise, and the year when it differs', () => {
    expect(timeText(at(2026, 12, 22, 9, 3), NOW)).toBe('09:03');
    expect(timeText(at(2026, 12, 21, 14, 5), NOW)).toBe('21 Dec 14:05');
    expect(timeText(at(2025, 12, 22, 14, 5), NOW)).toBe('22 Dec 2025 14:05');
  });

  it('cuts a prompt to 80 characters without splitting an emoji', () => {
    expect(shortPrompt('a'.repeat(80))).toBe('a'.repeat(80));
    expect(shortPrompt('a'.repeat(81))).toBe(`${'a'.repeat(80)}…`);
    expect(shortPrompt(`${'a'.repeat(79)}😀b`)).toBe(`${'a'.repeat(79)}…`);
    expect(shortPrompt('  two\n lines ')).toBe('two lines');
  });

  it('describes a turn: time, prompt and file count', () => {
    expect(historyItem(entry({}, 4, 0, 'Adds a page.'), false, NOW)).toEqual({
      turnId: 't1',
      restore: false,
      running: false,
      time: '14:05',
      text: 'Add the login page',
      prompt: 'Add the login page',
      count: '4 files',
      note: '',
      summary: 'Adds a page.',
    });
  });

  it('an entry without prompt text', () => {
    expect(historyItem(entry({ prompt: '' }), false, NOW).text).toBe('Prompt without text');
    expect(historyItem(entry({ kind: 'restore', prompt: '' }), false, NOW).text).toBe('Restored to before a prompt without text');
  });

  it('a restore entry names the prompt it went back to', () => {
    const item = historyItem(entry({ kind: 'restore' }), false, NOW);
    expect(item.restore).toBe(true);
    expect(item.text).toBe('Restored to before "Add the login page"');
  });

  it('marks an incomplete entry and one with unreadable copies', () => {
    expect(historyItem(entry({ incomplete: true }), false, NOW).note).toBe('some changes may be missing');
    expect(historyItem(entry({}, 1, 1), false, NOW).note).toBe('some changes may be missing');
    expect(historyItem(entry(), false, NOW).note).toBe('');
  });

  it('only a turn without an end in a folder where Claude works is running', () => {
    expect(historyItem(entry({ endedAt: undefined }), true, NOW).running).toBe(true);
    expect(historyItem(entry({ endedAt: undefined }), false, NOW).running).toBe(false);
    expect(historyItem(entry(), true, NOW).running).toBe(false);
    expect(historyItem(entry({ endedAt: undefined, kind: 'restore' }), true, NOW).running).toBe(false);
  });

  it('the prompt line is for the newest entry, and only when that is a prompt', () => {
    expect(promptLine([entry({}, 4), entry({ prompt: 'older' })], false)).toBe('Prompt: Add the login page · 4 files');
    expect(promptLine([entry({ prompt: '' })], false)).toBe('Prompt without text · 1 file');
    expect(promptLine([entry({ kind: 'restore' }), entry()], false)).toBeUndefined();
    expect(promptLine([], false)).toBeUndefined();
  });

  it('there is no prompt line for an older prompt while Claude works on a new one', () => {
    expect(promptLine([entry()], true)).toBeUndefined();
    expect(promptLine([entry({ endedAt: undefined })], true)).toBe('Prompt: Add the login page · 1 file');
  });

  it('the element id of an entry', () => {
    const id = historyElementId('file:///ws', 't1');
    expect(id).toBe('H\u0001file:///ws\u0001t1');
    expect(parseHistoryElement(id)).toEqual({ folderKey: 'file:///ws', turnId: 't1' });
    expect(parseHistoryElement('F\u0001file:///ws\u0001a.ts')).toBeUndefined();
    expect(parseHistoryElement('H\u0001file:///ws')).toBeUndefined();
    expect(parseHistoryElement('a.ts')).toBeUndefined();
  });
});
