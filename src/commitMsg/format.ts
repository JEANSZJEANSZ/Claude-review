// Pure commit-message formatting: repo style detection, assembly,
// validation and auto-fix. No I/O, no vscode import.

export type CommitType =
  | 'feat'
  | 'fix'
  | 'refactor'
  | 'perf'
  | 'docs'
  | 'test'
  | 'build'
  | 'ci'
  | 'chore'
  | 'style'
  | 'revert';

export interface Draft {
  type: CommitType;
  scope: string | null;
  subject: string;
  body: string[];
  breaking: string | null;
}

export interface RepoStyle {
  conventional: boolean;
  capitalized: boolean;
  ticketPrefix: string | null;
}

export const MAX_HEADER = 72;
export const WRAP = 72;
const THRESHOLD = 0.6;
const CONVENTIONAL_RE = /^[a-z]+(\([^)]+\))?!?: /;
const TICKET_RE = /^([A-Z]+)-\d+ /;
const LIST_MARKER_RE = /^[-*•]\s+/;

/** Non-imperative first words and their imperative form. */
const IMPERATIVE: Record<string, string> = {
  added: 'add',
  fixed: 'fix',
  updated: 'update',
  removed: 'remove',
  changed: 'change',
  implemented: 'implement',
  refactored: 'refactor',
  created: 'create',
  deleted: 'delete',
  improved: 'improve',
  renamed: 'rename',
  moved: 'move',
  adds: 'add',
  fixes: 'fix',
  updates: 'update',
  adding: 'add',
  fixing: 'fix',
  updating: 'update',
};

export function detectStyle(subjects: string[]): RepoStyle {
  if (subjects.length === 0) return { conventional: true, capitalized: false, ticketPrefix: null };

  const conventionalCount = subjects.filter((s) => CONVENTIONAL_RE.test(s)).length;
  const conventional = conventionalCount >= THRESHOLD * subjects.length;

  let capitalized = false;
  if (!conventional) {
    const rest = subjects.filter((s) => !CONVENTIONAL_RE.test(s)).map((s) => s.replace(TICKET_RE, ''));
    const upper = rest.filter((s) => /^[A-Z]/.test(s)).length;
    capitalized = rest.length > 0 && upper >= THRESHOLD * rest.length;
  }

  const keys = new Map<string, number>();
  let ticketed = 0;
  for (const s of subjects) {
    const m = TICKET_RE.exec(s);
    if (!m) continue;
    ticketed++;
    keys.set(m[1], (keys.get(m[1]) ?? 0) + 1);
  }
  let ticketPrefix: string | null = null;
  if (ticketed >= THRESHOLD * subjects.length) {
    let best = '';
    let bestN = 0;
    for (const [k, n] of keys) {
      if (n > bestN) {
        best = k;
        bestN = n;
      }
    }
    ticketPrefix = `${best}-`;
  }

  return { conventional, capitalized, ticketPrefix };
}

export function header(d: Draft, s: RepoStyle): string {
  const subject = d.subject.trim();
  if (s.conventional) {
    const scopeText = d.scope?.trim();
    const scope = scopeText ? `(${scopeText})` : '';
    const bang = breakingText(d) ? '!' : '';
    return `${d.type}${scope}${bang}: ${subject}`;
  }
  return s.capitalized ? upperFirst(subject) : subject;
}

export function assemble(d: Draft, s: RepoStyle, withBody: boolean): string {
  const parts = [header(d, s)];
  if (withBody) {
    const bullets = d.body.map((b) => b.trim().replace(LIST_MARKER_RE, '').trim()).filter((b) => b.length > 0);
    if (bullets.length > 0) parts.push(bullets.map((b) => wrapBullet(b)).join('\n'));
  }
  const breaking = breakingText(d);
  if (breaking) parts.push(`BREAKING CHANGE: ${breaking}`);
  return parts.join('\n\n');
}

export function validate(d: Draft, s: RepoStyle): string[] {
  const subject = d.subject.trim();
  if (subject.length === 0) return ['Subject is empty.'];

  const errors: string[] = [];
  if (subject.endsWith('.')) errors.push('Subject must not end with a period.');

  const len = header(d, s).length;
  if (len > MAX_HEADER) errors.push(`Header is longer than ${MAX_HEADER} characters (${len}).`);

  const first = firstWord(subject);
  const imp = IMPERATIVE[first.toLowerCase()];
  if (imp) errors.push(`Use the imperative mood: "${imp}", not "${first.toLowerCase()}".`);

  if (s.conventional && /^[A-Z]/.test(subject)) errors.push('Start the subject with a lowercase letter.');

  return errors;
}

/**
 * Repairs a draft so it passes `validate`, with one exception: an empty
 * subject cannot be invented, so it stays empty and `validate` still returns
 * `Subject is empty.`. Callers must treat that as a hard error.
 */
export function autoFix(d: Draft, s: RepoStyle): Draft {
  let subject = stripTrailing(d.subject.trim());

  const first = firstWord(subject);
  const imp = IMPERATIVE[first.toLowerCase()];
  if (imp) {
    const replaced = /^[A-Z]/.test(first) ? upperFirst(imp) : imp;
    subject = replaced + subject.slice(first.length);
  }

  if (s.conventional) subject = lowerFirst(subject);

  const out: Draft = { ...d, body: [...d.body], subject };
  // A scope so long that the prefix leaves no room for a subject is dropped.
  if (header({ ...out, subject: 'x' }, s).length > MAX_HEADER) out.scope = null;
  const budget = MAX_HEADER - header({ ...out, subject: '' }, s).length;
  if (header(out, s).length > MAX_HEADER && budget > 0) {
    const cut = subject.slice(0, budget + 1).lastIndexOf(' ');
    subject = cut > 0 ? subject.slice(0, cut) : subject.slice(0, budget);
    out.subject = stripTrailing(subject);
  }
  return out;
}

/** Leading run of letters, so punctuation such as `added:` still matches. */
function firstWord(s: string): string {
  return /^[A-Za-z]+(?![A-Za-z-])/.exec(s)?.[0] ?? '';
}

/** Breaking-change text with whitespace collapsed; null when blank. */
function breakingText(d: Draft): string | null {
  const t = d.breaking?.replace(/\s+/g, ' ').trim();
  return t ? t : null;
}

function stripTrailing(s: string): string {
  return s.replace(/[\s.]+$/, '');
}

function upperFirst(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/** Greedy word-wrap a bullet at WRAP chars; continuation lines indent 2 spaces. */
function wrapBullet(text: string): string {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  const lines: string[] = [];
  let line = '- ';
  let empty = true;
  for (const w of words) {
    if (empty) {
      line += w;
      empty = false;
    } else if (line.length + 1 + w.length <= WRAP) {
      line += ' ' + w;
    } else {
      lines.push(line);
      line = '  ' + w;
    }
  }
  lines.push(line);
  return lines.join('\n');
}
