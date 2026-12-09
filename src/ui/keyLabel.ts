const MAC: Record<string, string> = { ctrl: '⌃', alt: '⌥', shift: '⇧', cmd: '⌘', meta: '⌘', win: '⌘' };
const WIN: Record<string, string> = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', cmd: 'Win', meta: 'Win', win: 'Win' };

/** Display text of a package.json key string: `Ctrl+Alt+Y`, or `⌃⌥Y` on macOS. */
export function keyLabel(key: string, mac: boolean): string {
  const parts = key.toLowerCase().split('+');
  const names = parts.map((p) => (mac ? MAC : WIN)[p] ?? p.toUpperCase());
  return mac ? names.join('') : names.join('+');
}

/** Label of the contributed default keybinding for `command` ('' when there is none). */
export function keyFor(bindings: ReadonlyArray<{ command: string; key: string; mac?: string }>, command: string, mac: boolean): string {
  const b = bindings.find((x) => x.command === command);
  return b ? keyLabel(mac && b.mac ? b.mac : b.key, mac) : '';
}
