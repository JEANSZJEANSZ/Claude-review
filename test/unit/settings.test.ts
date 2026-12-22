import { describe, expect, test } from 'vitest';
import { allCommands, hasCurrentMatcher, hasTolerantCommand, hookCommand, hooksUpToDate, LOADER, isEnabled, mergeHooks, parseSettings, removeHooks, SettingsParseError, writeErrorHint } from '../../src/install/settings';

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
    expect(hookCommand('C:\\ext\\dist\\hook.js', 'Stop')).toBe(`node -e "${LOADER}" -- "C:/ext/dist/hook.js" --claude-review Stop`);
  });
  test('merge into empty settings adds 5 events', () => {
    const s = mergeHooks({}, P) as any;
    expect(Object.keys(s.hooks).sort()).toEqual(['PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'Stop', 'UserPromptSubmit']);
    expect(s.hooks.PreToolUse[0].matcher).toBe('Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|mcp__.*');
    expect(s.hooks.UserPromptSubmit[0].matcher).toBeUndefined();
    expect(s.hooks.Stop[0].hooks[0].command).toBe(`node -e "${LOADER}" -- "C:/ext/dist/hook.js" --claude-review Stop`);
  });
  test('hasCurrentMatcher detects old installs and refreshes via merge', () => {
    const old = { hooks: { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: 'node "C:/ext/dist/hook.js" --claude-review PreToolUse' }] }] } };
    expect(hasCurrentMatcher(old)).toBe(false);
    expect(hasCurrentMatcher(mergeHooks(old, P))).toBe(true);
    expect(hasCurrentMatcher({})).toBe(false);
  });
  test('install without PostToolUse is stale; merge adds it; removeHooks drops it', () => {
    const m = mergeHooks({}, P) as any;
    expect(m.hooks.PostToolUse[0].matcher).toBe('Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|mcp__.*');
    const noPost = JSON.parse(JSON.stringify(m));
    delete noPost.hooks.PostToolUse;
    expect(hasCurrentMatcher(noPost)).toBe(false);
    expect(hasCurrentMatcher(mergeHooks(noPost, P))).toBe(true);
    expect(removeHooks(m)).toEqual({});
  });
  test('install without PostToolUseFailure is stale; merge adds it with the tool matcher; removeHooks drops it', () => {
    const m = mergeHooks({}, P) as any;
    expect(m.hooks.PostToolUseFailure[0].matcher).toBe('Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|mcp__.*');
    expect(m.hooks.PostToolUseFailure[0].hooks[0].command).toBe(`node -e "${LOADER}" -- "C:/ext/dist/hook.js" --claude-review PostToolUseFailure`);
    const noFail = JSON.parse(JSON.stringify(m));
    delete noFail.hooks.PostToolUseFailure;
    expect(hasCurrentMatcher(noFail)).toBe(false);
    const refreshed = mergeHooks(noFail, P) as any;
    expect(hasCurrentMatcher(refreshed)).toBe(true);
    expect(refreshed.hooks.PostToolUseFailure).toHaveLength(1);
    expect(removeHooks(m)).toEqual({});
    const user = { hooks: { PostToolUseFailure: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'notify.sh' }] }] } };
    expect(removeHooks(mergeHooks(user, P))).toEqual(user);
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

describe('writeErrorHint', () => {
  test('EPERM/EACCES gets a next step', () => {
    const e = Object.assign(new Error("EPERM: operation not permitted, open 'x'"), { code: 'EPERM' });
    expect(writeErrorHint(e)).toBe("EPERM: operation not permitted, open 'x'. Close any editor showing .claude/settings.local.json and run Enable again");
    expect(writeErrorHint(new Error('EACCES: denied'))).toContain('run Enable again');
  });
  test('other errors pass through unchanged', () => {
    expect(writeErrorHint(new Error('ENOSPC: full'))).toBe('ENOSPC: full');
    expect(writeErrorHint('boom')).toBe('boom');
  });
});

