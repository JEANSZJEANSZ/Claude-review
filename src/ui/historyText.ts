// Every text of History that the commands show, as pure functions. The question is about the user's work: it says
// exactly what happens.
import { plural } from '../shared/plural';
import type { RestorePlan, RestoreResult } from '../store/restore';
import type { TurnRecord } from '../shared/types';

export const RESTORE_ALL = 'Restore all';
export const SKIP_EDITED = 'Restore, skip edited files';
export const UNDO_RESTORE = 'Undo restore';

/** Longest prompt text shown on one line. */
const LINE_MAX = 60;
/** Most file names listed before "and N more". */
const NAMES_MAX = 5;
/** For files that are deleted or lose edits: the user decides by these names. */
const LOSS_NAMES_MAX = 20;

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

export function listNames(names: string[], max = NAMES_MAX): string {
  const shown = noLinks(names.slice(0, max).join(', '));
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

const joined = (names: string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** `relPath`, with the folder in front when more than one folder is involved. */
const inFolder = (folder: string, relPath: string, several: boolean): string => (several ? `${folder}/${relPath}` : relPath);

const BLOCKED: Record<RestorePlan['blocked'][number]['reason'], string> = {
  'other-chat': 'another chat was changing it then',
  unreadable: 'its saved copy cannot be used',
  unsaved: 'it has unsaved changes',
  'no-access': 'it cannot be read right now',
};

function blockedSentences(plans: FolderPlan[], several: boolean): string[] {
  const out: string[] = [];
  for (const reason of ['other-chat', 'unreadable', 'unsaved', 'no-access'] as const) {
    const names = plans.flatMap(({ name, plan }) =>
      plan.blocked.filter((b) => b.reason === reason).map((b) => inFolder(name, b.relPath ?? '(name unknown)', several)),
    );
    if (names.length === 0) continue;
    const stays = names.length === 1 ? 'stays as it is' : 'stay as they are';
    const one = names.length === 1;
    const why = one ? BLOCKED[reason] : BLOCKED[reason].replace(/^its saved copy/, 'their saved copies').replace(/^it has/, 'they have').replace(/^it was/, 'they were').replace(/^it cannot/, 'they cannot').replace('changing it', 'changing them');
    out.push(`${plural(names.length, 'file')} ${stays}, because ${why}: ${listNames(names)}.`);
    if (reason === 'unsaved') out.push(`Save or revert ${one ? 'it' : 'them'}, then restore again.`);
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
  const restores = Math.max(0, ...o.plans.map((p) => p.plan.restores ?? 0));
  if (restores > 0) detail.push(`This also takes back ${plural(restores, 'later restore')}.`);
  if (several) detail.push(`This covers the folders ${joined(o.plans.map((p) => p.name))}.`);
  if (removed.length > 0) {
    detail.push(`${plural(removed.length, 'file')} that did not exist then ${removed.length === 1 ? 'is' : 'are'} deleted: ${listNames(removed, LOSS_NAMES_MAX)}.`);
  }
  if (edited.length > 0) {
    const have = edited.length === 1 ? 'file may have' : 'files may have';
    detail.push(`${edited.length} ${have} other edits since then: ${listNames(edited, LOSS_NAMES_MAX)}. "${RESTORE_ALL}" replaces those edits.`);
  }
  detail.push(...blockedSentences(o.plans, several));
  for (const f of o.failed) detail.push(sentence(`The folder ${f.name} cannot be restored and stays as it is: ${noLinks(f.message)}`));
  if (o.plans.some((p) => p.plan.incomplete)) detail.push(INCOMPLETE);
  detail.push(`Your current files are saved first, and "${UNDO_RESTORE}" brings them back.`);

  return {
    message: o.undo ? `Undo the restore to before ${o.label}? This changes ${count}.` : `Restore ${count} to before ${o.label}?`,
    detail: detail.join(' '),
    // Skipping every file would do nothing, so it is only offered when some file is left to restore.
    buttons: edited.length > 0 && edited.length < files.length ? [RESTORE_ALL, SKIP_EDITED] : [RESTORE_ALL],
  };
}

const REVIEW_BACK = 'Changes that were waiting for review then are listed again.';

/**
 * The message when no plan changes any file; undefined when there is something to ask about. `reviewBack`: an undone
 * restore gave the review back although no file had to change.
 */
export function nothingText(label: string, plans: FolderPlan[], failed: FolderFailure[], undo = false, reviewBack = false): string | undefined {
  if (plans.some((p) => p.plan.files.length > 0)) return undefined;
  const blocked = blockedSentences(plans, plans.length > 1);
  const out =
    blocked.length > 0 || failed.length > 0
      ? ['Nothing can be restored.', ...blocked]
      : [
          undo
            ? 'The files already are as they were before the restore.'
            : `Nothing to restore: the files are already as they were before ${label}.`,
        ];
  for (const f of failed) out.push(sentence(`The folder ${f.name} cannot be restored: ${noLinks(f.message)}`));
  if (reviewBack) out.push(REVIEW_BACK);
  if (plans.some((p) => p.plan.incomplete)) out.push(INCOMPLETE);
  return out.join(' ');
}

/** Which of the files that cannot be shown, and which include edits made after the prompt. */
export function showNote(hidden: string[], later: string[], shown: number): string | undefined {
  const out: string[] = [];
  if (hidden.length > 0) out.push(`Not shown: ${listNames(hidden)}.`);
  else if (shown === 0) out.push('There are no changes to show for this prompt.');
  if (later.length > 0) out.push(`This view also contains later edits to: ${listNames(later)}.`);
  return out.length > 0 ? out.join(' ') : undefined;
}

const SKIPPED: Record<Exclude<RestoreResult['skipped'][number]['reason'], 'failed'>, string> = {
  edited: 'it has other edits',
  'changed-meanwhile': 'it changed during the restore',
  running: 'Claude started working',
  unsaved: 'it has unsaved changes; save or revert it, then restore again',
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
