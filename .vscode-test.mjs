import { defineConfig } from '@vscode/test-cli';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Open a throwaway copy of the fixture so tests can write .claude/ freely.
const ws = mkdtempSync(join(tmpdir(), 'claude-review-ws-'));
cpSync('test/fixtures/ws', ws, { recursive: true });
// Keep baselines out of the real ~/.claude-review.
const home = mkdtempSync(join(tmpdir(), 'claude-review-home-'));

export default defineConfig({
  files: 'out/**/*.test.js',
  extensionDevelopmentPath: '.',
  workspaceFolder: ws,
  env: { CLAUDE_REVIEW_HOME: home },
  mocha: { ui: 'tdd', timeout: 20000 },
});
