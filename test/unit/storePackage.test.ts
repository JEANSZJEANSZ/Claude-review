import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildStorePackage, storeManifest } from '../../scripts/lib/storePackage.mjs';

const { readZip } = createRequire(import.meta.url)('@vscode/vsce/out/zip.js');

const manifest = () => ({
  name: 'demo',
  publisher: 'demo-pub',
  version: '1.2.3',
  private: true,
  engines: { vscode: '^1.90.0' },
  main: './dist/extension.js',
  dependencies: { 'demo-not-installed': '^1.0.0' },
  activationEvents: ['onStartupFinished'],
  scripts: { 'vscode:prepublish': 'exit 1', 'vscode:uninstall': 'node ./dist/uninstall.js' },
  contributes: {
    configuration: {
      title: 'Demo',
      properties: {
        'claudeReview.update.mode': { type: 'string' },
        'claudeReview.update.url': { type: 'string' },
        'claudeReview.trackBash': { type: 'boolean' },
      },
    },
  },
});

describe('storeManifest', () => {
  it('sets the flag, drops the update settings and leaves the original alone', () => {
    const original = manifest();
    const store = storeManifest(original);
    expect(store.claudeReviewStore).toBe(true);
    expect(Object.keys(store.contributes.configuration.properties)).toEqual(['claudeReview.trackBash']);
    expect(store.scripts).toEqual({ 'vscode:uninstall': 'node ./dist/uninstall.js' });
    expect(store.private).toBeUndefined();
    expect(original).toEqual(manifest());
  });
  it('handles settings in several groups', () => {
    const store = storeManifest({ contributes: { configuration: [{ properties: { 'claudeReview.update.url': {}, a: {} } }] } });
    expect(store.contributes.configuration[0].properties).toEqual({ a: {} });
  });
});

describe('buildStorePackage', () => {
  let root = '';
  beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'cr-store-'))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('packages the same files with the changed manifest and never touches package.json', async () => {
    const source = JSON.stringify(manifest(), null, 2);
    writeFileSync(join(root, 'package.json'), source);
    writeFileSync(join(root, 'README.md'), '# Demo\n');
    writeFileSync(join(root, 'LICENSE'), 'MIT\n');
    writeFileSync(join(root, '.vscodeignore'), '**\n!package.json\n!README.md\n!LICENSE\n!dist/extension.js\n');
    mkdirSync(join(root, 'dist'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'dist', 'extension.js'), 'exports.x = 1;\n');
    writeFileSync(join(root, 'src', 'extension.ts'), 'export const x = 1;\n');

    const out = join(root, 'demo-1.2.3-store.vsix');
    await buildStorePackage(root, out);

    const files: Map<string, Buffer> = await readZip(out, () => true);
    const names = [...files.keys()];
    expect(names).toContain('extension/dist/extension.js');
    expect(names.some((n) => n.includes('src/'))).toBe(false);
    expect(JSON.parse(files.get('extension/package.json')!.toString('utf8')).claudeReviewStore).toBe(true);
    expect(files.get('extension/dist/extension.js')!.toString('utf8')).toBe('exports.x = 1;\n');
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(source);
  }, 60000);
});
