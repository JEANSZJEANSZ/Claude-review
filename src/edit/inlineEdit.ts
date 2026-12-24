// Asks Claude to rewrite one selection. No `vscode` import.
import { runClaude, type ClaudeBin } from '../commitMsg/claudeCli';
import { noLinks } from '../ui/noLinks';
import { MAX_EXPLANATION, SCHEMA, SYSTEM_PROMPT, userPrompt } from './prompt';

export interface InlineEditRequest {
  relPath: string;
  languageId: string;
  instruction: string;
  /** The lines before the selection, at most 60. All texts use LF. */
  before: string;
  selection: string;
  /** The lines after the selection, at most 60. */
  after: string;
}

export type InlineEditResult = { replacement: string; explanation: string } | { error: string };

export interface InlineEditDeps {
  bin: ClaudeBin;
  model: string;
  cwd: string;
  signal?: AbortSignal;
  run?: typeof runClaude;
}

const TIMEOUT_MS = 120_000;
const UNUSABLE = 'Claude returned an unusable answer. Try again.';

/** The message when the answer equals the selection. The explanation is Claude's text about the code. */
export const nothingChanged = (explanation: string): string => noLinks(`Claude changed nothing. ${explanation}`.trim());

const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const indentOf = (line: string): string => /^[ \t]*/.exec(line)![0];
const nonBlank = (text: string): string[] => text.split('\n').map((l) => l.trimEnd()).filter((l) => l !== '');
const solidLength = (text: string): number => text.replace(/\s/g, '').length;

/** A deletion must be what the user asked for, not a word inside a quoted error message. */
function asksToDelete(instruction: string): boolean {
  const text = instruction.trim();
  // "Remove the log call" is about a part of the selection; "remove this" and "delete the function" are about all of it.
  const all = /^(please\s+|just\s+|can you\s+)*(delete|remove|drop|erase|cut|get rid of)(\s+((all of|all)\s+)?(it|this|these|them|that|those|everything)\b.*|\s+(all\s+)?the\s+(selected\s+|whole\s+|entire\s+)?(selection|code|text|block|lines?|function|method|class|comments?|imports?))?[.!?]?$/i;
  if (all.test(text)) return true;
  return !text.includes('\n') && /\b(delete|remove) (it|this|these|them)[.!]?$/i.test(text);
}

