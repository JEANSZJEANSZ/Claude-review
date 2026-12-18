// Entry for `vscode:uninstall`. Runs with plain node (no vscode API): removes this editor's hook entries from
// every known project. Never throws and always exits 0, so an uninstall is never blocked.
import * as path from 'node:path';
import { ownCommandFilter, removeHooksEverywhere } from './install/removeAll';

async function main(): Promise<void> {
  try {
    await removeHooksEverywhere({ shouldRemove: ownCommandFilter(path.resolve(__dirname, '..')), deadlineMs: 10000 });
  } catch {
    // nothing useful to do; do not block the uninstall
  }
}

main().then(
  () => process.exit(0),
  () => process.exit(0),
);
