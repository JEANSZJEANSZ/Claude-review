// Opt-in live scoring of the commit-message pipeline against test/fixtures/commit.
// Uses the owner's Claude plan (npm run eval:commit). Not part of vitest or CI.
//   node scripts/eval-commit.mjs [--only NN] [--dry-run]
// Env: CLAUDE_PATH (CLI path), COMMIT_EVAL_MODEL (default "haiku").
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(root, 'test', 'fixtures', 'commit');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : undefined;

const EXPECTED_MIX = { feat: 4, fix: 4, refactor: 3, docs: 2, test: 2, chore: 2, perf: 1, build: 1, style: 1 };
const EXPECTED_BREAKING = 2;
const MIN_TYPES = 17;

const SUBJECTS = [
  'feat(ui): add a refresh button to the sidebar',
  'fix(parser): handle empty input',
  'refactor(core): split the loader into two modules',
  'docs: explain the release steps',
  'test(cache): cover eviction order',
  'chore: update dependencies',
  'feat(api): add pagination to list calls',
  'fix(queue): retry failed jobs once',
  'perf(search): skip duplicate lookups',
  'build: bundle with esbuild',
];

// Temp dirs are removed at the end; only these two, created below.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-commit-'));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-commit-cwd-'));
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
    `export { generateMessage } from '${posix(path.join(root, 'src/commitMsg/generate.ts'))}';`,
    `export { findClaude, NOT_FOUND } from '${posix(path.join(root, 'src/commitMsg/claudeCli.ts'))}';`,
    `export { detectStyle, validate } from '${posix(path.join(root, 'src/commitMsg/format.ts'))}';`,
  ].join('\n'),
);
const bundle = path.join(tmp, 'pipeline.cjs');
await esbuild.build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', target: 'node18', outfile: bundle, logLevel: 'error' });
const { generateMessage, findClaude, NOT_FOUND, detectStyle, validate } = createRequire(import.meta.url)(bundle);

// Fixtures.
const expected = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'expected.json'), 'utf8'));
const problems = [];
const mix = {};
for (const e of expected) mix[e.type] = (mix[e.type] ?? 0) + 1;
for (const [t, n] of Object.entries(EXPECTED_MIX)) if (mix[t] !== n) problems.push(`mix: ${t} is ${mix[t] ?? 0}, want ${n}`);
for (const t of Object.keys(mix)) if (!(t in EXPECTED_MIX)) problems.push(`mix: unexpected type ${t}`);
const breakingN = expected.filter((e) => e.breaking).length;
if (expected.length !== 20) problems.push(`fixtures: ${expected.length}, want 20`);
if (breakingN !== EXPECTED_BREAKING) problems.push(`breaking: ${breakingN}, want ${EXPECTED_BREAKING}`);
for (const e of expected) if (!fs.existsSync(path.join(fixtureDir, e.file))) problems.push(`missing fixture ${e.file}`);

let selected = expected;
if (only !== undefined) {
  selected = expected.filter((e) => e.file.startsWith(`${only.padStart(2, '0')}-`));
  if (selected.length === 0) problems.push(`--only ${only}: no such fixture`);
}

const model = process.env.COMMIT_EVAL_MODEL || 'haiku';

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

function statOf(diff) {
  const files = [];
  let cur = null;
  for (const l of diff.split('\n')) {
    const m = /^diff --git a\/(.*?) b\/(.*)$/.exec(l);
    if (m) {
      cur = { name: m[2], add: 0, del: 0 };
      files.push(cur);
      continue;
    }
    if (!cur || l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) cur.add++;
    else if (l.startsWith('-')) cur.del++;
  }
  const lines = files.map((f) => ` ${f.name} | ${f.add + f.del} ${'+'.repeat(Math.min(f.add, 20))}${'-'.repeat(Math.min(f.del, 20))}`);
  lines.push(` ${files.length} file${files.length === 1 ? '' : 's'} changed`);
  return lines.join('\n') + '\n';
}

// Header and footer of the final message back to a draft, so `validate` runs on what was produced.
function reparse(message, style) {
  const head = message.split('\n')[0];
  const m = /^([a-z]+)(\(([^)]+)\))?(!)?: (.*)$/.exec(head);
  const footer = /^BREAKING CHANGE: (.*)$/m.exec(message);
  const breaking = Boolean(m?.[4]) || Boolean(footer);
  const draft = {
    type: m?.[1] ?? 'chore',
    scope: m?.[3] ?? null,
    subject: m ? m[5] : head,
    body: [],
    breaking: footer ? footer[1] : breaking ? 'breaking' : null,
  };
  const errors = m ? validate(draft, style) : ['Header does not match type(scope): subject.'];
  return { type: m?.[1] ?? '?', scope: m?.[3] ?? null, breaking, errors };
}

