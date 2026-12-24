// The package for the extension stores: the same files, but the copy is marked so that it never asks the update site.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createVSIX, listFiles, PackageManager } from '@vscode/vsce';

/** package.json of the store package, without changing `pkg`. */
export function storeManifest(pkg) {
  const manifest = structuredClone(pkg);
  manifest.claudeReviewStore = true;
  // Stores refuse or ignore a private package. The build already happened, and the temporary folder could not repeat it.
  delete manifest.private;
  delete manifest.scripts?.['vscode:prepublish'];
  for (const group of [manifest.contributes?.configuration ?? []].flat()) {
    for (const key of Object.keys(group.properties ?? {})) {
      if (key.startsWith('claudeReview.update.')) delete group.properties[key];
    }
  }
  return manifest;
}

/** Packages the already built project at `root` into `out`. Works on a temporary copy, so `root` stays as it is. */
export async function buildStorePackage(root, out) {
  const stage = mkdtempSync(join(tmpdir(), 'claude-review-store-'));
  try {
    // The dependencies are bundled into dist/. listFiles has its own option for that.
    const files = await listFiles({ cwd: root, packageManager: PackageManager.None });
    for (const file of [...files, ...(existsSync(join(root, '.vscodeignore')) ? ['.vscodeignore'] : [])]) {
      mkdirSync(dirname(join(stage, file)), { recursive: true });
      copyFileSync(join(root, file), join(stage, file));
    }
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    writeFileSync(join(stage, 'package.json'), JSON.stringify(storeManifest(pkg), null, 2) + '\n');
    await createVSIX({ cwd: stage, packagePath: resolve(out), dependencies: false, allowMissingRepository: true, skipLicense: true });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
