// Build claude-reviewer-<version>-store.vsix, the package for the Visual Studio Marketplace and Open VSX.
//
//   npm run package:store
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStorePackage } from './lib/storePackage.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// The same build as `npm run package`. One fixed command line; a shell is needed to start npm on Windows.
if (spawnSync('npm run vscode:prepublish', { cwd: root, shell: true, stdio: 'inherit' }).status !== 0) {
  console.error('package-store: the build failed.');
  process.exit(1);
}
const file = `${pkg.name}-${pkg.version}-store.vsix`;
await buildStorePackage(root, join(root, file));
console.log(`Built ${file}`);
