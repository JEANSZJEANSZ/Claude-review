// Entry for `vscode:uninstall`. Runs with plain node (no vscode API): removes this editor's hook entries from
// every known project. Never throws and always exits 0, so an uninstall is never blocked.
import * as path from 'node:path';
import { otherVersionPresent, ownCommandFilter, removeHooksEverywhere } from './install/removeAll';

async function main(): Promise<void> {
  try {
    // The path the script was started with, which is how the editor knows this extension (and recorded it).
    // __dirname has links resolved: when the version folder is a link, that can be another editor's folder.
    const here = path.resolve(path.dirname(process.argv[1] || __filename), '..');
    // Another version folder next to ours: probably an update or a downgrade, not an uninstall. Leave the hooks.
    if (otherVersionPresent(here)) return;
    // VS Code kills this script 5 s after it launched it: stop before that, between two projects. Node's own start
    // counts too.
    await removeHooksEverywhere({ shouldRemove: ownCommandFilter(here, { links: true }), deadlineMs: 4000 - process.uptime() * 1000 });
  } catch {
    // nothing useful to do; do not block the uninstall
  }
}

main().then(
  () => process.exit(0),
  () => process.exit(0),
);
