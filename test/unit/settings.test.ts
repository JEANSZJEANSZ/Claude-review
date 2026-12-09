import { describe, expect, test } from 'vitest';
import { hasCurrentMatcher, hookCommand, isEnabled, mergeHooks, parseSettings, removeHooks, SettingsParseError } from '../../src/install/settings';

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
    expect(s.hooks.PreToolUse[0].matcher).toBe('Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell');
    expect(s.hooks.UserPromptSubmit[0].matcher).toBeUndefined();
    expect(s.hooks.Stop[0].hooks[0].command).toBe('node "C:/ext/dist/hook.js" --claude-review Stop');
  });
  test('hasCurrentMatcher detects old installs and refreshes via merge', () => {
    const old = { hooks: { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: 'node "C:/ext/dist/hook.js" --claude-review PreToolUse' }] }] } };
    expect(hasCurrentMatcher(old)).toBe(false);
    expect(hasCurrentMatcher(mergeHooks(old, P))).toBe(true);
    expect(hasCurrentMatcher({})).toBe(false);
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

  test('user empty containers survive merge and remove of nothing', () => {
    expect(removeHooks({ hooks: {} })).toEqual({ hooks: {} });
    expect(removeHooks({ hooks: { Stop: [] } })).toEqual({ hooks: { Stop: [] } });
    expect(removeHooks({ hooks: { Stop: [{ hooks: [] }] } })).toEqual({ hooks: { Stop: [{ hooks: [] }] } });
    const m = mergeHooks({ hooks: { Notification: [] } }, P) as any;
    expect(m.hooks.Notification).toEqual([]);
    expect((removeHooks(m) as any).hooks.Notification).toEqual([]);
  });
  test('marker must be a whole argument', () => {
    const user = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mytool --claude-review-foo' }] }] } };
    expect(isEnabled(user)).toBe(false);
    expect(removeHooks(mergeHooks(user, P))).toEqual(user);
    expect((mergeHooks(user, P) as any).hooks.Stop).toHaveLength(2);
  });
  test('non-object hooks or non-array event throws', () => {
    expect(() => mergeHooks({ hooks: 5 }, P)).toThrow(SettingsParseError);
    expect(() => removeHooks({ hooks: [] })).toThrow(SettingsParseError);
    expect(() => mergeHooks({ hooks: null }, P)).toThrow(SettingsParseError);
    expect(() => mergeHooks({ hooks: { Stop: {} } }, P)).toThrow(SettingsParseError);
    expect(() => removeHooks({ hooks: { Stop: 'x' } })).toThrow(SettingsParseError);
  });
  test('mixed group keeps user hook, survives merge then remove', () => {
    const user = {
      hooks: {
        Stop: [{ matcher: 'x', hooks: [{ type: 'command', command: 'a' }, { type: 'command', command: 'b' }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] }],
      },
    };
    expect(removeHooks(mergeHooks(user, P))).toEqual(user);
    const mixed = JSON.parse(JSON.stringify(user));
    mixed.hooks.Stop[0].hooks.splice(1, 0, { type: 'command', command: hookCommand(P, 'Stop') });
    expect(removeHooks(mixed)).toEqual(user);
    expect(removeHooks(mergeHooks(mixed, P))).toEqual(user);
  });
});
