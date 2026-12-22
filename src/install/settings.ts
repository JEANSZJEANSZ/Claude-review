export type HookEvent = 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'Stop' | 'Interrupt' | 'StopFailure' | 'SessionEnd';

const MARKER = '--claude-review';
const EVENTS: HookEvent[] = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop'];
/** Events that end a turn without Stop: Esc, an API error, the end of the session. Only for a Claude Code that knows them (claudeVersion.ts). */
const TURN_END_EVENTS: HookEvent[] = ['Interrupt', 'StopFailure', 'SessionEnd'];
/** Seconds. All SessionEnd hooks share 1.5 s unless an entry asks for more. */
const SESSION_END_TIMEOUT_S = 10;
/** Events whose entry carries the tool matcher. */
const TOOL_EVENTS: HookEvent[] = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'];
const PRE_TOOL_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|mcp__.*';

export class SettingsParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsParseError';
  }
}

type Json = Record<string, any>;

/**
 * Runs the hook file named by argv[1] when it exists and does nothing otherwise, so a deleted extension folder
 * leaves no hook error behind. No double quote, backslash, dollar sign, exclamation mark or backtick: it sits inside
 * double quotes in Git Bash, PowerShell and cmd. The hook path is a separate argument, so it needs no escaping here.
 */
export const LOADER = "var f=process.argv[1];require('fs').existsSync(f)&&(process.env.CLAUDE_REVIEW_LOADER='1',require(f))";

export function hookCommand(hookJsPath: string, event: HookEvent): string {
  return `node -e "${LOADER}" -- "${hookJsPath.replaceAll('\\', '/')}" ${MARKER} ${event}`;
}

/** True when we have hook entries and every one of them goes through the loader (an install from before 0.6.0 does not). */
export function hasTolerantCommand(settings: object): boolean {
  const all = allCommands(settings);
  return all.length > 0 && all.every((c) => c.startsWith('node -e '));
}

const MARKER_RE = /(^|\s)--claude-review(\s|$)/;

function isOurs(h: any): boolean {
  return !!h && typeof h.command === 'string' && MARKER_RE.test(h.command);
}

/**
 * Deep copy with our hook objects removed. A matcher group, event array or `hooks`
 * object is dropped only when it became empty because we removed entries from it.
 */
function strip(settings: Json, shouldRemove?: (command: string) => boolean): Json {
  const out: Json = JSON.parse(JSON.stringify(settings));
  if (out.hooks === undefined) return out;
  const hooks = out.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new SettingsParseError('"hooks" in settings.local.json must be an object');
  }
  let removedAny = false;
  for (const ev of Object.keys(hooks)) {
    const groups = hooks[ev];
    if (!Array.isArray(groups)) {
      throw new SettingsParseError(`"hooks.${ev}" in settings.local.json must be an array`);
    }
    let removedInEvent = false;
    const kept: any[] = [];
    for (const g of groups) {
      if (g && Array.isArray(g.hooks)) {
        const had = g.hooks.length;
        g.hooks = g.hooks.filter((h: any) => !(isOurs(h) && (shouldRemove?.(h.command) ?? true)));
        if (g.hooks.length < had) {
          removedInEvent = true;
          if (g.hooks.length === 0) continue;
        }
      }
      kept.push(g);
    }
    if (removedInEvent) {
      removedAny = true;
      if (kept.length === 0) delete hooks[ev];
      else hooks[ev] = kept;
    }
  }
  if (removedAny && Object.keys(hooks).length === 0) delete out.hooks;
  return out;
}

export function removeHooks(settings: object, shouldRemove?: (command: string) => boolean): object {
  return strip(settings as Json, shouldRemove);
}

export interface HookOptions {
  /** Also write (or require) the turn-end events: the installed Claude Code extension knows them. */
  turnEnd?: boolean;
}

/** Turn-end events that are there stay without `turnEnd` too: another editor, whose Claude Code knows them, wrote them. */
export function mergeHooks(settings: object, hookJsPath: string, opts: HookOptions = {}): object {
  const turnEnd = TURN_END_EVENTS.filter((ev) => opts.turnEnd || hasEvent(settings, ev));
  const out = strip(settings as Json);
  if (out.hooks === undefined) out.hooks = {};
  for (const ev of [...EVENTS, ...turnEnd]) {
    const group: Json = {};
    if (TOOL_EVENTS.includes(ev)) group.matcher = PRE_TOOL_MATCHER;
    group.hooks = [{ type: 'command', command: hookCommand(hookJsPath, ev), ...(ev === 'SessionEnd' ? { timeout: SESSION_END_TIMEOUT_S } : {}) }];
    if (out.hooks[ev] === undefined) out.hooks[ev] = [];
    out.hooks[ev].push(group);
  }
  return out;
}

export function allCommands(settings: object): string[] {
  const res: string[] = [];
  const hooks = (settings as Json).hooks;
  if (!hooks || typeof hooks !== 'object') return res;
  for (const groups of Object.values<any>(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (g && Array.isArray(g.hooks)) for (const h of g.hooks) if (isOurs(h)) res.push(h.command);
    }
  }
  return res;
}

/**
 * True when every entry of ours points into `want` (already normalised with `norm`), has the current matcher and goes through the loader. Else the activation refresh rewrites it, once.
 * With `turnEnd` the turn-end events must be there too. Without it they may be, and mergeHooks keeps them: two editors with
 * different Claude Code versions, or one without Claude Code, must not undo each other's change.
 */
export function hooksUpToDate(settings: object, want: string, norm: (p: string) => string, opts: HookOptions = {}): boolean {
  if (opts.turnEnd && !TURN_END_EVENTS.every((ev) => hasEvent(settings, ev))) return false;
  return allCommands(settings).every((c) => norm(c).includes(want)) && hasCurrentMatcher(settings) && hasTolerantCommand(settings);
}

/** True when an entry of ours is there for this event. */
export function hasEvent(settings: object, ev: HookEvent): boolean {
  const groups = (settings as Json).hooks?.[ev];
  return Array.isArray(groups) && groups.some((g) => g && Array.isArray(g.hooks) && g.hooks.some(isOurs));
}

export function isEnabled(settings: object): boolean {
  return allCommands(settings).length > 0;
}

export function parseSettings(text: string): object {
  if (text.trim() === '') return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new SettingsParseError(`settings.local.json is not valid JSON: ${(e as Error).message}`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new SettingsParseError('settings.local.json must contain a JSON object');
  }
  return v as object;
}

/** True when our PreToolUse, PostToolUse and PostToolUseFailure hooks all carry the current matcher (older installs lack Bash / PowerShell / mcp__, PostToolUse or PostToolUseFailure). */
export function hasCurrentMatcher(settings: object): boolean {
  return TOOL_EVENTS.every((ev) => {
    const groups = (settings as Json).hooks?.[ev];
    return Array.isArray(groups) && groups.some((g) => g && g.matcher === PRE_TOOL_MATCHER && Array.isArray(g.hooks) && g.hooks.some(isOurs));
  });
}

/** A write failure from a file/folder something still holds open (Windows delete-pending) gets a next step. */
export function writeErrorHint(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  const denied = code === 'EPERM' || code === 'EACCES' || /\b(EPERM|EACCES)\b/.test(msg);
  return denied ? `${msg}. Close any editor showing .claude/settings.local.json and run Enable again` : msg;
}
