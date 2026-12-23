// Files the snapshot before a shell command leaves out must never be recorded as added: Undo would delete them.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, promises as fsp, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MAX_GAPS, readGaps, saveGaps } from '../../src/hook/gaps';
import { diffSinceSnapshot, fillBaselinesFromSnapshot, maybeGc, snapshotAll, type ShadowOptions, type SnapshotResult } from '../../src/hook/shadow';
import { runHook } from '../../src/hook/hook';
import { readNotices } from '../../src/hook/notices';
import { writeState } from '../../src/hook/state';
import { recordUserSave } from '../../src/hook/userSaves';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord } from '../../src/shared/types';

// `git add` cannot read `unreadable`: everything else is staged by the real git, then it fails the way git does.
// `afterAdd` runs once, right after `git add -A` has read the files: somebody else writes while the snapshot goes on.
const inject = vi.hoisted(() => ({ unreadable: '', hang: false, noVar: false, afterAdd: undefined as (() => void) | undefined, calls: [] as string[][] }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const real = actual.execFile as unknown as (...a: unknown[]) => unknown;
  const failing = `const [git, rel, ...args] = process.argv.slice(1);
    require('child_process').spawnSync(git, args, { stdio: ['pipe', 'inherit', 'inherit'], input: args.includes('-f') ? require('fs').readFileSync(0, 'utf8').split('\\0').filter((f) => f !== ':(literal)' + rel).join('\\0') : undefined });
    process.stderr.write('error: open("' + rel + '"): Permission denied\\nerror: unable to index file \\'' + rel + '\\'\\nfatal: adding files failed\\n');
    process.exit(128);`;
  const execFile = (file: string, args: string[], options: unknown, cb: unknown) => {
    inject.calls.push(args);
    if (inject.hang && args.includes('-A')) {
      const text = `process.stderr.write("error: unable to index file 'x'\\n"); setTimeout(() => {}, 60000)`;
      return real(process.execPath, ['-e', text], { ...(options as object), timeout: 1500 }, cb);
    }
    if (inject.unreadable && args.includes('add')) {
      const rest = args.includes('-A') ? ['--', '.', `:(exclude)${inject.unreadable}`] : [];
      return real(process.execPath, ['-e', failing, file, inject.unreadable, ...args, ...rest], options, cb);
    }
    if (inject.noVar && args.includes('var')) return real(process.execPath, ['-e', 'process.exit(129)'], options, cb);
    if (inject.afterAdd && args.includes('-A')) {
      const then = inject.afterAdd;
      inject.afterAdd = undefined;
      return real(file, args, options, (...r: unknown[]) => {
        then();
        // A write less than 50 ms before the command starts counts as unsure (START_SLACK_MS): the rest of a snapshot can be faster than that.
        setTimeout(() => (cb as (...a: unknown[]) => void)(...r), 120);
      });
    }
    return real(file, args, options, cb);
  };
  return { ...actual, execFile };
});

const BIG = 2 * 1024 * 1024;
let proj: string;
let home: string;
let storage: string;

beforeEach(async () => {
  inject.unreadable = '';
  inject.hang = false;
  inject.noVar = false;
  inject.afterAdd = undefined;
  inject.calls = [];
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-gproj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-ghome-'));
  storage = storageDirFor(proj, { ...process.env, CLAUDE_REVIEW_HOME: home });
});
afterEach(async () => {
  for (const d of [proj, home]) await fsp.rm(d, { recursive: true, force: true });
});

