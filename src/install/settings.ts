export type HookEvent = 'UserPromptSubmit' | 'PreToolUse' | 'Stop';

const MARKER = '--claude-review';
const EVENTS: HookEvent[] = ['UserPromptSubmit', 'PreToolUse', 'Stop'];
const PRE_TOOL_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell';

export class SettingsParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsParseError';
  }
}

type Json = Record<string, any>;

export function hookCommand(hookJsPath: string, event: HookEvent): string {
  return `node "${hookJsPath.replaceAll('\\', '/')}" ${MARKER} ${event}`;
}

const MARKER_RE = /(^|\s)--claude-review(\s|$)/;

function isOurs(h: any): boolean {
  return !!h && typeof h.command === 'string' && MARKER_RE.test(h.command);
}

/**
 * Deep copy with our hook objects removed. A matcher group, event array or `hooks`
 * object is dropped only when it became empty because we removed entries from it.
 */
function strip(settings: Json): Json {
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
        g.hooks = g.hooks.filter((h: any) => !isOurs(h));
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

export function removeHooks(settings: object): object {
  return strip(settings as Json);
}

export function mergeHooks(settings: object, hookJsPath: string): object {
  const out = strip(settings as Json);
  if (out.hooks === undefined) out.hooks = {};
  for (const ev of EVENTS) {
    const group: Json = {};
    if (ev === 'PreToolUse') group.matcher = PRE_TOOL_MATCHER;
    group.hooks = [{ type: 'command', command: hookCommand(hookJsPath, ev) }];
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

/** True when our PreToolUse hook carries the current matcher (older installs lack `Bash` / `PowerShell`). */
export function hasCurrentMatcher(settings: object): boolean {
  const groups = (settings as Json).hooks?.PreToolUse;
  if (!Array.isArray(groups)) return false;
  return groups.some((g) => g && g.matcher === PRE_TOOL_MATCHER && Array.isArray(g.hooks) && g.hooks.some(isOurs));
}