if (dryRun) {
  console.log(`dry run: ${selected.length} fixture(s), model ${model}, no Claude call`);
  console.log(`mix: ${Object.entries(mix).map(([t, n]) => `${t}=${n}`).join(' ')}; breaking=${breakingN}`);
  console.log(`claude CLI: ${bin ? [bin.command, ...(bin.prefixArgs ?? [])].join(' ') : `NOT FOUND (${NOT_FOUND})`}`);
  console.log(`style from fixed subjects: ${JSON.stringify(detectStyle(SUBJECTS))}`);
  for (const e of selected) {
    const f = path.join(fixtureDir, e.file);
    const n = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').length : 0;
    console.log(`  ${e.file.padEnd(40)} want ${e.type}${e.scope ? `(${e.scope})` : ''}${e.breaking ? '!' : ''}  ${n} lines`);
  }
  cleanup();
  if (problems.length) {
    console.log('PROBLEMS:\n' + problems.map((p) => `  ${p}`).join('\n'));
    process.exit(1);
  }
  console.log('dry run OK');
  process.exit(0);
}

if (problems.length) {
  console.error('PROBLEMS:\n' + problems.map((p) => `  ${p}`).join('\n'));
  cleanup();
  process.exit(1);
}
if (!bin) {
  console.error(`${NOT_FOUND} Set CLAUDE_PATH to override.`);
  cleanup();
  process.exit(1);
}

const style = detectStyle(SUBJECTS);
const pad = (s, n) => String(s).padEnd(n);
console.log(`model ${model}, ${selected.length} fixture(s), cli ${bin.command}`);
console.log([pad('file', 38), pad('type exp/act', 18), pad('scope exp/act', 22), pad('brk e/a', 8), pad('validate', 10), pad('retry', 6), pad('fixed', 6), 'cost'].join(' '));

let typeOk = 0;
let scopeOk = 0;
let breakOk = 0;
let cost = 0;
let failed = 0;
for (const e of selected) {
  const diff = fs.readFileSync(path.join(fixtureDir, e.file), 'utf8');
  const collect = async () => ({ source: 'staged', stat: statOf(diff), diff, omitted: [], recentSubjects: SUBJECTS });
  const r = await generateMessage(cwd, { bin, model, withBody: true, cwd, collect });
  if ('error' in r) {
    failed++;
    console.log(`${pad(e.file, 38)} ERROR ${r.error}`);
    continue;
  }
  const a = reparse(r.message, style);
  if (a.type === e.type) typeOk++;
  if (a.scope === e.scope) scopeOk++;
  if (e.breaking && a.breaking) breakOk++;
  if (a.errors.length > 0) failed++;
  cost += r.costUsd ?? 0;
  console.log(
    [
      pad(e.file, 38),
      pad(`${e.type}/${a.type}`, 18),
      pad(`${e.scope ?? '-'}/${a.scope ?? '-'}`, 22),
      pad(`${e.breaking ? 1 : 0}/${a.breaking ? 1 : 0}`, 8),
      pad(a.errors.length ? a.errors.join(' ') : 'ok', 10),
      pad(r.retried ? 'yes' : 'no', 6),
      pad(r.autoFixed ? 'yes' : 'no', 6),
      r.costUsd === null ? '-' : `$${r.costUsd.toFixed(4)}`,
    ].join(' '),
  );
  console.log(`    ${r.message.split('\n')[0]}`);
}

const n = selected.length;
const breakWant = selected.filter((e) => e.breaking).length;
console.log(`\ntypes ${typeOk}/${n}  scopes ${scopeOk}/${n}  breaking flagged ${breakOk}/${breakWant}  invalid ${failed}  cost $${cost.toFixed(4)}`);
cleanup();

// A --only run checks validity only; the thresholds apply to the full set.
const full = only === undefined;
const fail = failed > 0 || (full && (typeOk < MIN_TYPES || breakOk < EXPECTED_BREAKING));
console.log(fail ? 'FAIL' : 'PASS');
process.exit(fail ? 1 : 0);
