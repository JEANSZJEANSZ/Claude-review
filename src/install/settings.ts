export type HookEvent = 'UserPromptSubmit' | 'PreToolUse' | 'Stop';

const MARKER = '--claude-review';
const EVENTS: HookEvent[] = ['UserPromptSubmit', 'PreToolUse', 'Stop'];
const PRE_TOOL_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit';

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

function isOurs(h: any): boolean {
  return !!h && typeof h.command === 'string' && h.command.includes(MARKER);
}

/** Deep copy with our hook objects, empty groups, empty event arrays, empty hooks key removed. */
function strip(settings: Json): Json {
  const out: Json = JSON.parse(JSON.stringify(settings));
  const hooks = out.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return out;
  for (const ev of Object.keys(hooks)) {
    const groups = hooks[ev];
    if (!Array.isArray(groups)) continue;
    const kept: any[] = [];
    for (const g of groups) {
      if (g && Array.isArray(g.hooks)) {
        const had = g.hooks.length;
        g.hooks = g.hooks.filter((h: any) => !isOurs(h));
        if (g.hooks.length === 0 && had > 0) continue;
      }
      kept.push(g);
    }
    if (kept.length === 0) delete hooks[ev];
    else hooks[ev] = kept;
  }
  if (Object.keys(hooks).length === 0) delete out.hooks;
  return out;
}

export function removeHooks(settings: object): object {
  return strip(settings as Json);
}

export function mergeHooks(settings: object, hookJsPath: string): object {
  const out = strip(settings as Json);
  if (!out.hooks || typeof out.hooks !== 'object' || Array.isArray(out.hooks)) out.hooks = {};
  for (const ev of EVENTS) {
    const group: Json = {};
    if (ev === 'PreToolUse') group.matcher = PRE_TOOL_MATCHER;
    group.hooks = [{ type: 'command', command: hookCommand(hookJsPath, ev) }];
    if (!Array.isArray(out.hooks[ev])) out.hooks[ev] = [];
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