const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));
function write(rel: string, data: string | Buffer): void {
  mkdirSync(path.dirname(join(proj, rel)), { recursive: true });
  writeFileSync(join(proj, rel), data);
}
/** What `sed -i` does: write a new file and rename it over the old one. The path then has a new creation time. */
function replace(rel: string, data: string | Buffer): void {
  const start = Date.now();
  write(`${rel}.sedtmp`, data);
  renameSync(join(proj, `${rel}.sedtmp`), join(proj, rel));
  expect(statSync(join(proj, rel)).birthtimeMs).toBeGreaterThanOrEqual(start - 30); // or the test would prove nothing; the clock of the file system is coarse
}
function baseline(rel: string): BaselineRecord | undefined {
  const p = baselinePath(storage, rel);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined;
}
const gapsFile = () => join(storage, 'shadow-gaps.json');
const gitInit = (rel: string) => execFileSync('git', ['init', '-q', join(proj, rel)]);
const commitAll = (rel: string) => {
  for (const a of [['add', '-A'], ['commit', '-q', '-m', 'x']]) execFileSync('git', ['-C', join(proj, rel), '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
};
/** Snapshot, run the "command", compare. Everything written before is clearly older than the snapshot. */
async function shell(command: (snap: SnapshotResult) => void | Promise<void>, opts: ShadowOptions = {}): Promise<SnapshotResult> {
  await pause();
  const snap = await snapshotAll(proj, storage, opts);
  expect(snap?.tree).toMatch(/^[0-9a-f]{40}$/);
  await pause();
  await command(snap!);
  await diffSinceSnapshot(proj, storage, snap!, opts);
  return snap!;
}

describe('a file the snapshot left out is never recorded as added', () => {
  test('an ignored file over 1 MB that is replaced by rename gets no copy', async () => {
    write('.gitignore', '*.db\n');
    write('app.db', Buffer.alloc(BIG, 1));
    const kinds: string[] = [];
    await shell(() => replace('app.db', 'small'), { notice: (k) => void kinds.push(k) });
    expect(baseline('app.db')).toBeUndefined();
    expect(kinds).toEqual(['fill-incomplete']); // the user is told
  });

  test('an ignored file over 1 MB that is still there and unchanged gets no copy', async () => {
    write('.gitignore', '*.db\n');
    write('app.db', Buffer.alloc(BIG, 1));
    await shell(() => write('a.txt', 'new'));
    expect(baseline('app.db')).toBeUndefined();
    expect(baseline('a.txt')).toMatchObject({ existed: false });
  });

  test('an ignored file beyond the count limit that is replaced by rename gets no copy', async () => {
    write('.gitignore', '*.log\n');
    for (let i = 0; i < 5; i++) write(`f${i}.log`, `log ${i}`);
    await shell(() => replace('f4.log', 'changed'), { ignoredMaxFiles: 2 });
    expect(baseline('f4.log')).toBeUndefined();
  });

  test('an ignored file beyond the limit of checked files that is replaced by rename gets no copy', async () => {
    write('.gitignore', '*.log\n');
    for (let i = 0; i < 5; i++) write(`f${i}.log`, `log ${i}`);
    await pause();
    const snap = (await snapshotAll(proj, storage, { ignoredMaxExamined: 2 }))!;
    await pause();
    replace('f4.log', 'changed');
    await diffSinceSnapshot(proj, storage, snap, {});
    expect(baseline('f4.log')).toBeUndefined();
  });

  test('a file beyond the count limit that is un-ignored and replaced in the same command gets no copy', async () => {
    write('.gitignore', '*.log\n');
    for (let i = 0; i < 5; i++) write(`f${i}.log`, `log ${i}`);
    await shell(() => {
      write('.gitignore', '');
      replace('f4.log', 'changed');
    }, { ignoredMaxFiles: 2 });
    expect(baseline('f4.log')).toBeUndefined();
    expect(baseline('.gitignore')).toMatchObject({ existed: true, content: '*.log\n' });
  });

  test('a file in an ignored folder that is un-ignored and replaced in the same command gets no copy', async () => {
    write('.gitignore', 'data/\n');
    write('data/deep/notes.txt', 'mine');
    await shell(() => {
      write('.gitignore', '');
      replace('data/deep/notes.txt', 'changed');
    });
    expect(baseline('data/deep/notes.txt')).toBeUndefined();
  });

  test('ignored files that could not be staged get no copy when they are replaced', async () => {
    write('.gitignore', '.env\n');
    write('.env', 'SECRET=1');
    inject.unreadable = '.env';
    await shell(() => {
      inject.unreadable = '';
      replace('.env', 'SECRET=2');
    });
    expect(baseline('.env')).toBeUndefined();
  });

  test('letter case of the path does not matter on Windows', async () => {
    if (process.platform !== 'win32') return;
    write('.gitignore', '*.db\n');
    write('App.db', Buffer.alloc(BIG, 1));
    await shell(() => replace('app.DB', 'small'));
    expect(baseline('app.DB')).toBeUndefined();
  });

  test('a file that the user or another program made while the snapshot was running gets no copy', async () => {
    write('.gitignore', '.env\n');
    const snap = (await snapshotAll(proj, storage))!;
    write('mine.txt', 'mine'); // after git add, before the snapshot was finished
    write('.env', 'SECRET=1');
    write('repo/mine.txt', 'mine');
    await pause(150);
    const startedAt = Date.now();
    await pause();
    write('new.txt', 'n');
    gitInit('repo');
    await diffSinceSnapshot(proj, storage, { ...snap, startedAt }, {});
    for (const f of ['mine.txt', '.env', 'repo/mine.txt']) expect(baseline(f)).toBeUndefined();
    expect(baseline('new.txt')).toMatchObject({ existed: false });
  });

  test('the old turn snapshot follows the same rule', async () => {
    write('.gitignore', '*.db\n');
    write('app.db', Buffer.alloc(BIG, 1));
    await pause();
    const snap = (await snapshotAll(proj, storage))!;
    await pause();
    replace('app.db', 'small');
    write('new.txt', 'n');
    await fillBaselinesFromSnapshot(proj, storage, snap.tree, {}, snap.nested, snap.repos, snap.scan);
    expect(baseline('app.db')).toBeUndefined();
    expect(baseline('new.txt')).toMatchObject({ existed: false });
  });
});

describe('new files are still recorded as added', () => {
  test('a new small ignored file made by the command is still recorded as added', async () => {
    write('.gitignore', '*.db\n.env\nbuild/\n');
    write('app.db', Buffer.alloc(BIG, 1));
    write('build/x.o', 'o');
    await shell(() => write('.env', 'SECRET=1'));
    expect(baseline('.env')).toMatchObject({ existed: false });
  });

  test('a new file in a folder that held only ignored files is still recorded as added', async () => {
    write('.gitignore', '*.log\n');
    write('conf/deep/a.log', Buffer.alloc(BIG, 1));
    await shell(() => {
      write('conf/deep/new.ts', 'n');
      replace('conf/deep/a.log', 'small');
    });
    expect(baseline('conf/deep/new.ts')).toMatchObject({ existed: false });
    expect(baseline('conf/deep/a.log')).toBeUndefined();
  });

  const spoil: Record<string, () => void> = {
    missing: () => rmSync(gapsFile(), { force: true }),
    empty: () => writeFileSync(gapsFile(), ''),
    'not JSON': () => writeFileSync(gapsFile(), '{"trees":'),
    'null inside': () => writeFileSync(gapsFile(), '{"trees":null,"sets":[null]}'),
    'other types inside': () => writeFileSync(gapsFile(), readFileSync(gapsFile(), 'utf8').replace(/"left":\[[^\]]*\]/g, '"left":[1]')),
    'a folder in its place': () => {
      rmSync(gapsFile(), { force: true });
      mkdirSync(join(gapsFile(), 'x'), { recursive: true });
    },
  };
  for (const [what, damage] of Object.entries(spoil)) {
    test(`a new file made by the command in a normal folder is still recorded as added; ignored files are not (gaps file: ${what})`, async () => {
      write('.gitignore', '*.db\n.env\n');
      write('app.db', Buffer.alloc(BIG, 1));
      await shell(() => {
        damage();
        write('src/new.ts', 'n');
        write('.env', 'SECRET=1');
        replace('app.db', 'small');
      });
      expect(baseline('src/new.ts')).toMatchObject({ existed: false });
      expect(baseline('.env')).toBeUndefined(); // may have been there before: the list that would tell is gone
      expect(baseline('app.db')).toBeUndefined();
      // The next snapshot makes the list again (for a folder: the next one removes it, the one after makes the list).
      for (let i = what.startsWith('a folder') ? 0 : 1; i < 2; i++) await snapshotAll(proj, storage);
      expect(Object.keys(JSON.parse(readFileSync(gapsFile(), 'utf8')).trees).length).toBeGreaterThan(0);
    });
  }

  test('an un-ignored file is not recorded as added when the gaps file is missing', async () => {
    write('.gitignore', '*.db\n');
    write('app.db', Buffer.alloc(BIG, 1));
    await shell(() => {
      rmSync(gapsFile(), { force: true });
      write('.gitignore', '');
      replace('app.db', 'small');
    });
    expect(baseline('app.db')).toBeUndefined();
  });

  test('an incomplete list: no ignored file is recorded as added, other files are', async () => {
    write('.gitignore', '*.log\n.env\n');
    write('a.log', Buffer.alloc(BIG, 1));
    await shell(() => {
      const j = JSON.parse(readFileSync(gapsFile(), 'utf8'));
      for (const g of Object.values<any>(j.sets)) Object.assign(g, { left: [], capped: true });
      writeFileSync(gapsFile(), JSON.stringify(j));
      replace('a.log', 'changed');
      write('.env', 'SECRET=1');
      write('new.ts', 'n');
    });
    expect(baseline('a.log')).toBeUndefined();
    expect(baseline('.env')).toBeUndefined();
    expect(baseline('new.ts')).toMatchObject({ existed: false });
  });
});

describe('shadow-gaps.json', () => {
  const G = (left: string[], unread: string[] = []) => ({ left, unread, capped: false });
  const save = (key: string, g: ReturnType<typeof G>) => saveGaps(storage, new Map([[key, g]]));
  beforeEach(() => mkdirSync(storage, { recursive: true }));

  test('the same tree again: both lists count; another repo with the same tree is not affected', async () => {
    await save('shadow.git/t', G(['a.db'], ['x']));
    await save('shadow.git/t', G(['b.db', 'data/']));
    await save('n.git/t', G(['c.db']));
    const top = (await readGaps(storage, 'shadow.git/t'))!;
    expect(['a.db', 'b.db', 'data/x/y', 'data', 'c.db', 'a.db2'].map(top.left)).toEqual([true, true, true, false, false, false]);
    expect(top.unread('x')).toBe(true);
    expect((await readGaps(storage, 'n.git/t'))!.left('a.db')).toBe(false);
    expect(await readGaps(storage, 'shadow.git/other')).toBeUndefined();
  });

  test('the 50 newest trees of each repo are kept, equal lists are stored once, no temp file is left', async () => {
    await save('n.git/t', G(['c.db']));
    for (let i = 0; i < 60; i++) await save(`shadow.git/t${i}`, G(['a.db']));
    await save('shadow.git/t10', G(['a.db'])); // used again: now the newest
    await save('shadow.git/t60', G(['a.db']));
    const j = JSON.parse(readFileSync(gapsFile(), 'utf8'));
    expect(Object.keys(j.trees)).toHaveLength(51);
    expect(Object.keys(j.sets)).toHaveLength(2);
    expect(await readGaps(storage, 'shadow.git/t10')).toBeDefined();
    expect(await readGaps(storage, 'shadow.git/t11')).toBeUndefined();
    expect(readdirSync(storage)).toEqual(['shadow-gaps.json']);
  });

  test('the file cannot be written: the snapshot is not used, and the older lists stay', async () => {
    write('a.txt', 'a');
    await save('shadow.git/t', G([], ['x']));
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValue(new Error('disk full'));
    const kinds: string[] = [];
    try {
      expect(await snapshotAll(proj, storage, { notice: (k) => void kinds.push(k) })).toBeUndefined();
    } finally {
      rename.mockRestore();
    }
    expect(kinds).toEqual(['fill-incomplete']);
    expect((await readGaps(storage, 'shadow.git/t'))!.unread('x')).toBe(true);
    expect(readdirSync(storage).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(await snapshotAll(proj, storage)).toBeDefined();
  });

  test('more than 5,000 entries: only the folders are kept and the list is marked as cut off', async () => {
    await save('shadow.git/t', G(['data/', ...Array.from({ length: MAX_GAPS }, (_, i) => `${i}.log`)], ['x']));
    const g = (await readGaps(storage, 'shadow.git/t'))!;
    expect([g.capped, g.left('data/x'), g.unread('x')]).toEqual([true, true, true]);
    expect(statSync(gapsFile()).size).toBeLessThan(1000);
  });

  test('many long lists: the older ones are cut off, what could not be read is kept', async () => {
    for (let i = 0; i < 4; i++) await save(`shadow.git/t${i}`, G([`only${i}.log`, ...Array.from({ length: 3000 }, (_, n) => `${n}.log`)], [`x${i}`]));
    const got = await Promise.all([0, 1, 2, 3].map(async (i) => (await readGaps(storage, `shadow.git/t${i}`))!));
    expect(got.map((g) => g.capped)).toEqual([true, false, false, false]);
    expect(got.map((g, i) => g.left(`only${i}.log`))).toEqual([false, true, true, true]);
    expect(got.map((g, i) => g.unread(`x${i}`))).toEqual([true, true, true, true]);
  });
});

describe('a copy is only made of content that was really read', () => {
  test('a file git could not read before the command gets no copy: the shadow index holds an older version', async () => {
    write('a.txt', 'version 1');
    write('b.txt', 'b1');
    expect(await snapshotAll(proj, storage)).toBeDefined();
    write('a.txt', 'version 2, never saved');
    inject.unreadable = 'a.txt';
    const kinds: string[] = [];
    await shell(() => {
      inject.unreadable = '';
      write('a.txt', 'version 3');
      write('b.txt', 'b2');
    }, { notice: (k) => void kinds.push(k) });
    expect(baseline('a.txt')).toBeUndefined();
    expect(baseline('b.txt')).toMatchObject({ existed: true, content: 'b1' });
    expect(kinds).toEqual(['fill-incomplete']);
  });

  test('a file git could not read before the command and never saw gets no copy when it is replaced', async () => {
    write('a.txt', 'a');
    write('locked.txt', 'mine');
    inject.unreadable = 'locked.txt';
    await shell(() => {
      inject.unreadable = '';
      replace('locked.txt', 'changed');
      write('new.txt', 'n');
    });
    expect(baseline('locked.txt')).toBeUndefined();
    expect(baseline('new.txt')).toMatchObject({ existed: false });
  });

  test('git add killed at its time limit after it reported an unreadable file: no snapshot, instead of an old one', async () => {
    write('a.txt', 'version 1');
    expect(await snapshotAll(proj, storage)).toBeDefined();
    write('a.txt', 'version 2');
    inject.hang = true;
    expect(await snapshotAll(proj, storage, { spawnWarm: () => undefined })).toBeUndefined();
  });

  test('a changed symlink gets no copy', async (ctx) => {
    write('one.txt', '1');
    write('two.txt', '2');
    try {
      symlinkSync('one.txt', join(proj, 'link'));
    } catch {
      ctx.skip(); // Windows without developer mode cannot make symlinks; the next test covers the rule there
    }
    await shell(() => {
      rmSync(join(proj, 'link'));
      symlinkSync('two.txt', join(proj, 'link'));
    });
    expect(baseline('link')).toBeUndefined();
  });

  test('a path that is a symlink in the snapshot gets no copy (tree made by hand)', async () => {
    write('link', 'other text');
    write('sub/link', 'other text');
    write('a.txt', 'a1');
    const snap = (await snapshotAll(proj, storage))!;
    const git = (args: string[], input?: string) => execFileSync('git', [`--git-dir=${join(storage, 'shadow.git')}`, ...args], { input }).toString().trim();
    const blob = git(['hash-object', '-w', '--stdin'], 'one.txt');
    const sub = git(['mktree'], `120000 blob ${blob}\tlink\n120000 blob ${blob}\tgone\n`);
    const tree = git(['mktree'], `120000 blob ${blob}\tlink\n120000 blob ${blob}\tgone\n100644 blob ${blob}\ta.txt\n040000 tree ${sub}\tsub\n`);
    gitInit('sub'); // the same rule for a repo made by the command
    await diffSinceSnapshot(proj, storage, { ...snap, tree }, {});
    for (const f of ['link', 'gone', 'sub/link', 'sub/gone']) expect(baseline(f)).toBeUndefined();
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'one.txt' });
  });

  test('.gitattributes does not change the copy: line endings and filtered files are saved as they are', async () => {
    write('.gitattributes', '* text=auto\n*.psd filter=fake\n');
    execFileSync('git', ['init', '-q', '--bare', '--template=', join(storage, 'shadow.git')]);
    execFileSync('git', [`--git-dir=${join(storage, 'shadow.git')}`, 'config', 'filter.fake.clean', 'echo pointer']); // as Git LFS does
    write('crlf.txt', 'a\r\nb\r\n');
    write('art.psd', 'pixels');
    await shell(() => {
      write('crlf.txt', 'x\r\n');
      write('art.psd', 'other pixels');
    });
    expect(baseline('crlf.txt')).toMatchObject({ existed: true, content: 'a\r\nb\r\n' });
    expect(baseline('art.psd')).toMatchObject({ existed: true, content: 'pixels' });
  });

  test('.gitattributes: a shadow repo made by an older version is read again, but not while a call is open', async () => {
    write('.gitattributes', '* text=auto\n');
    write('crlf.txt', 'a\r\nb\r\n');
    write('same.txt', 's\r\n');
    await snapshotAll(proj, storage);
    const dir = join(storage, 'shadow.git');
    const old = (...args: string[]) => execFileSync('git', [`--git-dir=${dir}`, `--work-tree=${proj}`, '-c', 'core.autocrlf=false', ...args]).toString().trim();
    rmSync(join(dir, 'info', 'attributes'), { force: true });
    rmSync(join(dir, 'index'));
    old('add', '-A');
    const oldTree = old('write-tree');
    // A window opened by the older version: its tree must be compared with content made the same way.
    await writeState(storage, { running: true, calls: { k: { tree: oldTree, nested: {}, repos: [], scan: { truncated: false, at: Date.now() }, startedAt: Date.now(), background: true } } });
    expect((await snapshotAll(proj, storage))!.tree).toBe(oldTree);
    await diffSinceSnapshot(proj, storage, { tree: oldTree, nested: {}, repos: [] }, {});
    expect(baseline('same.txt')).toBeUndefined();
    await writeState(storage, { running: true });
    await shell(() => write('crlf.txt', 'x\r\n'));
    expect(baseline('crlf.txt')).toMatchObject({ existed: true, content: 'a\r\nb\r\n' });
    expect(baseline('same.txt')).toBeUndefined();
  });
});

