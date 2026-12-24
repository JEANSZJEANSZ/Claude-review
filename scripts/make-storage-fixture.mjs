// Makes the stored data that test/unit/formatFreeze.test.ts reads: for each older version, its own hook is built from
// its commit and run, as Claude Code runs it, on an invented project in a temporary folder. What it stored is saved in
// test/fixtures/storage/<version>/, with the paths of this computer replaced by placeholders.
//
//   node scripts/make-storage-fixture.mjs
//
// The result is committed. Run it again only to add a version: a new run writes new times and ids.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(repo, 'test', 'fixtures', 'storage');
const VERSIONS = { '0.4.1': '54a8de1', '0.5.0': '9f9546b', '0.6.0': 'b004426', '0.7.1': 'd367f6c', '0.8.0': '8d0495b' };

const bytes = (text) => Buffer.from(text, 'utf8');
const BOM = '\ufeff';
// Lower case only: on Windows the id of a file is made from its name in lower case, elsewhere from the name as it is.
const START = {
  'src/first.txt': bytes('first\n'),
  'src/app.ts': bytes('export const a = 1;\nexport const b = 2;\n'),
  'docs/my café.md': bytes('# café\n\nun thé\n'),
  'windows.txt': bytes(`${BOM}one\r\ntwo\r\nthree\r\n`),
  'logo.bin': Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02, 0xff, 0x00, 0x10]),
  'old.txt': bytes('to be deleted\n'),
  'data.txt': bytes('1\n2\n3\n'),
};

const git = (args) => execFileSync('git', args, { cwd: repo, maxBuffer: 1 << 26 });

async function buildHook(commit, work) {
  const tar = path.join(work, 'src.tar');
  git(['archive', '--format=tar', '-o', tar, commit, 'src']);
  execFileSync('tar', ['-xf', 'src.tar'], { cwd: work });
  const hook = path.join(work, 'dist', 'hook.js');
  await build({
    entryPoints: [path.join(work, 'src', 'hook', 'hook.ts')],
    outfile: hook,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'error',
    nodePaths: [path.join(repo, 'node_modules')],
  });
  return hook;
}

function writeFiles(dir, files) {
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(dir, rel);
    if (data === null) rmSync(file, { force: true });
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, data);
    }
  }
}

function filesUnder(dir, rel = '') {
  return readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const name = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? filesUnder(dir, name) : [name];
  });
}

/** Every way a path can be written in a stored file, longest first. */
function spellings(p) {
  const forward = p.replace(/\\/g, '/');
  const all = [p, forward, JSON.stringify(p).slice(1, -1)];
  return [...new Set([...all, ...all.map((s) => s.toLowerCase())])].sort((a, b) => b.length - a.length);
}

const b64 = (data) => (data === null ? null : data.toString('base64'));

