// Every text of History that the commands show, as pure functions. The question is about the user's work: it says
// exactly what happens.
import { plural } from '../shared/plural';
import type { RestorePlan, RestoreResult } from '../store/restore';
import type { TurnRecord } from '../shared/types';

export const RESTORE_ALL = 'Restore all';
export const SKIP_EDITED = 'Restore, skip edited files';
export const UNDO_RESTORE = 'Undo restore';

const LINE_MAX = 60;
const NAMES_MAX = 5;

export interface FolderPlan {
  name: string;
  plan: RestorePlan;
}

export interface FolderFailure {
  name: string;
  message: string;
}

export interface Question {
  message: string;
  detail: string;
  buttons: string[];
}

/** Notifications turn `[text](link)` into a link, and a prompt or a file name must not make one. */
const noLinks = (text: string): string => text.replace(/\]\(/g, '] (');

/** One short line, for titles and labels. */
export function oneLine(text: string): string {
  const line = noLinks(text.replace(/\s+/g, ' ').trim());
  if (line.length <= LINE_MAX) return line;
  return `${line.slice(0, LINE_MAX - 1).replace(/[\ud800-\udbff]$/, '')}…`; // not half an emoji
}

const timeText = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function promptLabel(record: Pick<TurnRecord, 'prompt' | 'startedAt'>): string {
  const line = oneLine(record.prompt);
  return line ? `"${line}"` : `the prompt of ${timeText(record.startedAt)}`;
}

export function listNames(names: string[]): string {
  const shown = noLinks(names.slice(0, NAMES_MAX).join(', '));
  return names.length > NAMES_MAX ? `${shown} and ${names.length - NAMES_MAX} more` : shown;
}