describe('git attributes outside the project, with a shadow repo made by an older version', () => {
  const dir = () => join(storage, 'shadow.git');
  const varCalls = () => inject.calls.filter((a) => a.includes('var')).length;
  /** The index as 0.6.0 made it: `* text=auto` in `attributes` has changed the content. */
  async function oldIndex(attributes: string, text = '* text=auto\n'): Promise<void> {
    write('crlf.txt', 'a\r\nb\r\n');
    await snapshotAll(proj, storage);
    mkdirSync(path.dirname(attributes), { recursive: true });
    writeFileSync(attributes, text);
    rmSync(join(dir(), 'info', 'attributes'));
    rmSync(join(dir(), 'index'));
    execFileSync('git', [`--git-dir=${dir()}`, `--work-tree=${proj}`, '-c', 'core.autocrlf=false', 'add', '-A']);
    inject.calls = [];
  }
  const setFile = (file: string) => execFileSync('git', [`--git-dir=${dir()}`, 'config', 'core.attributesFile', file]);
  const exact = async () => {
    await shell(() => write('crlf.txt', 'x\r\n'));
    expect(baseline('crlf.txt')).toMatchObject({ existed: true, content: 'a\r\nb\r\n' });
  };

  test('core.attributesFile: the index is built again, once, with one extra git call', async () => {
    const file = join(home, 'my attributes');
    execFileSync('git', ['init', '-q', '--bare', '--template=', dir()]);
    setFile(file);
    await oldIndex(file);
    await exact();
    expect(varCalls()).toBe(1);
    await snapshotAll(proj, storage);
    expect(varCalls()).toBe(1);
  });

  test('the default file below XDG_CONFIG_HOME', async () => {
    const before = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(home, 'xdg');
    try {
      await oldIndex(join(home, 'xdg', 'git', 'attributes'));
      await exact();
    } finally {
      if (before === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = before;
    }
  });

  test('a git that cannot name these files: the index is built again', async () => {
    const file = join(home, 'attributes');
    execFileSync('git', ['init', '-q', '--bare', '--template=', dir()]);
    setFile(file);
    await oldIndex(file);
    inject.noVar = true;
    await exact();
  });

  test('files that change no content (Git for Windows has one): the index is kept', async () => {
    const file = join(home, 'attributes');
    execFileSync('git', ['init', '-q', '--bare', '--template=', dir()]);
    setFile(file);
    await oldIndex(file, '*.doc diff=astextplain\n*.png -diff\n');
    const rm = vi.spyOn(fsp, 'rm');
    try {
      await snapshotAll(proj, storage);
      expect(rm.mock.calls.map((c) => String(c[0]))).not.toContain(join(dir(), 'index'));
    } finally {
      rm.mockRestore();
    }
    expect(existsSync(join(dir(), 'info', 'attributes'))).toBe(true);
  });
});

describe('a file that somebody else writes while the snapshot runs', () => {
  const kinds: string[] = [];
  const opts: ShadowOptions = { notice: (k) => void kinds.push(k) };
  beforeEach(() => {
    kinds.length = 0;
    write('y.txt', 'y0');
    write('z.txt', 'z0');
  });
  /** `meanwhile` runs after git has read the files and before the window's `startedAt`, `command` after it. */
  async function during(meanwhile: () => void, command: () => void, from = 0): Promise<void> {
    await pause();
    const snap = (await snapshotAll(proj, storage))!;
    await pause();
    meanwhile();
    await pause(120);
    const startedAt = Date.now();
    await pause();
    command();
    await diffSinceSnapshot(proj, storage, { ...snap, scan: { ...snap.scan, at: snap.scan.at - from }, startedAt }, opts);
  }
  const save = (rel: string, text: string) => {
    write(rel, text);
    recordUserSave(storage, rel, Date.now());
  };
  /** Times as another file system reports them, for y.txt and for files the hook makes to look at the clock. */
  function times(change: (ms: number) => number, files = /y\.txt$|probe/): () => void {
    const real = fsp.stat.bind(fsp);
    const spy = vi.spyOn(fsp, 'stat').mockImplementation((async (p: Parameters<typeof fsp.stat>[0]) => {
      const st = await real(p);
      if (files.test(String(p))) for (const k of ['ctimeMs', 'mtimeMs', 'birthtimeMs'] as const) Object.defineProperty(st, k, { value: change(st[k]) });
      return st;
    }) as typeof fsp.stat);
    return () => spy.mockRestore();
  }

  test('saved in the editor, and the command leaves it alone: no copy and no notice', async () => {
    await during(() => save('y.txt', 'mine'), () => write('z.txt', 'z1'));
    expect(baseline('y.txt')).toBeUndefined();
    expect(baseline('z.txt')).toMatchObject({ existed: true, content: 'z0' });
    expect(kinds).toEqual([]);
    expect(readdirSync(proj).sort()).toEqual(['y.txt', 'z.txt']);
  });

  test('written by another program (no recorded save), and the command leaves it alone: no copy', async () => {
    await during(() => write('y.txt', 'mine'), () => write('z.txt', 'z1'));
    expect(baseline('y.txt')).toBeUndefined();
    expect(baseline('z.txt')).toMatchObject({ existed: true, content: 'z0' });
  });

  test('saved in the editor, then changed by the command: no copy, and a notice', async () => {
    await during(() => save('y.txt', 'mine'), () => write('y.txt', 'by the command'));
    expect(baseline('y.txt')).toBeUndefined();
    expect(kinds).toEqual(['fill-incomplete']);
  });

  test('saved in the editor, then deleted by the command: a copy, because Undo overwrites nothing, and a notice', async () => {
    await during(() => save('z.txt', 'mine'), () => rmSync(join(proj, 'z.txt')));
    expect(baseline('z.txt')).toMatchObject({ existed: true, content: 'z0' });
    expect(kinds).toEqual(['fill-incomplete']);
  });

  test('a new file saved in the editor, then replaced by the command: no copy, or Undo would delete it', async () => {
    await during(() => save('new.txt', 'mine'), () => replace('new.txt', 'by the command'));
    expect(baseline('new.txt')).toBeUndefined();
    expect(kinds).toEqual(['fill-incomplete']);
  });

  test('git init by the command: the same rule', async () => {
    write('sub/y.txt', 'y0');
    write('sub/z.txt', 'z0');
    await during(() => save('sub/y.txt', 'mine'), () => (gitInit('sub'), write('sub/z.txt', 'z1')));
    expect(baseline('sub/y.txt')).toBeUndefined();
    expect(baseline('sub/z.txt')).toMatchObject({ existed: true, content: 'z0' });
  });

  const old = new Date(Date.now() - 86_400_000);
  const real: Record<string, () => void> = {
    'a write': () => write('y.txt', 'y1'),
    'a replace by rename': () => replace('y.txt', 'y1'),
    'a write that sets an old modified time (cp -p, tar)': () => (write('y.txt', 'y1'), utimesSync(join(proj, 'y.txt'), old, old)),
    // Windows copies the change time too: y.txt then looks as if nobody had touched it since the source was made.
    'a copy of an old file (copy, Copy-Item, robocopy)': () => copyFileSync(join(home, 'template.txt'), join(proj, 'y.txt')),
  };
  for (const [what, command] of Object.entries(real)) {
    test(`a change by the command is recorded: ${what}`, async () => {
      writeFileSync(join(home, 'template.txt'), 'y1');
      utimesSync(join(home, 'template.txt'), old, old); // git compares the modified time in whole seconds
      await pause(150);
      await during(() => {}, command);
      expect(baseline('y.txt')).toMatchObject({ existed: true, content: 'y0' });
    });
  }

  const disks: Record<string, (ms: number) => number> = {
    'steps of 1 second': (ms) => Math.floor(ms / 1000) * 1000,
    'steps of 2 seconds': (ms) => Math.floor(ms / 2000) * 2000,
    'no times at all': () => 0,
    'a clock that is 5 seconds behind': (ms) => ms - 5000,
  };
  for (const [what, change] of Object.entries(disks)) {
    test(`a disk with ${what}: a change by the command is recorded, a file saved in the editor gets no copy`, async () => {
      const undo = times(change);
      try {
        await during(() => {}, () => write('y.txt', 'y1'), 20_000);
        expect(baseline('y.txt')).toMatchObject({ existed: true, content: 'y0' });
        rmSync(join(storage, 'baselines'), { recursive: true });
        await during(() => save('y.txt', 'mine'), () => {}, 20_000);
        expect(baseline('y.txt')).toBeUndefined();
      } finally {
        undo();
      }
    });
  }

  test('whole seconds are never trusted, also when the clock test happens to fit', async () => {
    const undo = times((ms) => Math.floor(ms / 1000) * 1000, /y\.txt$/);
    try {
      await during(() => {}, () => write('y.txt', 'y1'), 20_000);
      expect(baseline('y.txt')).toMatchObject({ existed: true, content: 'y0' });
    } finally {
      undo();
    }
  });

  test('through the hook, alone and while an older background call is open', async () => {
    const env = { ...process.env, CLAUDE_REVIEW_HOME: home, CLAUDE_PROJECT_DIR: proj };
    const ev = (event: string, id?: string, background = false) =>
      runHook(['--claude-review', event], JSON.stringify({ session_id: 's', ...(id ? { tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'x', run_in_background: background } } : {}) }), env);
    await ev('UserPromptSubmit');
    inject.afterAdd = () => save('y.txt', 'mine 1');
    await ev('PreToolUse', 'one');
    expect(inject.afterAdd).toBeUndefined();
    await pause();
    write('z.txt', 'z1');
    await ev('PostToolUse', 'one');
    expect(baseline('y.txt')).toBeUndefined();
    expect(baseline('z.txt')).toMatchObject({ existed: true, content: 'z0' });
    await ev('PreToolUse', 'bg', true);
    inject.afterAdd = () => save('y.txt', 'mine 2');
    await ev('PreToolUse', 'two');
    await pause();
    write('w.txt', 'new');
    await ev('PostToolUse', 'two');
    await ev('Stop');
    expect(baseline('y.txt')).toBeUndefined();
    expect(baseline('w.txt')).toMatchObject({ existed: false });
    expect(readNotices(storage)).toEqual([]);
  });
});