async function makeFixture(version, commit, tmp) {
  const work = path.join(tmp, `v${version}`);
  const project = path.join(work, 'demo-workspace');
  const home = path.join(work, 'review-home');
  const user = path.join(work, 'user');
  for (const d of [project, home, user]) mkdirSync(d, { recursive: true });
  const hook = await buildHook(commit, work);
  writeFiles(project, START);

  // Nothing of the real user is read or written: not the settings of Git, not the review data.
  const env = { ...process.env, CLAUDE_REVIEW_HOME: home, CLAUDE_PROJECT_DIR: project, HOME: user, USERPROFILE: user, GIT_CONFIG_NOSYSTEM: '1' };
  delete env.XDG_CONFIG_HOME;
  const run = (event, session, input = {}) => {
    const r = spawnSync(process.execPath, [hook, '--claude-review', event], {
      input: JSON.stringify({ session_id: session, cwd: project, hook_event_name: event, ...input }),
      env,
      cwd: project,
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (r.status !== 0) throw new Error(`${version} ${event} failed: ${r.status} ${r.stderr}`);
  };
  let call = 0;
  const tool = (session, name, input, change) => {
    const tool_use_id = `toolu_demo_${++call}`;
    run('PreToolUse', session, { tool_name: name, tool_input: input, tool_use_id });
    writeFiles(project, change);
    run('PostToolUse', session, { tool_name: name, tool_input: input, tool_use_id });
  };
  const edit = (session, rel, data, name = 'Edit') => tool(session, name, { file_path: path.join(project, rel) }, { [rel]: data });
  const session = 'demo-session-1';

  // The first prompt is interrupted: versions without that event never hear of its end.
  run('UserPromptSubmit', session, { prompt: 'Change the first file' });
  const first = bytes('first, changed\n');
  edit(session, 'src/first.txt', first);
  run('Interrupt', session);

  const before = { ...START, 'src/first.txt': first };
  const edited = {
    'src/app.ts': bytes('export const a = 10;\nexport const b = 2;\nexport const c = 3;\n'),
    'docs/my café.md': bytes('# café\n\ndeux thés\n'),
    'windows.txt': bytes(`${BOM}one\r\n2\r\nthree\r\nfour\r\n`),
  };
  const created = bytes('brand new\n');
  const shell = {
    'logo.bin': Buffer.from([0x89, 0x50, 0x00, 0x03, 0x04, 0xfe, 0x00]),
    'old.txt': null,
    'data.txt': bytes('1\n2\n3\n4\n'),
    'made by shell.txt': bytes('from the shell\n'),
  };
  run('UserPromptSubmit', session, { prompt: 'Update the demo files' });
  for (const [rel, data] of Object.entries(edited)) edit(session, rel, data);
  edit(session, 'new.txt', created, 'Write');
  tool(session, 'Bash', { command: 'sh update.sh' }, shell);
  run('Stop', session);

  const now = { ...before, ...edited, 'new.txt': created, ...shell };
  const ids = readdirSync(home).filter((n) => /^[0-9a-f]{16}$/.test(n));
  if (ids.length !== 1) throw new Error(`${version}: ${ids.length} storage folders`);
  const storage = path.join(home, ids[0]);

  const pending = readdirSync(path.join(storage, 'baselines'))
    .map((n) => JSON.parse(readFileSync(path.join(storage, 'baselines', n), 'utf8')).relPath)
    .sort();
  const changed = [...Object.keys(edited), 'new.txt', ...Object.keys(shell)];
  const lost = changed.filter((rel) => !pending.includes(rel));
  if (lost.length) throw new Error(`${version}: no copy of ${lost.join(', ')}`);
  const extra = pending.filter((rel) => !changed.includes(rel) && rel !== 'src/first.txt');
  if (extra.length) throw new Error(`${version}: unexpected copies of ${extra.join(', ')}`);
  const history = existsSync(path.join(storage, 'history')) ? readdirSync(path.join(storage, 'history')).length : 0;

  const target = path.join(out, version);
  rmSync(target, { recursive: true, force: true });
  // The shadow repositories are large and hold author data; the log and the locks are not data.
  const kept = filesUnder(storage).filter((n) => !/^shadow|^hook\.log$|\.lock|\.tmp$/.test(n));
  for (const name of kept) {
    let text = readFileSync(path.join(storage, name), 'utf8');
    for (const [real, placeholder] of [[storage, '<STORAGE>'], [home, '<HOME>'], [project, '<PROJECT>']]) {
      for (const s of spellings(real)) text = text.split(s).join(placeholder);
    }
    mkdirSync(path.dirname(path.join(target, 'storage', name)), { recursive: true });
    writeFileSync(path.join(target, 'storage', name), text);
  }
  const rels = [...new Set([...Object.keys(before), ...Object.keys(now)])];
  const manifest = {
    version,
    commit,
    history,
    pending,
    files: Object.fromEntries(
      rels.map((rel) => [rel, { start: b64(START[rel] ?? null), before: b64(before[rel] ?? null), now: b64(now[rel] ?? null) }]),
    ),
  };
  writeFileSync(path.join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${version}: ${kept.length} files, ${pending.length} pending, ${history} in history`);
}

/** No name or folder of this computer may be in a file that goes into the repository. */
function checkNothingPrivate(tmp) {
  const secrets = [os.userInfo().username, os.hostname(), os.homedir(), tmp, repo]
    .filter((s) => s && s.length > 2)
    .flatMap(spellings)
    .map((s) => s.toLowerCase());
  const found = [];
  let total = 0;
  for (const name of filesUnder(out)) {
    const raw = readFileSync(path.join(out, name));
    total += raw.length;
    const text = raw.toString('utf8').toLowerCase();
    if (secrets.some((s) => text.includes(s))) found.push(name);
  }
  if (found.length) {
    rmSync(out, { recursive: true, force: true });
    throw new Error(`A detail of this computer was left in ${found.join(', ')}. The fixtures were deleted.`);
  }
  if (total > 300 * 1024) throw new Error(`The fixtures are too large: ${total} bytes`);
  console.log(`${total} bytes, nothing private found`);
}

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'cr-fixture-')));
try {
  mkdirSync(out, { recursive: true });
  for (const [version, commit] of Object.entries(VERSIONS)) await makeFixture(version, commit, tmp);
  writeFileSync(path.join(out, '.gitattributes'), '* -text\n');
  checkNothingPrivate(tmp);
} finally {
  // A detached warm-up of git can still hold a file for a moment.
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
