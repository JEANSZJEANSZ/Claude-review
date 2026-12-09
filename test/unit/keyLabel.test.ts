import { describe, expect, test } from 'vitest';
import { keyLabel, keyFor } from '../../src/ui/keyLabel';

describe('keyLabel', () => {
  test('Windows/Linux text', () => {
    expect(keyLabel('ctrl+alt+y', false)).toBe('Ctrl+Alt+Y');
    expect(keyLabel('shift+alt+f5', false)).toBe('Shift+Alt+F5');
  });
  test('macOS symbols', () => {
    expect(keyLabel('ctrl+alt+n', true)).toBe('⌃⌥N');
    expect(keyLabel('cmd+shift+f5', true)).toBe('⌘⇧F5');
  });
  test('keyFor reads the contributed default, mac override on mac', () => {
    const kb = [
      { command: 'a', key: 'ctrl+alt+y' },
      { command: 'b', key: 'ctrl+alt+n', mac: 'cmd+alt+n' },
    ];
    expect(keyFor(kb, 'a', false)).toBe('Ctrl+Alt+Y');
    expect(keyFor(kb, 'b', false)).toBe('Ctrl+Alt+N');
    expect(keyFor(kb, 'b', true)).toBe('⌘⌥N');
    expect(keyFor(kb, 'zzz', false)).toBe('');
  });
});