describe('nested repos', () => {
  test('a nested repo has its own gaps: they are not mixed up with those of the folder', async () => {
    write('.gitignore', '*.db\n');
    write('top.db', Buffer.alloc(BIG, 1));
    write('sub/.gitignore', '*.db\n');
    write('sub/app.db', Buffer.alloc(BIG, 1));
    gitInit('sub');
    await shell(() => {
      replace('sub/app.db', 'small'); // left out in sub
      write('sub/top.db', 'new'); // left out only in the folder
      write('app.db', 'new'); // left out only in sub
      replace('top.db', 'small');
    });
    expect(baseline('sub/app.db')).toBeUndefined();
    expect(baseline('top.db')).toBeUndefined();
    expect(baseline('sub/top.db')).toMatchObject({ existed: false });
    expect(baseline('app.db')).toMatchObject({ existed: false });
  });

  test('git init in a folder: files its parent left out get no copy when they are replaced', async () => {
    write('.gitignore', '*.db\ndist/\n');
    write('back/app.db', Buffer.alloc(BIG, 1));
    write('back/dist/b.js', 'built');
    write('back/a.txt', 'a');
    await shell(() => {
      gitInit('back');
      replace('back/app.db', 'small');
      replace('back/dist/b.js', 'changed');
      write('back/new.txt', 'n');
    });
    expect(baseline('back/app.db')).toBeUndefined();
    expect(baseline('back/dist/b.js')).toBeUndefined();
    expect(baseline('back/new.txt')).toMatchObject({ existed: false });
  });

  test('git init in a folder: a file git could not read before gets no copy', async () => {
    write('back/a.txt', 'version 1');
    await snapshotAll(proj, storage);
    write('back/a.txt', 'version 2, never saved');
    inject.unreadable = 'back/a.txt';
    await shell(() => {
      inject.unreadable = '';
      gitInit('back');
    });
    expect(baseline('back/a.txt')).toBeUndefined();
  });

  test('no snapshot of the folder (out of time): files of a repo made in an existing folder get no copy, a cloned repo does', async () => {
    write('back/a.txt', 'mine');
    await pause();
    const at = Date.now();
    await pause();
    gitInit('back');
    replace('back/a.txt', 'changed');
    write('clone/b.txt', 'b');
    gitInit('clone');
    await diffSinceSnapshot(proj, storage, { nested: {}, repos: [], scan: { truncated: false, at } }, {});
    expect(baseline('back/a.txt')).toBeUndefined();
    expect(baseline('clone/b.txt')).toMatchObject({ existed: false });
  });

  test('gaps file missing: files of a repo made in an existing folder get no copy, a cloned repo does', async () => {
    write('.gitignore', '*.db\n');
    write('back/app.db', Buffer.alloc(BIG, 1));
    await shell(() => {
      rmSync(gapsFile(), { force: true });
      gitInit('back');
      replace('back/app.db', 'small');
      write('clone/b.txt', 'b');
      gitInit('clone');
    });
    expect(baseline('back/app.db')).toBeUndefined();
    expect(baseline('clone/b.txt')).toMatchObject({ existed: false });
  });

  test('a repo the search does not enter: its files get no copy when the command removes its .git', async () => {
    write('a.txt', 'a');
    write('dist/lib/code.js', 'mine');
    gitInit('dist/lib');
    commitAll('dist/lib');
    write('dist/empty/code.js', 'mine');
    gitInit('dist/empty'); // no commit: git reports it and stages nothing of it
    await shell(async () => {
      for (const d of ['lib', 'empty']) await fsp.rm(join(proj, 'dist', d, '.git'), { recursive: true, force: true });
      replace('dist/lib/code.js', 'changed');
      replace('dist/empty/code.js', 'changed');
      write('dist/new.js', 'n');
    });
    expect(baseline('dist/lib/code.js')).toBeUndefined();
    expect(baseline('dist/empty/code.js')).toBeUndefined();
    expect(baseline('dist/new.js')).toMatchObject({ existed: false });
  });
});

test('git gc runs in the foreground, so its time limit holds', async () => {
  write('a.txt', 'a');
  await snapshotAll(proj, storage);
  inject.calls = [];
  await maybeGc(proj, storage);
  const gc = inject.calls.find((a) => a.includes('gc'))!;
  expect(gc.indexOf('gc.autoDetach=false')).toBeGreaterThan(-1);
  expect(gc.indexOf('gc.autoDetach=false')).toBeLessThan(gc.indexOf('gc'));
});
