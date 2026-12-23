// Opt-in live scoring of "Edit with Claude" against test/fixtures/edit.
// Uses the owner's Claude plan (npm run eval:edit). Not part of vitest or CI.
//   node scripts/eval-edit.mjs [--only NN] [--dry-run]
// --dry-run makes no Claude call: it runs the known good answers through the
// pipeline and the checks, and verifies that the unchanged code fails them.
// Env: CLAUDE_PATH (CLI path), EDIT_EVAL_MODEL (default "sonnet").
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(root, 'test', 'fixtures', 'edit');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : undefined;
const TOTAL = 15;
const MIN_PASS = 14;
const CONTEXT_LINES = 60;
const AT_ONCE = 5;

// Temp dirs are removed at the end; only these two, created below.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-edit-'));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-edit-cwd-'));
function cleanup() {
  for (const d of [tmp, cwd]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

// Bundle the real pipeline (TypeScript) into a temp CommonJS file.
const posix = (p) => p.replace(/\\/g, '/');
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(
  entry,
  [
    `export { editSelection } from '${posix(path.join(root, 'src/edit/inlineEdit.ts'))}';`,
    `export { runClaude, findClaude, NOT_FOUND } from '${posix(path.join(root, 'src/commitMsg/claudeCli.ts'))}';`,
  ].join('\n'),
);
const bundle = path.join(tmp, 'pipeline.cjs');
await esbuild.build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', target: 'node18', outfile: bundle, logLevel: 'error' });
const { editSelection, runClaude, findClaude, NOT_FOUND } = createRequire(import.meta.url)(bundle);

/** The request as the command would build it for whole selected lines. */
function request(c) {
  const lines = fs.readFileSync(path.join(fixtureDir, c.file), 'utf8').replace(/\r\n/g, '\n').split(/(?<=\n)/);
  return {
    relPath: `src/${c.file.replace(/^\d+-|\.txt$/g, '')}`,
    languageId: c.language,
    instruction: c.instruction,
    before: lines.slice(Math.max(0, c.from - 1 - CONTEXT_LINES), c.from - 1).join(''),
    selection: lines.slice(c.from - 1, c.to).join(''),
    after: lines.slice(c.to, c.to + CONTEXT_LINES).join(''),
  };
}

/** Why the replacement is wrong; empty when it passes. */
function failures(check, text) {
  const bare = (t) => t.replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
  const out = [];
  if (check.equals !== undefined && bare(text) !== bare(check.equals)) out.push('not the expected text');
  for (const p of check.must ?? []) if (!new RegExp(p, 'm').test(text)) out.push(`lacks /${p}/`);
  for (const p of check.mustNot ?? []) if (new RegExp(p, 'm').test(text)) out.push(`has /${p}/`);
  return out;
}

const cases = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'cases.json'), 'utf8'));
const problems = [];
if (cases.length !== TOTAL) problems.push(`fixtures: ${cases.length}, want ${TOTAL}`);
if (new Set(cases.map((c) => c.language)).size < 3) problems.push('fixtures: fewer than 3 languages');
for (const c of cases) if (!fs.existsSync(path.join(fixtureDir, c.file))) problems.push(`missing fixture ${c.file}`);

let selected = cases;
if (only !== undefined) {
  selected = cases.filter((c) => c.name.startsWith(`${only.padStart(2, '0')}-`));
  if (selected.length === 0) problems.push(`--only ${only}: no such fixture`);
}

function fail() {
  console.error('PROBLEMS:\n' + problems.map((p) => `  ${p}`).join('\n'));
  cleanup();
  process.exit(1);
}
if (problems.length) fail();

const model = process.env.EDIT_EVAL_MODEL || 'sonnet';

if (dryRun) {
  console.log(`dry run: ${selected.length} fixture(s), no Claude call`);
  for (const c of selected) {
    const req = request(c);
    const run = async () => ({ ok: true, structured: { replacement: c.good, explanation: 'known good answer' }, costUsd: null });
    const r = await editSelection(req, { bin: { command: 'unused' }, model, cwd, run });
    const bad = 'error' in r ? [r.error] : failures(c.check, r.replacement);
    if (bad.length) problems.push(`${c.name}: the good answer fails: ${bad.join(', ')}`);
    if (failures(c.check, req.selection).length === 0) problems.push(`${c.name}: the unchanged code passes the check`);
    console.log(`  ${c.name.padEnd(28)} ${c.language.padEnd(12)} lines ${c.from}-${c.to}`);
  }
  if (problems.length) fail();
  cleanup();
  console.log('dry run OK');
  process.exit(0);
}

function whichOnPath(name) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() || undefined : undefined;
}
function extensionPaths() {
  const out = [];
  for (const dir of ['.vscode', '.cursor']) {
    const ext = path.join(os.homedir(), dir, 'extensions');
    let names = [];
    try {
      names = fs.readdirSync(ext);
    } catch {
      /* no such folder */
    }
    for (const n of names) if (/^anthropic\.claude-code-/i.test(n)) out.push(path.join(ext, n));
  }
  return out;
}
const bin = findClaude({
  setting: process.env.CLAUDE_PATH ?? '',
  extensionPaths: extensionPaths(),
  platform: process.platform,
  exists: (p) => fs.existsSync(p),
  which: whichOnPath,
  readFile: (p) => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return undefined;
    }
  },
});

if (!bin) {
  console.error(`${NOT_FOUND} Set CLAUDE_PATH to override.`);
  cleanup();
  process.exit(1);
}

console.log(`model ${model}, ${selected.length} fixture(s), cli ${bin.command}`);
let passed = 0;
let cost = 0;
async function score(c) {
  let caseCost = 0;
  const run = async (b, a) => {
    const r = await runClaude(b, a);
    if (r.ok) caseCost += r.costUsd ?? 0;
    return r;
  };
  const r = await editSelection(request(c), { bin, model, cwd, run });
  cost += caseCost;
  const bad = 'error' in r ? [r.error] : failures(c.check, r.replacement);
  if (bad.length === 0) passed++;
  console.log(`${c.name.padEnd(28)} ${bad.length ? `FAIL ${bad.join(', ')}` : 'ok'}  $${caseCost.toFixed(4)}`);
  if (bad.length && !('error' in r)) console.log(r.replacement.replace(/^/gm, '    | '));
}
const queue = [...selected];
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) await score(c);
  }),
);
cleanup();

// A --only run has to pass each case it ran; the threshold applies to the full set.
const need = only === undefined ? MIN_PASS : selected.length;
console.log(`\npassed ${passed}/${selected.length}  cost $${cost.toFixed(4)}`);
console.log(passed >= need ? 'PASS' : 'FAIL');
process.exit(passed >= need ? 0 : 1);
