// Collects the diff a commit message is written from. Runs git without a
// shell (execFile with an args array). No `vscode` import.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { whichOnPath } from './which';

export interface DiffInput {
  source: 'staged' | 'working';
  /** `git diff --stat` output: summary line plus at most 200 file rows, plus untracked lines. */
  stat: string;
  diff: string;
  /** Files left out of `diff`, each as `path (reason)`. */
  omitted: string[];
  /** Last 20 commit subjects, newest first; [] when the repo has no HEAD. */
  recentSubjects: string[];
}

export const PER_FILE_LINES = 200;
export const TOTAL_CHARS = 60_000;
const UNTRACKED_MAX_FILES = 20;
const UNTRACKED_MAX_LINES = 50;
/** Bytes read from an untracked file; enough for 50 lines of normal text. */
const UNTRACKED_READ_BYTES = 32 * 1024;

const LOCK_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
]);

/**
 * Secret-looking basenames, any case: `.env*`, `*.pem`, `*.key`, `*.p12`,
 * `*.pfx`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `credentials.json`,
 * `.npmrc`, `.netrc`. Never send content, only the name.
 */
const SECRET_NAME = /^(\.env.*|.*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519).*|credentials\.json|\.npmrc|\.netrc)$/;
function isSecretName(file: string): boolean {
  return SECRET_NAME.test(path.posix.basename(file.replace(/\\/g, '/')).toLowerCase());
}

function skipReason(file: string): string | null {
  const base = path.posix.basename(file).toLowerCase();
  if (isSecretName(file)) return 'secret file, name only';
  if (LOCK_FILES.has(base)) return 'lock file';
  if (/\.min\.(js|css)$/.test(base)) return 'minified';
  return null;
}

/** Strips git's C-style quoting from a path, enough to recognise the name. */
function unquote(p: string): string {
  const t = p.trim();
  if (t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1).replace(/\\(.)/g, '$1');
  return t;
}

