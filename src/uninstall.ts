// Entry for `vscode:uninstall`. Runs with plain node (no vscode API): removes this editor's hook entries from
// every known project. Never throws and always exits 0, so an uninstall is never blocked.
import * as path from 'node:path';
import { otherVersionPresent, ownCommandFilter, removeHooksEverywhere } from './install/removeAll';

async function main(): Promise<void> {
  try {
    const here = path.resolve(__dirname, '..');
    // Another version folder next to ours: probably an update or a downgrade, not an uninstall. Leave the hooks.
    if (otherVersionPresent(here)) return;
    await removeHooksEverywhere({ shouldRemove: ownCommandFilter(here), deadlineMs: 10000 });
  } catch {
    // nothing useful to do; do not block the uninstall
  }
}

main().then(
  () => process.exit(0),
  () => process.exit(0),
);
