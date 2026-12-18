// The commit-message pipeline: collect the diff, ask Claude, validate,
// retry once, then auto-fix. No `vscode` import.
import { runClaude, type ClaudeBin } from './claudeCli';
import { collectDiff } from './diffInput';
import { assemble, autoFix, detectStyle, validate, type CommitType, type Draft } from './format';
import { MAX_BODY_ITEMS, SCHEMA, SCOPE_PATTERN, systemPrompt, TYPES, userPrompt } from './prompt';

export const TIMEOUT_MS = 60_000;
export const NO_CHANGES = 'No changes to describe.';
export const UNUSABLE = 'Claude returned an unusable answer. Try again.';
const SCHEMA_ERROR = 'Your answer did not match the JSON schema. Return exactly the fields type, scope, subject, body and breaking.';

export interface GenerateResult {
  message: string;
  retried: boolean;
  autoFixed: boolean;
  costUsd: number | null;
}

const SCOPE_RE = new RegExp(SCOPE_PATTERN);

/** Checks the structured output against the schema shape; undefined when it does not fit. */
export function toDraft(value: unknown): Draft | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.type !== 'string' || !TYPES.includes(v.type as CommitType)) return undefined;
  if (typeof v.subject !== 'string') return undefined;
  if (!Array.isArray(v.body) || !v.body.every((b) => typeof b === 'string')) return undefined;
  if (v.breaking !== null && v.breaking !== undefined && typeof v.breaking !== 'string') return undefined;
  let scope: string | null = null;
  if (typeof v.scope === 'string') {
    // "UI" or "commit_msg" is usable: normalize before the pattern check.
    const s = v.scope.trim().toLowerCase().replace(/[\s_]+/g, '-');
    if (s && !SCOPE_RE.test(s)) return undefined;
    scope = s || null;
  } else if (v.scope !== null && v.scope !== undefined) {
    return undefined;
  }
  // One line each: a newline in the model's text must not start a new header line.
  const one = (t: string): string => t.replace(/\s+/g, ' ').trim();
  const breaking = typeof v.breaking === 'string' && v.breaking.trim() ? one(v.breaking) : null;
  return {
    type: v.type as CommitType,
    scope,
    subject: one(v.subject),
    body: (v.body as string[]).slice(0, MAX_BODY_ITEMS).map(one),
    breaking,
  };
}

export async function generateMessage(
  repoRoot: string,
  opts: {
    bin: ClaudeBin;
    model: string;
    withBody: boolean;
    cwd: string;
    signal?: AbortSignal;
    run?: typeof runClaude;
    collect?: typeof collectDiff;
  },
): Promise<GenerateResult | { error: string }> {
  const run = opts.run ?? runClaude;
  const collect = opts.collect ?? collectDiff;

  let input;
  try {
    input = await collect(repoRoot);
  } catch (e) {
    return { error: `Could not read the git changes: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!input) return { error: NO_CHANGES };

  const style = detectStyle(input.recentSubjects);
  const system = systemPrompt(style);
  let cost: number | null = null;
  let lastDraft: Draft | undefined;
  let errors: string[] | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await run(opts.bin, {
      model: opts.model,
      schema: SCHEMA,
      system,
      stdin: userPrompt(input, errors),
      cwd: opts.cwd,
      timeoutMs: TIMEOUT_MS,
      signal: opts.signal,
    });
    if (!r.ok) return { error: r.error };
    if (r.costUsd !== null) cost = (cost ?? 0) + r.costUsd;

    const draft = toDraft(r.structured);
    if (!draft) {
      errors = [SCHEMA_ERROR];
      continue;
    }
    lastDraft = draft;
    errors = validate(draft, style);
    if (errors.length === 0) {
      return { message: assemble(draft, style, opts.withBody), retried: attempt > 0, autoFixed: false, costUsd: round(cost) };
    }
  }

  if (!lastDraft) return { error: UNUSABLE };
  const fixed = autoFix(lastDraft, style);
  // autoFix cannot invent a subject: an empty one is a hard error.
  if (validate(fixed, style).length > 0) return { error: UNUSABLE };
  return { message: assemble(fixed, style, opts.withBody), retried: true, autoFixed: true, costUsd: round(cost) };
}

/** Sums of floats drift (0.001 + 0.002); round to 10 decimals. */
function round(n: number | null): number | null {
  return n === null ? null : Math.round(n * 1e10) / 1e10;
}