describe('old and new command shapes', () => {
  const oldCmd = 'node "C:/ext/dist/hook.js" --claude-review Stop';
  const oldSettings = { hooks: { Stop: [{ hooks: [{ type: 'command', command: oldCmd }] }] } };
  test('isEnabled and allCommands see both shapes', () => {
    expect(isEnabled(oldSettings)).toBe(true);
    expect(allCommands(oldSettings)).toEqual([oldCmd]);
    const n = mergeHooks({}, P);
    expect(isEnabled(n)).toBe(true);
    expect(allCommands(n)).toHaveLength(5);
  });
  test('removeHooks removes both shapes', () => {
    expect(removeHooks(oldSettings)).toEqual({});
    expect(removeHooks(mergeHooks({}, P))).toEqual({});
  });
  test('hasTolerantCommand: false for an old install, true after merge, false when any one of ours is old, false with none', () => {
    expect(hasTolerantCommand(oldSettings)).toBe(false);
    expect(hasTolerantCommand({})).toBe(false);
    const n = mergeHooks(oldSettings, P) as any;
    expect(hasTolerantCommand(n)).toBe(true);
    n.hooks.Stop[0].hooks.push({ type: 'command', command: oldCmd });
    expect(hasTolerantCommand(n)).toBe(false);
  });
  test('merge over an old install replaces it and keeps other hooks', () => {
    const withMine = { hooks: { Stop: [{ hooks: [{ type: 'command', command: oldCmd }, { type: 'command', command: 'echo mine' }] }] } };
    const n = mergeHooks(withMine, P) as any;
    expect(allCommands(n).every((c) => c.startsWith('node -e '))).toBe(true);
    expect(JSON.stringify(n)).toContain('echo mine');
  });
});

describe('hooksUpToDate (activation refresh)', () => {
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();
  const want = norm('C:/ext');
  const oldSettings = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "C:/ext/dist/hook.js" --claude-review Stop' }] }] } };
  test('an old-shape install is refreshed once: after the rewrite the next activation changes nothing', () => {
    const old = mergeHooks({}, P) as any;
    for (const ev of Object.keys(old.hooks)) old.hooks[ev][0].hooks[0].command = `node "${P}" --claude-review ${ev}`;
    expect(hooksUpToDate(old, want, norm)).toBe(false);
    const once = mergeHooks(old, P);
    expect(hooksUpToDate(once, want, norm)).toBe(true);
    expect(JSON.stringify(mergeHooks(once, P))).toBe(JSON.stringify(once));
  });
  test('the current shape in the right extension folder is left alone; another folder is refreshed', () => {
    expect(hooksUpToDate(mergeHooks({}, P), want, norm)).toBe(true);
    expect(hooksUpToDate(mergeHooks({}, 'C:/other/dist/hook.js'), want, norm)).toBe(false);
  });
  test('refresh keeps hooks that are not ours', () => {
    const s = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }, ...oldSettings.hooks.Stop[0].hooks] }] } };
    const out = mergeHooks(s, P) as any;
    expect(JSON.stringify(out)).toContain('echo mine');
    expect(hooksUpToDate(out, want, norm)).toBe(true);
  });
});