/** The file a `diff --git` section is about (new name, else old name). */
function sectionPath(lines: string[]): string {
  for (const l of lines) {
    if (l.startsWith('+++ ') && !l.startsWith('+++ /dev/null')) return unquote(l.slice(4)).replace(/^b\//, '');
    if (l.startsWith('@@')) break;
  }
  for (const l of lines) {
    if (l.startsWith('--- ') && !l.startsWith('--- /dev/null')) return unquote(l.slice(4)).replace(/^a\//, '');
    if (l.startsWith('@@')) break;
  }
  const head = lines[0].slice('diff --git '.length);
  const m = /^"?a\/.*?"? "?b\/(.*?)"?$/.exec(head);
  return m ? m[1] : head;
}

/**
 * Every path a section names before its first hunk: both header paths,
 * `rename/copy from/to`, `---` and `+++`. A rename or copy of a `.env*` file
 * must be caught by its old name too.
 */
function sectionPaths(lines: string[]): string[] {
  const out: string[] = [];
  const m = /^diff --git "?a\/(.*?)"? "?b\/(.*?)"?$/.exec(lines[0]);
  if (m) out.push(m[1], m[2]);
  for (const l of lines.slice(1)) {
    if (l.startsWith('@@')) break;
    const r = /^(?:rename|copy) (?:from|to) (.+)$/.exec(l);
    if (r) out.push(unquote(r[1]));
    else if (/^(---|\+\+\+) /.test(l) && !l.endsWith('/dev/null')) out.push(unquote(l.slice(4)).replace(/^[ab]\//, ''));
  }
  return out;
}

const MAX_LINE_CHARS = 500;

function capLine(l: string): string {
  return l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)} … (line cut, ${l.length - MAX_LINE_CHARS} more chars)` : l;
}

function splitSections(raw: string): string[][] {
  const sections: string[][] = [];
  let cur: string[] | null = null;
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = [line];
      sections.push(cur);
    } else if (cur) {
      cur.push(line);
    }
  }
  // The final split leaves an empty string after the trailing newline.
  for (const s of sections) while (s.length > 1 && s[s.length - 1] === '') s.pop();
  return sections;
}

/**
 * Keeps the header and at most `perFileLines` content lines (hunk headers
 * don't count); every kept line is cut at MAX_LINE_CHARS characters.
 */
function capSection(lines: string[], perFileLines: number): string[] {
  const firstHunk = lines.findIndex((l) => l.startsWith('@@'));
  if (firstHunk < 0) return lines.map(capLine);
  const out = lines.slice(0, firstHunk).map(capLine);
  let kept = 0;
  let dropped = 0;
  for (const l of lines.slice(firstHunk)) {
    const isHunk = l.startsWith('@@');
    if (kept >= perFileLines) {
      if (!isHunk) dropped++;
      continue;
    }
    out.push(capLine(l));
    if (!isHunk) kept++;
  }
  if (dropped > 0) out.push(`… (${dropped} more lines)`);
  return out;
}

/**
 * Drops lock, minified, binary and `.env*` sections (named in `omitted`),
 * caps each file at `perFileLines` content lines and each line at 500
 * characters, and keeps the total within `totalChars`: a file that does not
 * fit is named in `omitted` and later, smaller files are still tried.
 */
export function trimDiff(
  rawDiff: string,
  perFileLines: number,
  totalChars: number,
  /** Extra paths to treat as `.env*`: renames or copies of one (see envCopies). */
  secretPaths: ReadonlySet<string> = new Set(),
): { diff: string; omitted: string[] } {
  const omitted: string[] = [];
  let diff = '';
  for (const lines of splitSections(rawDiff)) {
    const file = sectionPath(lines);
    // Belt and braces with --no-renames: any path of the section counts.
    const env = sectionPaths(lines).find((f) => isSecretName(f) || secretPaths.has(f));
    if (env !== undefined || isSecretName(file)) {
      omitted.push(`${env ?? file} (secret file, name only)`);
      continue;
    }
    const reason = skipReason(file);
    if (reason) {
      omitted.push(`${file} (${reason})`);
      continue;
    }
    if (lines.some((l) => /^Binary files .* differ$/.test(l) || l === 'GIT binary patch')) {
      omitted.push(`${file} (binary)`);
      continue;
    }
    const text = capSection(lines, perFileLines).join('\n') + '\n';
    if (diff.length + text.length > totalChars) {
      omitted.push(`${file} (diff too large)`);
      continue;
    }
    diff += text;
  }
  return { diff, omitted };
}

/**
 * Destinations of renames and copies whose source is a `.env*` file, from
 * `git diff --name-status -z -M -C`. With --no-renames such a destination is
 * a plain new file holding the secret content, so it must be name only too.
 */
export function envCopies(nameStatusZ: string): Set<string> {
  const out = new Set<string>();
  const t = nameStatusZ.split('\0');
  for (let i = 0; i < t.length; ) {
    const status = t[i];
    if (/^[RC]\d*$/.test(status)) {
      const from = t[i + 1] ?? '';
      const to = t[i + 2] ?? '';
      if (isSecretName(from) || out.has(from)) out.add(to);
      i += 3;
    } else if (/^[A-Z]\d*$/.test(status)) {
      i += 2;
    } else {
      i += 1;
    }
  }
  return out;
}

/**
 * The repository is a folder that somebody may have downloaded, and its own `.git/config` can name programs that git runs.
 * These switch that off: the file system monitor and hooks here, filters in `filterOverrides`, textconv and external diffs
 * by the diff flags.
 */
const SAFE_CONFIG = ['-c', 'core.quotepath=off', '-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null'];

function execGit(repoRoot: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const git = whichOnPath(process.platform === 'win32' ? 'git.exe' : 'git');
    if (!git) return reject(new Error('Git was not found. Install Git, then restart the editor.'));
    // A partial clone fetches missing content by itself, with the programs its config names: no protocol is allowed.
    const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1' };
    execFile(
      git,
      [...SAFE_CONFIG, ...args],
      { cwd: repoRoot, env, shell: false, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) reject(Object.assign(new Error(String(stderr).trim() || err.message), { exitCode: err.code }));
        else resolve(String(stdout));
      },
    );
  });
}

/** Git ends with 1 when no setting matches. */
const noneFound = (e: unknown): string => {
  if ((e as { exitCode?: unknown }).exitCode === 1) return '';
  throw e;
};

/**
 * `-c` arguments that switch off the filters which the repository's own config defines. Filters of the user's and the
 * system's config (Git LFS as installed) stay.
 */
async function filterOverrides(repoRoot: string): Promise<string[]> {
  const list = ['config', '--null', '--name-only', '--includes'];
  const match = ['--get-regexp', '^filter\\.'];
  let names: string[];
  try {
    const out = (await execGit(repoRoot, [...list, '--show-scope', ...match]).catch(noneFound)).split('\0');
    names = out.filter((_, i) => i % 2 === 1 && (out[i - 1] === 'local' || out[i - 1] === 'worktree'));
  } catch {
    // Git before 2.26 cannot say where a setting comes from.
    names = (await execGit(repoRoot, [...list, '--local', ...match]).catch(noneFound)).split('\0');
  }
  const drivers = new Set(
    names.filter((n) => /\.(clean|smudge|process)$/.test(n)).map((n) => n.slice('filter.'.length, n.lastIndexOf('.'))),
  );
  return [...drivers].flatMap((d) => {
    // `-c` splits at the first "=", so such a filter cannot be switched off.
    if (d.includes('=')) {
      throw new Error("This repository's git config runs a program on its files (a filter), so no commit message was written. Remove the filter from .git/config, or write the message yourself.");
    }
    return ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((v) => ['-c', `filter.${d}.${v}`]);
  });
}

/** Runs git with an args array and no shell. */
export function runGit(repoRoot: string): (args: string[]) => Promise<string> {
  let overrides: Promise<string[]> | undefined;
  return async (args) => {
    overrides ??= filterOverrides(repoRoot);
    return execGit(repoRoot, [...(await overrides), ...args]);
  };
}

function lines(text: string): string[] {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
}

/** Control characters (newline, tab, …) in a name would break the section format. */
function display(file: string): string {
  return file.replace(/[\u0000-\u001f\u007f]/g, '?');
}

/**
 * An untracked file as a synthetic "new file" diff section with its first
 * 50 lines. `.env*` files and anything that is not a regular file (symlinks
 * could point outside the repo) are never read.
 */
function untrackedSection(repoRoot: string, file: string): string {
  const name = display(file);
  const head = [`diff --git a/${name} b/${name}`, 'new file mode 100644'];
  const binary = [...head, `Binary files /dev/null and b/${name} differ`].join('\n') + '\n';
  if (skipReason(file)) return head.join('\n') + '\n';
  let buf: Buffer;
  try {
    const full = path.join(repoRoot, file);
    if (!fs.lstatSync(full).isFile()) return binary;
    // lstat only checks the last component: a symlinked or junctioned folder
    // on the way could still lead outside the repo.
    const root = fs.realpathSync(repoRoot);
    const real = fs.realpathSync(full);
    if (real !== root && !real.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return binary;
    const fd = fs.openSync(full, 'r');
    try {
      buf = Buffer.alloc(UNTRACKED_READ_BYTES);
      buf = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return binary;
  }
  if (buf.includes(0)) return binary;
  const body = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
  if (body[body.length - 1] === '') body.pop();
  const shown = body.slice(0, UNTRACKED_MAX_LINES);
  const out = [...head, '--- /dev/null', `+++ b/${name}`, `@@ -0,0 +1,${shown.length} @@`, ...shown.map((l) => `+${l}`)];
  if (body.length > UNTRACKED_MAX_LINES) out.push(`… (more lines not shown)`);
  return out.join('\n') + '\n';
}

export const MAX_LIST = 100;
export const MAX_STAT_ROWS = 200;

/** Keeps the `N files changed` summary line and at most MAX_STAT_ROWS file rows. */
export function capStat(stat: string): string {
  const all = stat.split('\n');
  const trailing = all[all.length - 1] === '' ? '\n' : '';
  if (trailing) all.pop();
  const hasSummary = all.length > 0 && /^\s*\d+ files? changed/.test(all[all.length - 1]);
  const summary = hasSummary ? all.pop()! : undefined;
  if (all.length <= MAX_STAT_ROWS) return stat;
  const out = [...all.slice(0, MAX_STAT_ROWS), `… (${all.length - MAX_STAT_ROWS} more files)`];
  if (summary !== undefined) out.push(summary);
  return out.join('\n') + trailing;
}

/** First `max` entries, then `… and N more[ what]`. */
export function capList(items: string[], max: number, what = ''): string[] {
  if (items.length <= max) return items;
  return [...items.slice(0, max), `… and ${items.length - max} more${what ? ` ${what}` : ''}`];
}

// --no-renames: a renamed `.env` must show up as a delete of `.env` (caught by
// name) plus an add, never as a rename hunk whose context is the old content.
// Fixed prefixes so user config (diff.noprefix, diff.mnemonicPrefix) cannot
// change the paths the filters see.
// No program of the project's config is run (external diff, textconv), and git does not look into a submodule's files,
// which would read that folder's config too.
const NO_PROGRAMS = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--submodule=short'];
const DIFF_FLAGS = ['--no-color', ...NO_PROGRAMS, '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
const STAT_FLAGS = ['--no-color', ...NO_PROGRAMS, '--no-renames'];
// Only to find renames/copies of `.env*` files; never sent to the model.
const RENAME_FLAGS = ['--name-status', '-z', '-M', '-C', '--find-copies-harder', ...NO_PROGRAMS];

/**
 * Staged changes when anything is staged; otherwise unstaged changes plus
 * untracked files. Returns null when there is nothing to commit.
 */
export async function collectDiff(
  repoRoot: string,
  git: (args: string[]) => Promise<string> = runGit(repoRoot),
): Promise<DiffInput | null> {
  const recent = git(['log', '-n', '20', '--format=%s', '--no-show-signature']).then(lines, () => [] as string[]);
  // Avoid an unhandled rejection warning if an earlier await throws.
  recent.catch(() => undefined);

  const staged = lines(await git(['diff', '--cached', '--name-only', '--no-renames', '--ignore-submodules=dirty']));
  if (staged.length > 0) {
    const stat = await git(['diff', '--cached', '--stat=200', ...STAT_FLAGS]);
    const raw = await git(['diff', '--cached', ...DIFF_FLAGS]);
    const secret = envCopies(await git(['diff', '--cached', ...RENAME_FLAGS]));
    const { diff, omitted } = trimDiff(raw, PER_FILE_LINES, TOTAL_CHARS, secret);
    return { source: 'staged', stat: capStat(stat), diff, omitted: capList(omitted, MAX_LIST), recentSubjects: await recent };
  }

  const changed = lines(await git(['diff', '--name-only', '--no-renames', '--ignore-submodules=dirty']));
  // -z: names are NUL-separated and unquoted, so odd names survive intact.
  const untracked = (await git(['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter((f) => f.length > 0);
  if (changed.length === 0 && untracked.length === 0) return null;

  let stat = changed.length > 0 ? await git(['diff', '--stat=200', ...STAT_FLAGS]) : '';
  let raw = changed.length > 0 ? await git(['diff', ...DIFF_FLAGS]) : '';
  const secret = changed.length > 0 ? envCopies(await git(['diff', ...RENAME_FLAGS])) : new Set<string>();
  const extra: string[] = [];
  if (untracked.length > 0) {
    if (stat && !stat.endsWith('\n')) stat += '\n';
    const statLines = untracked.map((f) => ` ${display(f)} | new file (untracked)`);
    stat += capList(statLines, MAX_LIST, 'untracked files').join('\n') + '\n';
    if (raw && !raw.endsWith('\n')) raw += '\n';
    for (const f of untracked.slice(0, UNTRACKED_MAX_FILES)) raw += untrackedSection(repoRoot, f);
    for (const f of untracked.slice(UNTRACKED_MAX_FILES)) extra.push(`${display(f)} (untracked, not shown)`);
  }
  const { diff, omitted } = trimDiff(raw, PER_FILE_LINES, TOTAL_CHARS, secret);
  return { source: 'working', stat: capStat(stat), diff, omitted: capList([...omitted, ...extra], MAX_LIST), recentSubjects: await recent };
}
