import { describe, expect, test } from 'vitest';
import { hookCommand, isEnabled, mergeHooks, parseSettings, removeHooks, SettingsParseError } from '../../src/install/settings';

const P = 'C:/ext/dist/hook.js';

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    Object.values(o as object).forEach(deepFreeze);
    Object.freeze(o);
  }
  return o;
}

describe('settings', () => {
  test('hookCommand uses forward slashes', () => {
    expect(hookCommand('C:\\ext\\dist\\hook.js', 'Stop')).toBe('node "C:/ext/dist/hook.js" --claude-review Stop');
  });
  test('merge into empty settings adds 3 events', () => {
    const s = mergeHooks({}, P) as any;
    expect(Object.keys(s.hooks).sort()).toEqual(['PreToolUse', 'Stop', 'UserPromptSubmit']);
    expect(s.hooks.PreToolUse[0].matcher).toBe('Write|Edit|MultiEdit|NotebookEdit');
    expect(s.hooks.UserPromptSubmit[0].matcher).toBeUndefined();
    expect(s.hooks.Stop[0].hooks[0].command).toBe('node "C:/ext/dist/hook.js" --claude-review Stop');
  });
  test('merge keeps unrelated hooks and other keys', () => {
    const user = { model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint.sh' }] }] } };
    const s = mergeHooks(user, P) as any;
    expect(s.model).toBe('opus');
    expect(s.hooks.PreToolUse[0].hooks[0].command).toBe('lint.sh');
    expect(s.hooks.PreToolUse).toHaveLength(2);
  });
  test('merge twice is idempotent', () => {
    expect(mergeHooks(mergeHooks({}, P), P)).toEqual(mergeHooks({}, P));
  });
  test('merge with new path replaces old path', () => {
    const s = mergeHooks(mergeHooks({}, 'D:/old/hook.js'), P);
    const text = JSON.stringify(s);
    expect(text).not.toContain('D:/old');
    expect(text).toContain(P);
    expect((s as any).hooks.Stop).toHaveLength(1);
  });
  test('remove restores original', () => {
    const user = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
    expect(removeHooks(mergeHooks(user, P))).toEqual(user);
    expect(removeHooks(mergeHooks({}, P))).toEqual({});
  });
  test('isEnabled', () => {
    expect(isEnabled({})).toBe(false);
    expect(isEnabled(mergeHooks({}, P))).toBe(true);
    expect(isEnabled(removeHooks(mergeHooks({}, P)))).toBe(false);
  });
  test('parseSettings', () => {
    expect(parseSettings('')).toEqual({});
    expect(parseSettings('  \n')).toEqual({});
    expect(() => parseSettings('{ // comment\n }')).toThrow(SettingsParseError);
    expect(() => parseSettings('[1]')).toThrow(SettingsParseError);
  });
  test('input object is not mutated', () => {
    const user = deepFreeze({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } });
    expect(() => mergeHooks(user, P)).not.toThrow();
    expect(() => removeHooks(mergeHooks(user, P))).not.toThrow();
    const merged = deepFreeze(mergeHooks(user, P));
    expect(() => removeHooks(merged)).not.toThrow();
  });
});