describe('turn-end events (Claude Code 2.1.335 and later)', () => {
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();
  const want = norm('C:/ext');
  const five = ['PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'Stop', 'UserPromptSubmit'];
  const eight = ['Interrupt', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionEnd', 'Stop', 'StopFailure', 'UserPromptSubmit'];
  const events = (s: object) => Object.keys((s as any).hooks).sort();
  test('turnEnd false or absent writes exactly the five events; true writes eight', () => {
    expect(events(mergeHooks({}, P, { turnEnd: false }))).toEqual(five);
    expect(JSON.stringify(mergeHooks({}, P, { turnEnd: false }))).toBe(JSON.stringify(mergeHooks({}, P)));
    expect(events(mergeHooks({}, P, { turnEnd: true }))).toEqual(eight);
  });
  test('the new entries have no matcher; only SessionEnd has a timeout', () => {
    const h = (mergeHooks({}, P, { turnEnd: true }) as any).hooks;
    for (const ev of ['Interrupt', 'StopFailure']) expect(h[ev]).toEqual([{ hooks: [{ type: 'command', command: hookCommand(P, ev as 'Interrupt') }] }]);
    expect(h.SessionEnd).toEqual([{ hooks: [{ type: 'command', command: hookCommand(P, 'SessionEnd'), timeout: 10 }] }]);
    expect(JSON.stringify(h.Stop)).not.toContain('timeout');
  });
  test('merging twice gives the same file; remove takes all eight away and keeps the user hooks', () => {
    const user = { hooks: { SessionEnd: [{ matcher: 'clear', hooks: [{ type: 'command', command: 'echo bye' }] }] } };
    const once = mergeHooks(user, P, { turnEnd: true });
    expect(JSON.stringify(mergeHooks(once, P, { turnEnd: true }))).toBe(JSON.stringify(once));
    expect(removeHooks(once)).toEqual(user);
  });
  test('an editor that does not ask for the turn-end events keeps those that are there, with its own path', () => {
    const other = 'D:/other editor/hook.js';
    const again = mergeHooks(mergeHooks({}, P, { turnEnd: true }), other);
    expect(JSON.stringify(again)).toBe(JSON.stringify(mergeHooks({}, other, { turnEnd: true })));
    const one = mergeHooks({}, P, { turnEnd: true }) as any;
    one.hooks.Interrupt = [{ hooks: [{ type: 'command', command: 'echo mine' }] }]; // the user's own hook does not count
    delete one.hooks.StopFailure;
    const merged = mergeHooks(one, other) as any;
    expect(merged.hooks.Interrupt).toEqual(one.hooks.Interrupt);
    expect(events(merged)).toEqual(eight.filter((ev) => ev !== 'StopFailure'));
  });
  test('hooksUpToDate: a missing new event counts only when it is wanted; one that is there but not wanted is fine', () => {
    const with5 = mergeHooks({}, P);
    const with8 = mergeHooks({}, P, { turnEnd: true }) as any;
    expect(hooksUpToDate(with5, want, norm, { turnEnd: true })).toBe(false);
    expect(hooksUpToDate(with5, want, norm, { turnEnd: false })).toBe(true);
    expect(hooksUpToDate(with8, want, norm, { turnEnd: true })).toBe(true);
    expect(hooksUpToDate(with8, want, norm, { turnEnd: false })).toBe(true);
    expect(hooksUpToDate(with8, want, norm)).toBe(true);
    for (const ev of ['Interrupt', 'StopFailure', 'SessionEnd']) {
      const one = JSON.parse(JSON.stringify(with8));
      one.hooks[ev] = [{ hooks: [{ type: 'command', command: 'echo mine' }] }]; // the user's own hook does not count
      expect(hooksUpToDate(one, want, norm, { turnEnd: true })).toBe(false);
    }
  });
});

describe('removeHooks with a predicate', () => {
  const vs = 'node "C:/u/.vscode/extensions/x/dist/hook.js" --claude-review Stop';
  const cu = 'node "C:/u/.cursor/extensions/x/dist/hook.js" --claude-review Stop';
  const mk = (): object => ({
    permissions: { allow: ['Bash'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: vs }, { type: 'command', command: cu }, { type: 'command', command: 'echo mine' }] }] },
  });
  test('a predicate that rejects everything returns an equal copy', () => {
    const s = mk();
    const out = removeHooks(s, () => false);
    expect(out).toEqual(s);
    expect(out).not.toBe(s);
  });
  test('removes only entries the predicate accepts, keeping other entries of ours and the user hooks', () => {
    const out = removeHooks(mk(), (c) => c.includes('/.vscode/')) as any;
    expect(out.hooks.Stop[0].hooks.map((h: any) => h.command)).toEqual([cu, 'echo mine']);
    expect(out.permissions).toEqual({ allow: ['Bash'] });
  });
  test('default removes every entry of ours', () => {
    const out = removeHooks(mk()) as any;
    expect(out.hooks.Stop[0].hooks.map((h: any) => h.command)).toEqual(['echo mine']);
  });
});