/** Removes a code fence around the whole answer, unless the fence is part of the code. */
function unfence(answer: string, req: InlineEditRequest): string {
  if (/^\s*(```|~~~)/m.test(req.selection)) return answer;
  if (req.languageId === 'markdown' && /fence|code ?block/i.test(req.instruction)) return answer;
  const m = /^\s*(```+|~~~+)[^\n`]*\n([\s\S]*?\n)?[ \t]*\1[ \t]*\s*$/.exec(answer);
  if (!m) return answer;
  const inner = m[2] ?? '';
  // A second fence inside means these are two blocks, not one wrapper.
  return /^\s*(```|~~~)/m.test(inner) ? answer : inner;
}

/** True when the answer also holds text that stays around the selection, which would then appear twice. */
function repeatsSurroundings(answer: string, req: InlineEditRequest): boolean {
  const lines = nonBlank(answer);
  const selected = nonBlank(req.selection);
  const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((l, i) => l === b[i]);
  // Closing brackets and short lines look alike everywhere, so they prove nothing.
  const telling = (block: string[]): boolean => solidLength(block.filter((l) => /\p{L}/u.test(l)).join('')) >= 10;

  const before = nonBlank(req.before);
  const after = nonBlank(req.after);
  // k stays below the line count: an answer that is only a copy of its neighbour was asked for.
  for (let k = 1; k < lines.length; k++) {
    const head = lines.slice(0, k);
    if (k <= before.length && same(head, before.slice(-k)) && !same(head, selected.slice(0, k)) && telling(head)) return true;
    const tail = lines.slice(-k);
    if (k <= after.length && same(tail, after.slice(0, k)) && !same(tail, selected.slice(-k)) && telling(tail)) return true;
  }

  // A selection inside a line: the rest of that line must not come back either.
  const lead = req.before.slice(req.before.lastIndexOf('\n') + 1);
  if (solidLength(lead) >= 4 && answer.startsWith(lead) && !req.selection.startsWith(lead)) return true;
  // After whole lines comes a new line, which the line-by-line check above looks at.
  const rest = req.selection.endsWith('\n') ? '' : req.after.split('\n')[0];
  return solidLength(rest) >= 4 && answer.endsWith(rest) && !req.selection.endsWith(rest);
}

/** Puts back the indentation that models often drop at the start of an answer. */
function reindent(code: string, req: InlineEditRequest): string {
  const lead = req.before.slice(req.before.lastIndexOf('\n') + 1);
  // The indentation before the selection stays in the file, so the answer must not add it again.
  if (/^[ \t]+$/.test(lead) && !/^[ \t]/.test(req.selection)) return code.startsWith(lead) ? code.slice(lead.length) : code;

  const [first, ...others] = nonBlank(req.selection);
  const base = first === undefined ? '' : indentOf(first);
  if (!base || indentOf(code) || /\b(in|de|un|out)dent/i.test(req.instruction)) return code;
  const minIndent = (lines: string[]): number => Math.min(...lines.map((l) => indentOf(l).length));
  const rest = nonBlank(code).slice(1);
  // All later lines moved left by the same amount as the first one: the whole block was moved.
  const wholeBlock = others.length > 0 && rest.length > 0 && minIndent(others) - minIndent(rest) === base.length;
  return wholeBlock ? code.replace(/^(?=.*\S)/gm, base) : base + code;
}

/** The text that replaces the selection, or why the answer cannot be used. */
function fit(answer: string, req: InlineEditRequest): { replacement: string } | { problem: string } {
  const raw = unfence(lf(answer), req);
  if (raw.trim() === '') {
    return asksToDelete(req.instruction) ? { replacement: '' } : { problem: 'the replacement was empty.' };
  }
  // Blank lines and line ends around the code are the selection's, not the model's.
  const code = raw.replace(/^(?:[ \t]*\n)+/, '').trimEnd();
  const indented = reindent(code, req);
  if (repeatsSurroundings(code, req) || repeatsSurroundings(indented, req)) {
    return { problem: 'it repeated lines from before or after the selection.' };
  }
  const blankAbove = /^(?:[ \t]*\n)*/.exec(req.selection)![0];
  const spaceBelow = req.selection.slice(req.selection.trimEnd().length);
  return { replacement: blankAbove + indented + spaceBelow };
}

export async function editSelection(req: InlineEditRequest, deps: InlineEditDeps): Promise<InlineEditResult> {
  const run = deps.run ?? runClaude;
  let problem: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (deps.signal?.aborted) return { error: 'Cancelled.' };
    const r = await run(deps.bin, {
      model: deps.model,
      schema: SCHEMA,
      system: SYSTEM_PROMPT,
      stdin: userPrompt(req, problem),
      cwd: deps.cwd,
      timeoutMs: TIMEOUT_MS,
      signal: deps.signal,
    });
    if (!r.ok) return { error: r.error };

    const v = r.structured as { replacement?: unknown; explanation?: unknown } | null | undefined;
    if (typeof v?.replacement !== 'string' || typeof v.explanation !== 'string') {
      problem = 'it did not match the JSON schema.';
      continue;
    }
    const fitted = fit(v.replacement, req);
    if ('problem' in fitted) {
      problem = fitted.problem;
      continue;
    }
    const explanation = v.explanation.replace(/\s+/g, ' ').trim().slice(0, MAX_EXPLANATION);
    return { replacement: fitted.replacement, explanation };
  }
  return { error: UNUSABLE };
}