const joined = (names: string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** `relPath`, with the folder in front when more than one folder is involved. */
const inFolder = (folder: string, relPath: string, several: boolean): string => (several ? `${folder}/${relPath}` : relPath);

const BLOCKED: Record<RestorePlan['blocked'][number]['reason'], string> = {
  'other-chat': 'another chat was changing it then',
  unreadable: 'its saved copy cannot be used',
};

function blockedSentences(plans: FolderPlan[], several: boolean): string[] {
  const out: string[] = [];
  for (const reason of ['other-chat', 'unreadable'] as const) {
    const names = plans.flatMap(({ name, plan }) =>
      plan.blocked.filter((b) => b.reason === reason).map((b) => inFolder(name, b.relPath ?? '(name unknown)', several)),
    );
    if (names.length === 0) continue;
    const stays = names.length === 1 ? 'stays as it is' : 'stay as they are';
    out.push(`${plural(names.length, 'file')} ${stays}, because ${BLOCKED[reason]}: ${listNames(names)}.`);
  }
  return out;
}

const INCOMPLETE = 'Some changes since then may not have been saved.';
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/** `turns` and `otherChats` count prompts over all folders: one prompt can be in several of the plans. */
export function restoreQuestion(o: {
  label: string;
  undo: boolean;
  plans: FolderPlan[];
  failed: FolderFailure[];
  turns: number;
  otherChats: number;
}): Question {
  const several = o.plans.length > 1;
  const files = o.plans.flatMap(({ name, plan }) => plan.files.map((f) => ({ ...f, name: inFolder(name, f.relPath, several) })));
  const count = plural(files.length, 'file');
  const edited = files.filter((f) => f.edited).map((f) => f.name);
  const removed = files.filter((f) => f.action === 'remove').map((f) => f.name);

  const detail: string[] = [];
  if (o.turns > 0) detail.push(`This undoes ${plural(o.turns, 'prompt')}.`);
  if (o.otherChats > 0) detail.push(`This also undoes ${plural(o.otherChats, 'prompt')} from another chat.`);
  if (several) detail.push(`This covers the folders ${joined(o.plans.map((p) => p.name))}.`);
  if (removed.length > 0) {
    detail.push(`${plural(removed.length, 'file')} that did not exist then ${removed.length === 1 ? 'is' : 'are'} deleted: ${listNames(removed)}.`);
  }
  if (edited.length > 0) {
    const have = edited.length === 1 ? 'file may have' : 'files may have';
    detail.push(`${edited.length} ${have} other edits since then: ${listNames(edited)}. "${RESTORE_ALL}" replaces those edits.`);
  }
  detail.push(...blockedSentences(o.plans, several));
  for (const f of o.failed) detail.push(sentence(`The folder ${f.name} cannot be restored and stays as it is: ${noLinks(f.message)}`));
  if (o.plans.some((p) => p.plan.incomplete)) detail.push(INCOMPLETE);

  return {
    message: o.undo ? `Undo the restore to before ${o.label}? This changes ${count}.` : `Restore ${count} to before ${o.label}?`,
    detail: detail.join(' '),
    // Skipping every file would do nothing, so it is only offered when some file is left to restore.
    buttons: edited.length > 0 && edited.length < files.length ? [RESTORE_ALL, SKIP_EDITED] : [RESTORE_ALL],
  };
}

/** The message when no plan changes any file; undefined when there is something to ask about. */
export function nothingText(label: string, plans: FolderPlan[], failed: FolderFailure[], undo = false): string | undefined {
  if (plans.some((p) => p.plan.files.length > 0)) return undefined;
  const blocked = blockedSentences(plans, plans.length > 1);
  const out =
    blocked.length > 0 || failed.length > 0
      ? ['Nothing can be restored.', ...blocked]
      : [
          undo
            ? 'Nothing to undo: the files are already as they were before the restore.'
            : `Nothing to restore: the files are already as they were before ${label}.`,
        ];
  for (const f of failed) out.push(sentence(`The folder ${f.name} cannot be restored: ${noLinks(f.message)}`));
  if (plans.some((p) => p.plan.incomplete)) out.push(INCOMPLETE);
  return out.join(' ');
}

const SKIPPED: Record<Exclude<RestoreResult['skipped'][number]['reason'], 'failed'>, string> = {
  edited: 'it has other edits',
  'changed-meanwhile': 'it changed during the restore',
  running: 'Claude started working',
};

export function restoreReport(
  results: { name: string; result: RestoreResult }[],
  failed: FolderFailure[],
): { text: string; warn: boolean; undo: boolean } {
  const several = results.length + failed.length > 1;
  const restored = results.reduce((n, r) => n + r.result.restored.length, 0);
  const skipped = results.flatMap(({ name, result }) =>
    result.skipped.map(
      (s) => `${inFolder(name, s.relPath, several)} (${s.reason === 'failed' ? (s.message ?? 'it could not be written') : SKIPPED[s.reason]})`,
    ),
  );
  const out = [restored > 0 ? `Restored ${plural(restored, 'file')}.` : 'No file was restored.'];
  if (skipped.length > 0) out.push(`Not restored: ${listNames(skipped)}.`);
  for (const f of failed) {
    out.push(sentence(`The folder ${f.name} could not be restored: ${noLinks(f.message)}`));
    out.push(`If some of its files changed, use "${UNDO_RESTORE}" in History.`);
  }
  // A failed file may have been removed before it could be written again, so it needs the undo too.
  const undo = results.some(
    ({ result }) => !!result.restoreTurnId && (result.restored.length > 0 || result.skipped.some((s) => s.reason === 'failed')),
  );
  return { text: out.join(' '), warn: skipped.length > 0 || failed.length > 0, undo };
}

/** A prompt or restore as a line of the list. `folders` is empty when only one folder is open. */
export function pickItem(
  record: Pick<TurnRecord, 'kind' | 'prompt' | 'startedAt'>,
  files: number,
  folders: string[],
): { label: string; description: string } {
  const restore = record.kind === 'restore';
  const label = restore
    ? `Restored to before ${record.prompt ? promptLabel(record) : 'an earlier prompt'}`
    : oneLine(record.prompt) || `Prompt of ${timeText(record.startedAt)}`;
  return {
    label: label.replace(/\$\(/g, '$\u200b('), // a quick pick reads `$(name)` as an icon
    description: [timeText(record.startedAt), plural(files, 'file'), ...folders].join(' · '),
  };
}
