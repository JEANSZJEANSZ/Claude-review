import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { collectDiff, envCopies, trimDiff } from '../../src/commitMsg/diffInput';

const PER_FILE = 200;
const TOTAL = 60_000;

function section(file: string, lines: number, prefix = '+'): string {
  const out = [
    `diff --git a/${file} b/${file}`,
    'index 0000000..1111111 100644',
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,0 +1,${lines} @@`,
  ];
  for (let i = 0; i < lines; i++) out.push(`${prefix}line ${i} of ${file}`);
  return out.join('\n') + '\n';
}

function binarySection(file: string): string {
  return [`diff --git a/${file} b/${file}`, 'index 0000000..1111111 100644', `Binary files a/${file} and b/${file} differ`].join('\n') + '\n';
}

describe('trimDiff', () => {
  test.each([
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'Cargo.lock',
    'poetry.lock',
    'composer.lock',
    'web/app.min.js',
    'web/app.min.css',
    'sub/dir/package-lock.json',
  ])('drops lock or minified file %s with a reason', (file) => {
    const raw = section('src/a.ts', 3) + section(file, 5);
    const { diff, omitted } = trimDiff(raw, PER_FILE, TOTAL);
    expect(diff).toContain('src/a.ts');
    expect(diff).not.toContain(`line 0 of ${file}`);
    expect(omitted).toHaveLength(1);
    expect(omitted[0]).toMatch(new RegExp(`^${file.replace(/[.*]/g, '\\$&')} \\(.+\\)$`));
  });

  test('drops a Binary files section', () => {
    const raw = section('src/a.ts', 2) + binarySection('media/logo.png');
    const { diff, omitted } = trimDiff(raw, PER_FILE, TOTAL);
    expect(diff).not.toContain('logo.png');
    expect(omitted).toEqual(['media/logo.png (binary)']);
  });

  test.each(['.env', '.env.local', 'config/.env.production'])('lists %s by name only, never content', (file) => {
    const raw = section(file, 3).replace(/line \d+ of/g, 'SECRET_TOKEN=abc');
    const { diff, omitted } = trimDiff(raw, PER_FILE, TOTAL);
    expect(diff).not.toContain('SECRET_TOKEN');
    expect(diff).not.toContain(file);
    expect(omitted).toHaveLength(1);
    expect(omitted[0].startsWith(`${file} (`)).toBe(true);
  });

  test.each(['.envrc', '.env-local', '.env_prod', '.ENV', 'cfg/.Env.Local', '.environment.ts'])(
    'treats any basename starting with .env (%s) as name only',
    (file) => {
      const { diff, omitted } = trimDiff(section(file, 2), PER_FILE, TOTAL);
      expect(diff).toBe('');
      expect(omitted).toEqual([`${file} (secret file, name only)`]);
    },
  );

  test('a renamed .env is caught by its old name', () => {
    const raw = [
      'diff --git a/.env b/settings.conf',
      'similarity index 80%',
      'rename from .env',
      'rename to settings.conf',
      'index 1111111..2222222 100644',
      '--- a/.env',
      '+++ b/settings.conf',
      '@@ -2,3 +2,4 @@ API_KEY=hunter2',
      ' DB=x',
      '+NEW=1',
    ].join('\n') + '\n';
    const { diff, omitted } = trimDiff(raw + section('src/a.ts', 1), PER_FILE, TOTAL);
    expect(diff).not.toContain('hunter2');
    expect(diff).not.toContain('DB=x');
    expect(omitted).toEqual(['.env (secret file, name only)']);
  });

  test('a copy from .env is caught too', () => {
    const raw = ['diff --git a/.env b/x.conf', 'copy from .env', 'copy to x.conf', '@@ -1 +1 @@', '-K=secret', '+K=other'].join('\n');
    expect(trimDiff(raw, PER_FILE, TOTAL).diff).toBe('');
  });

  test('cuts each line at 500 characters with a marker', () => {
    const raw = ['diff --git a/data.json b/data.json', '--- a/data.json', '+++ b/data.json', '@@ -1 +1 @@', '+' + 'x'.repeat(2000)].join('\n');
    const { diff } = trimDiff(raw, PER_FILE, TOTAL);
    expect(diff).toContain('… (line cut, 1501 more chars)');
    expect(diff.length).toBeLessThan(700);
  });

  test('a huge single-line file that sorts first does not empty the diff', () => {
    const bundle = ['diff --git a/dist/bundle.js b/dist/bundle.js', '--- a/dist/bundle.js', '+++ b/dist/bundle.js', '@@ -1 +1 @@', '+' + 'y'.repeat(300_000)].join('\n') + '\n';
    const { diff } = trimDiff(bundle + section('src/app.ts', 10), PER_FILE, TOTAL);
    expect(diff).toContain('line 9 of src/app.ts');
    expect(diff).toContain('dist/bundle.js');
    expect(diff.length).toBeLessThanOrEqual(TOTAL);
  });

  test('a file that does not fit is omitted and later smaller files are still tried', () => {
    const { diff, omitted } = trimDiff(section('src/big.ts', 150) + section('src/small.ts', 2), PER_FILE, 3_000);
    expect(omitted).toEqual(['src/big.ts (diff too large)']);
    expect(diff).toContain('line 1 of src/small.ts');
  });

  test('drops a GIT binary patch section', () => {
    const raw = ['diff --git a/img.png b/img.png', 'index 1..2 100644', 'GIT binary patch', 'literal 10', 'abc'].join('\n');
    expect(trimDiff(raw, PER_FILE, TOTAL)).toEqual({ diff: '', omitted: ['img.png (binary)'] });
  });

  test('cuts a 450-line file at 200 with a marker', () => {
    const { diff, omitted } = trimDiff(section('src/big.ts', 450), PER_FILE, TOTAL);
    expect(omitted).toEqual([]);
    expect(diff).toContain('line 199 of src/big.ts');
    expect(diff).not.toContain('line 200 of src/big.ts');
    expect(diff).toContain('… (250 more lines)');
    expect(diff).toContain('diff --git a/src/big.ts b/src/big.ts');
  });

  test('a file of exactly 200 lines gets no marker', () => {
    const { diff } = trimDiff(section('src/ok.ts', 200), PER_FILE, TOTAL);
    expect(diff).not.toContain('more lines');
  });

  test('stops at the total and names every file that did not fit', () => {
    const files = Array.from({ length: 40 }, (_, i) => `src/f${i}.ts`);
    const raw = files.map((f) => section(f, 150)).join('');
    expect(raw.length).toBeGreaterThan(TOTAL);
    const { diff, omitted } = trimDiff(raw, PER_FILE, TOTAL);
    expect(diff.length).toBeLessThanOrEqual(TOTAL);
    const kept = files.filter((f) => diff.includes(`diff --git a/${f} b/${f}`));
    expect(kept.length).toBeGreaterThan(0);
    const dropped = files.filter((f) => !kept.includes(f));
    expect(dropped.length).toBeGreaterThan(0);
    for (const f of dropped) expect(omitted.some((o) => o.startsWith(`${f} (`))).toBe(true);
    expect(omitted).toHaveLength(dropped.length);
  });

  test('empty input gives empty output', () => {
    expect(trimDiff('', PER_FILE, TOTAL)).toEqual({ diff: '', omitted: [] });
  });
});

type Responses = Record<string, string | Error>;

/** Fake git keyed by the args joined with spaces; records every call. */
function fakeGit(responses: Responses) {
  const calls: string[][] = [];
  const git = async (args: string[]): Promise<string> => {
    calls.push(args);
    const key = Object.keys(responses).find((k) => args.join(' ').startsWith(k));
    if (key === undefined) throw new Error(`unexpected git ${args.join(' ')}`);
    const v = responses[key];
    if (v instanceof Error) throw v;
    return v;
  };
  return { git, calls };
}

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-commit-'));
  tmpDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

describe('collectDiff', () => {
  test('uses the staged diff when anything is staged', async () => {
    const { git, calls } = fakeGit({
      'diff --cached --name-only': 'src/a.ts\n',
      'diff --cached --stat': ' src/a.ts | 3 +++\n 1 file changed, 3 insertions(+)\n',
      'diff --cached': section('src/a.ts', 3),
      'log -n 20 --format=%s': 'feat: one\nfix: two\n',
    });
    const r = await collectDiff('/repo', git);
    expect(r).not.toBeNull();
    expect(r!.source).toBe('staged');
    expect(r!.stat).toContain('1 file changed');
    expect(r!.diff).toContain('line 0 of src/a.ts');
    expect(r!.recentSubjects).toEqual(['feat: one', 'fix: two']);
    expect(calls.some((c) => c[0] === 'ls-files')).toBe(false);
    expect(calls.some((c) => c[0] === 'diff' && !c.includes('--cached'))).toBe(false);
  });

  test('uses the working diff plus untracked files when nothing is staged', async () => {
    const big = Array.from({ length: 80 }, (_, i) => `row ${i}`).join('\n') + '\n';
    const dir = tmpRepo({ 'notes/new.md': big, '.env.local': 'API_KEY=hunter2\n' });
    const { git } = fakeGit({
      'diff --cached --name-only': '',
      'diff --name-only': 'src/b.ts\n',
      'ls-files -z --others --exclude-standard': 'notes/new.md\0.env.local\0',
      'diff --stat': ' src/b.ts | 2 ++\n',
      'diff': section('src/b.ts', 2),
      'log -n 20 --format=%s': 'Initial commit\n',
    });
    const r = await collectDiff(dir, git);
    expect(r!.source).toBe('working');
    expect(r!.diff).toContain('line 0 of src/b.ts');
    expect(r!.diff).toContain('diff --git a/notes/new.md b/notes/new.md');
    expect(r!.diff).toContain('new file mode');
    expect(r!.diff).toContain('+row 0');
    expect(r!.diff).toContain('+row 49');
    expect(r!.diff).not.toContain('+row 50');
    expect(r!.diff).not.toContain('hunter2');
    expect(r!.omitted.some((o) => o.startsWith('.env.local ('))).toBe(true);
    expect(r!.stat).toContain('src/b.ts');
    expect(r!.stat).toContain('notes/new.md');
  });

  test('shows at most 20 untracked files and names the rest', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 25; i++) files[`n/f${String(i).padStart(2, '0')}.txt`] = `content ${i}\n`;
    const dir = tmpRepo(files);
    const { git } = fakeGit({
      'diff --cached --name-only': '',
      'diff --name-only': '',
      'ls-files -z --others --exclude-standard': Object.keys(files).join('\0') + '\0',
      'diff --stat': '',
      'diff': '',
      'log -n 20 --format=%s': '',
    });
    const r = await collectDiff(dir, git);
    expect(r!.source).toBe('working');
    expect(r!.diff).toContain('+content 19');
    expect(r!.diff).not.toContain('+content 20');
    for (let i = 20; i < 25; i++) expect(r!.omitted.some((o) => o.startsWith(`n/f${i}.txt (`))).toBe(true);
  });

  test('gives null when there is nothing to commit', async () => {
    const { git } = fakeGit({
      'diff --cached --name-only': '',
      'diff --name-only': '',
      'ls-files -z --others --exclude-standard': '',
      'log -n 20 --format=%s': 'feat: x\n',
    });
    expect(await collectDiff('/repo', git)).toBeNull();
  });

  test('an empty repo with no HEAD gives recentSubjects []', async () => {
    const { git } = fakeGit({
      'diff --cached --name-only': 'a.txt\n',
      'diff --cached --stat': ' a.txt | 1 +\n',
      'diff --cached': section('a.txt', 1),
      'log -n 20 --format=%s': new Error("fatal: your current branch 'main' does not have any commits yet"),
    });
    const r = await collectDiff('/repo', git);
    expect(r!.recentSubjects).toEqual([]);
    expect(r!.source).toBe('staged');
  });

  test('never reads through a symlinked or junctioned folder', async () => {
    const dir = tmpRepo({});
    const outside = tmpRepo({ 'secret.txt': 'TOP SECRET\n' });
    // A junction needs no privileges on Windows; elsewhere this is a dir symlink.
    fs.symlinkSync(outside, path.join(dir, 'linkdir'), 'junction');
    const { git } = fakeGit({
      'diff --cached --name-only': '',
      'diff --name-only': '',
      'ls-files -z --others --exclude-standard': 'linkdir\0linkdir/secret.txt\0',
      'diff --stat': '',
      'diff': '',
      'log -n 20 --format=%s': '',
    });
    const r = await collectDiff(dir, git);
    expect(r!.diff).not.toContain('TOP SECRET');
  });
});

describe('collectDiff with real git', { timeout: 30_000 }, () => {
  test('reads staged changes from a real repository without a shell', async () => {
    const { execFileSync } = await import('node:child_process');
    const dir = tmpRepo({ 'a.txt': 'one\n' });
    const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    try {
      g('init', '-q');
    } catch {
      return; // git not installed
    }
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'a.txt');
    let r = await collectDiff(dir);
    expect(r!.source).toBe('staged');
    expect(r!.recentSubjects).toEqual([]);
    expect(r!.diff).toContain('+one');
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'feat: first "quoted" & stuff');
    expect(await collectDiff(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    r = await collectDiff(dir);
    expect(r!.source).toBe('working');
    expect(r!.recentSubjects).toEqual(['feat: first "quoted" & stuff']);
    expect(r!.diff).toContain('+two');
  });
});

describe('collectDiff limits and odd names', () => {
  const emptyWorking = {
    'diff --cached --name-only': '',
    'diff --name-only': '',
    'diff --stat': '',
    'diff': '',
    'log -n 20 --format=%s': '',
  };

  test('caps untracked stat lines and omitted entries at 100 each', async () => {
    const names = Array.from({ length: 5000 }, (_, i) => `node_modules/pkg${i}/index.js`);
    const { git } = fakeGit({ ...emptyWorking, 'ls-files -z --others --exclude-standard': names.join('\0') + '\0' });
    const r = await collectDiff(tmpRepo({}), git);
    const statLines = r!.stat.trimEnd().split('\n');
    expect(statLines).toHaveLength(101);
    expect(statLines[100]).toBe('… and 4900 more untracked files');
    expect(r!.omitted).toHaveLength(101);
    expect(r!.omitted[100]).toBe('… and 4900 more');
    const { userPrompt } = await import('../../src/commitMsg/prompt');
    expect(userPrompt(r!).length).toBeLessThan(20_000);
  });

  test('a staged omitted list is capped too', async () => {
    const raw = Array.from({ length: 150 }, (_, i) => binarySection(`img/${i}.png`)).join('');
    const { git } = fakeGit({
      'diff --cached --name-only': 'img/0.png\n',
      'diff --cached --stat': '',
      'diff --cached': raw,
      'log -n 20 --format=%s': '',
    });
    const r = await collectDiff('/repo', git);
    expect(r!.omitted).toHaveLength(101);
    expect(r!.omitted[100]).toBe('… and 50 more');
  });

  test('an untracked file with a NUL byte is binary', async () => {
    const dir = tmpRepo({ 'blob.dat': 'ab\0cd\n' });
    const { git } = fakeGit({ ...emptyWorking, 'ls-files -z --others --exclude-standard': 'blob.dat\0' });
    const r = await collectDiff(dir, git);
    expect(r!.diff).toBe('');
    expect(r!.omitted).toEqual(['blob.dat (binary)']);
  });

  test('untracked names are NUL-separated and a newline in a name cannot forge a section', async () => {
    const dir = tmpRepo({ ' lead.txt': 'hello\n' });
    const { git } = fakeGit({ ...emptyWorking, 'ls-files -z --others --exclude-standard': ' lead.txt\0evil\ndiff --git a/x b/x\0' });
    const r = await collectDiff(dir, git);
    expect(r!.diff).toContain('diff --git a/ lead.txt b/ lead.txt');
    expect(r!.diff).toContain('+hello');
    expect(r!.diff).not.toMatch(/^diff --git a\/x b\/x$/m);
    expect(r!.stat).toContain(' evil?diff --git a/x b/x | new file (untracked)');
  });

  test('passes --no-renames and fixed prefixes to every diff call', async () => {
    const { git, calls } = fakeGit({
      'diff --cached --name-only': 'a\n',
      'diff --cached --stat': '',
      'diff --cached': '',
      'log -n 20 --format=%s': '',
    });
    await collectDiff('/repo', git);
    for (const c of calls.filter((c) => c[0] === 'diff' && !c.includes('--name-status'))) expect(c).toContain('--no-renames');
    const full = calls.find((c) => c[0] === 'diff' && !c.includes('--name-only') && !c.some((a) => a.startsWith('--stat')));
    expect(full).toEqual(expect.arrayContaining(['--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/']));
  });
});

describe('envCopies', () => {
  test('finds rename and copy destinations of .env files, chained', () => {
    const z = ['R090', '.env', 'settings.conf', 'M', 'src/a.ts', 'C100', 'settings.conf', 'b.conf', 'R100', 'x.ts', 'y.ts', ''].join('\0');
    expect([...envCopies(z)].sort()).toEqual(['b.conf', 'settings.conf']);
  });
});

describe('collectDiff with real git: renamed .env', { timeout: 30_000 }, () => {
  test('git mv .env settings.conf plus an edit never sends the API_KEY value', async () => {
    const { execFileSync } = await import('node:child_process');
    const env = 'FIRST=1\nAPI_KEY=hunter2\nDB=x\nPORT=1\nHOST=y\nUSER=z\n';
    const dir = tmpRepo({ '.env': env, 'app.ts': 'export {};\n' });
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'diff.renames=true', ...args], { cwd: dir, stdio: 'pipe' });
    try {
      g('init', '-q');
    } catch {
      return; // git not installed
    }
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    g('mv', '.env', 'settings.conf');
    fs.writeFileSync(path.join(dir, 'settings.conf'), env + 'NEW=1\n');
    g('add', '-A');
    const r = await collectDiff(dir);
    expect(r!.source).toBe('staged');
    const { userPrompt } = await import('../../src/commitMsg/prompt');
    const all = JSON.stringify(r) + userPrompt(r!);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('API_KEY=');
    expect(r!.omitted).toContain('.env (secret file, name only)');
  });
});

describe('collectDiff with real git: verbatim copy of an unchanged .env', { timeout: 30_000 }, () => {
  test('cp .env settings.conf && git add settings.conf never sends the secret', async () => {
    const { execFileSync } = await import('node:child_process');
    const env = 'FIRST=1\nAPI_KEY=hunter2\nDB=x\n';
    const dir = tmpRepo({ '.env': env, 'app.ts': 'export {};\n' });
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' });
    try {
      g('init', '-q');
    } catch {
      return; // git not installed
    }
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    fs.copyFileSync(path.join(dir, '.env'), path.join(dir, 'settings.conf'));
    g('add', 'settings.conf');
    const r = await collectDiff(dir);
    expect(r!.source).toBe('staged');
    const { userPrompt } = await import('../../src/commitMsg/prompt');
    const all = JSON.stringify(r) + userPrompt(r!);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('API_KEY=');
    expect(r!.omitted).toContain('settings.conf (secret file, name only)');
  });
});

describe('secret file names', () => {
  test.each([
    'server.pem', 'certs/server.KEY', 'a.p12', 'a.pfx', 'id_rsa', 'id_rsa.pub', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'ssh/ID_ED25519.pub',
    'credentials.json', 'cfg/Credentials.json', '.npmrc', 'home/.netrc',
  ])('lists %s by name only', (file) => {
    const raw = section(file, 3).replace(/line \d+ of/g, 'SECRET_TOKEN');
    const { diff, omitted } = trimDiff(raw, PER_FILE, TOTAL);
    expect(diff).toBe('');
    expect(omitted).toEqual([`${file} (secret file, name only)`]);
  });

  test.each(['keyboard.ts', 'monkey.ts', 'src/key.ts', 'credentials.ts', 'pemfile.txt'])('does not treat %s as secret', (file) => {
    const { diff, omitted } = trimDiff(section(file, 2), PER_FILE, TOTAL);
    expect(diff).toContain(`line 0 of ${file}`);
    expect(omitted).toEqual([]);
  });

  test('a rename or copy of a pem is name only via envCopies', () => {
    const z = ['R100', 'old.pem', 'new.conf', 'C100', 'new.conf', 'copy.txt', ''].join('\0');
    expect([...envCopies(z)].sort()).toEqual(['copy.txt', 'new.conf']);
    const { diff, omitted } = trimDiff(section('new.conf', 2) + section('src/a.ts', 1), PER_FILE, TOTAL, envCopies(z));
    expect(diff).not.toContain('new.conf');
    expect(omitted).toEqual(['new.conf (secret file, name only)']);
  });

  test('an untracked id_rsa is listed but never read', async () => {
    const dir = tmpRepo({ id_rsa: '-----BEGIN PRIVATE KEY-----\nabc123\n', 'ok.txt': 'hello\n' });
    const { git } = fakeGit({
      'diff --cached --name-only': '',
      'diff --name-only': '',
      'diff --stat': '',
      'diff': '',
      'log -n 20 --format=%s': '',
      'ls-files -z --others --exclude-standard': 'id_rsa\0ok.txt\0',
    });
    const r = await collectDiff(dir, git);
    expect(JSON.stringify(r)).not.toContain('abc123');
    expect(JSON.stringify(r)).not.toContain('BEGIN PRIVATE');
    expect(r!.diff).toContain('hello');
    expect(r!.omitted).toContain('id_rsa (secret file, name only)');
  });
});

describe('stat cap', () => {
  const emptyBase = { 'diff --cached --name-only': 'a\n', 'diff --cached': '', 'log -n 20 --format=%s': '' };
  test('keeps the summary line and 200 rows, then says how many more', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ` src/f${i}.ts | 1 +`);
    const stat = rows.join('\n') + '\n 500 files changed, 500 insertions(+)\n';
    const { git } = fakeGit({ 'diff --cached --stat': stat, 'diff --cached --name-status': '', ...emptyBase });
    const r = await collectDiff('/repo', git);
    const out = r!.stat.trimEnd().split('\n');
    expect(out).toHaveLength(202);
    expect(out[199]).toBe(' src/f199.ts | 1 +');
    expect(out[200]).toBe('… (300 more files)');
    expect(out[201]).toBe(' 500 files changed, 500 insertions(+)');
  });
  test('a short stat is unchanged', async () => {
    const stat = ' a | 1 +\n 1 file changed, 1 insertion(+)\n';
    const { git } = fakeGit({ 'diff --cached --stat': stat, 'diff --cached --name-status': '', ...emptyBase });
    expect((await collectDiff('/repo', git))!.stat).toBe(stat);
  });
});
