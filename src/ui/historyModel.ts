// What the Review tab and the tree show for the history. No VS Code here, so it can be tested on its own.
import { plural } from '../shared/plural';
import type { HistoryEntry } from '../store/history';
import type { HistoryRef } from './historyFeed';

const PROMPT_SHOWN = 80;
const NO_PROMPT = 'Prompt without text';
const SEP = '\u0001';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface HistoryItem {
  turnId: string;
  restore: boolean;
  /** Claude is still working on it: it cannot be restored yet. */
  running: boolean;
  time: string;
  /** The prompt cut short, or what was restored. */
  text: string;
  /** The whole stored prompt, for tooltips. */
  prompt: string;
  count: string;
  /** Empty when nothing is known to be missing. */
  note: string;
  summary?: string;
}

/** `14:05`, with the date when it is not today. */
export function timeText(at: number, now: number): string {
  const d = new Date(at);
  const today = new Date(now);
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return time;
  const year = d.getFullYear() === today.getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year} ${time}`;
}

/** One line of at most 80 characters, then `…`. */
export function shortPrompt(prompt: string): string {
  const line = prompt.replace(/\s+/g, ' ').trim();
  if (line.length <= PROMPT_SHOWN) return line;
  return `${line.slice(0, PROMPT_SHOWN).replace(/[\ud800-\udbff]$/, '')}…`; // not half an emoji
}

export function historyItem(entry: HistoryEntry, folderRunning: boolean, now: number): HistoryItem {
  const { record, files, unreadable, summary } = entry;
  const restore = record.kind === 'restore';
  const prompt = shortPrompt(record.prompt);
  return {
    turnId: record.turnId,
    restore,
    running: folderRunning && !restore && record.endedAt === undefined,
    time: timeText(record.startedAt, now),
    text: restore ? `Restored to before ${prompt ? `"${prompt}"` : 'a prompt without text'}` : prompt || NO_PROMPT,
    prompt: record.prompt,
    count: plural(files.length, 'file'),
    note: record.incomplete || unreadable > 0 ? 'some changes may be missing' : '',
    ...(summary ? { summary } : {}),
  };
}

/**
 * The line above a folder's pending files. None after a restore, and none while Claude works on a prompt that has no
 * entry yet: the older prompt would look like the current one.
 */
export function promptLine(entries: readonly HistoryEntry[], folderRunning: boolean): string | undefined {
  const last = entries[0];
  if (!last || last.record.kind !== 'turn' || (folderRunning && last.record.endedAt !== undefined)) return undefined;
  const prompt = shortPrompt(last.record.prompt);
  return `${prompt ? `Prompt: ${prompt}` : NO_PROMPT} · ${plural(last.files.length, 'file')}`;
}

/** The tree element id of an entry. The commands read this form back. */
export function historyElementId(folderKey: string, turnId: string): string {
  return ['H', folderKey, turnId].join(SEP);
}

export function parseHistoryElement(el: string): HistoryRef | undefined {
  const [kind, folderKey, turnId] = el.split(SEP);
  return kind === 'H' && folderKey && turnId ? { folderKey, turnId } : undefined;
}
