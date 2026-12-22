import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, promises as fsp, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { runHook, touchLastUsed } from '../../src/hook/hook';
import { readNotices } from '../../src/hook/notices';
import { snapshotAll } from '../../src/hook/shadow';
import { readState, writeState } from '../../src/hook/state';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord } from '../../src/shared/types';

let proj: string;
let home: string;
let env: NodeJS.ProcessEnv;

// Bundled-hook test needs dist/hook.js: rebuild if missing or older than the source.
beforeAll(() => {
  const dist = 'dist/hook.js';
  const newest = (dir: string): number =>
    readdirSync(dir, { withFileTypes: true }).reduce(
      (m, d) => Math.max(m, d.isDirectory() ? newest(join(dir, d.name)) : statSync(join(dir, d.name)).mtimeMs),
      0,
    );
  const src = Math.max(newest('src/hook'), newest('src/shared'));
  if (!existsSync(dist) || statSync(dist).mtimeMs < src) {
    execSync('node esbuild.mjs', { stdio: 'ignore' });
  }
}, 60000);

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-proj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-home-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
});
afterEach(async () => {
  for (const d of [proj, home]) await fsp.rm(d, { recursive: true, force: true });
});

function write(dir: string, rel: string, text: string): void {
  const p = join(dir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
}
function readBaseline(dir: string, rel: string): BaselineRecord {
  return JSON.parse(readFileSync(baselinePath(storageDirFor(dir, env), rel), 'utf8'));
}
const pre = ['--claude-review', 'PreToolUse'];

describe('runHook', () => {
  test('PreToolUse Edit captures baseline', async () => {
    write(proj, 'a.ts', 'x');
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj, 'a.ts') } }), { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(readBaseline(proj, 'a.ts').content).toBe('x');
  });
  test('PreToolUse NotebookEdit uses notebook_path', async () => {
    write(proj, 'n.ipynb', 'nb');
    await runHook(pre, JSON.stringify({ tool_name: 'NotebookEdit', tool_input: { notebook_path: join(proj, 'n.ipynb') } }), { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(readBaseline(proj, 'n.ipynb').content).toBe('nb');
  });
  test('falls back to json.cwd when env has no project dir', async () => {
    write(proj, 'a.ts', 'y');
    const e = { ...env };
    delete e.CLAUDE_PROJECT_DIR;
    await runHook(pre, JSON.stringify({ cwd: proj, tool_name: 'Write', tool_input: { file_path: 'a.ts' } }), e);
    expect(readBaseline(proj, 'a.ts').content).toBe('y');
  });
  test('PreToolUse Bash is ignored', async () => {
    await runHook(pre, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(existsSync(join(storageDirFor(proj, env), 'baselines'))).toBe(false);
  });
  test('a file deleted by the PowerShell tool (Windows) gets a baseline at Stop', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    write(proj, 'triangle.py', 'print(1)\n');
    await runHook(['--claude-review', 'UserPromptSubmit'], '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'PowerShell', tool_input: { command: 'Remove-Item triangle.py' } }), e);
    expect((await readState(storageDirFor(proj, env))).calls).toBeTruthy();
    rmSync(join(proj, 'triangle.py'));
    await runHook(['--claude-review', 'Stop'], '{}', e);
    expect(readBaseline(proj, 'triangle.py').content).toBe('print(1)\n');
  }, 60_000);
  test('UserPromptSubmit then Stop toggles running', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const dir = storageDirFor(proj, env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ trackBash: false })); // state toggling only
    await runHook(['--claude-review', 'UserPromptSubmit'], '{}', e);
    expect((await readState(dir)).running).toBe(true);
    await runHook(['--claude-review', 'Stop'], '{}', e);
    expect((await readState(dir)).running).toBe(false);
  });
  test('unknown event logs to hook.log', async () => {
    await runHook(['--claude-review', 'Bogus'], '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(readFileSync(join(storageDirFor(proj, env), 'hook.log'), 'utf8')).toContain('Bogus');
  });
  test('garbage stdin does not throw', async () => {
    await expect(runHook(pre, '{not json', env)).resolves.toBeUndefined();
  });
  test('garbage stdin with project dir env logs', async () => {
    await runHook(pre, '{not json', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(existsSync(join(storageDirFor(proj, env), 'hook.log'))).toBe(true);
  });
});

test('bundled hook exits 0 and prints nothing on garbage input', () => {
  const r = spawnSync('node', ['dist/hook.js', '--claude-review', 'PreToolUse'], { input: 'nope', env });
  expect(r.status).toBe(0);
  expect(r.stdout.toString()).toBe('');
});

test('bundled hook runs end to end', async () => {
  mkdirSync(storageDirFor(proj, env), { recursive: true });
  writeFileSync(join(storageDirFor(proj, env), 'config.json'), JSON.stringify({ trackBash: false }));
  const r = spawnSync('node', ['dist/hook.js', '--claude-review', 'UserPromptSubmit'], { input: '{}', env: { ...env, CLAUDE_PROJECT_DIR: proj } });
  expect(r.status).toBe(0);
  expect((await readState(storageDirFor(proj, env))).running).toBe(true);
});

describe('multi-folder routing', () => {
  let proj2: string;
  beforeEach(async () => {
    proj2 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-proj2-'));
  });
  afterEach(async () => {
    await fsp.rm(proj2, { recursive: true, force: true });
  });
  const mark = (dir: string, siblings: string[], cfg?: object) => {
    const sd = storageDirFor(dir, env);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings } } }));
    if (cfg) writeFileSync(join(sd, 'config.json'), JSON.stringify(cfg));
  };
  const ups = ['--claude-review', 'UserPromptSubmit'];
  const stop = ['--claude-review', 'Stop'];

  test('edit in another open folder is captured there, locks it, and Stop unlocks both', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    write(proj2, 'b.ts', 'bk');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'b.ts') } }), e);
    expect(readBaseline(proj2, 'b.ts').content).toBe('bk');
    expect((await readState(storageDirFor(proj2, env))).running).toBe(true);
    expect((await readState(storageDirFor(proj, env))).linked).toEqual([storageDirFor(proj2, env)]);
    await runHook(stop, '{}', e);
    expect((await readState(storageDirFor(proj, env))).running).toBe(false);
    expect((await readState(storageDirFor(proj2, env))).running).toBe(false);
  });
  test('file outside every folder creates no storage dir and no link', async () => {
    mark(proj, [proj], { trackBash: false });
    write(proj2, 'x.ts', 'x');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'x.ts') } }), e);
    expect(existsSync(storageDirFor(proj2, env))).toBe(false);
    expect((await readState(storageDirFor(proj, env))).linked).toBeUndefined();
  });
  test('Stop with a failing linked write still unlocks the session folder and the other linked folders', async () => {
    const proj3 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-proj3-'));
    try {
      const sd = storageDirFor(proj, env);
      const good = storageDirFor(proj2, env);
      const good2 = storageDirFor(proj3, env);
      const bad = join(home, 'badlinked');
      await writeState(bad, true, undefined, undefined, sd);
      const realRename = fsp.rename;
      vi.spyOn(fsp, 'rename').mockImplementation(async (a, b) => {
        if (String(b).includes('badlinked')) throw new Error('EACCES: simulated');
        return realRename(a, b);
      }); // makes the bad folder's next state write fail
      mark(proj, [proj], { trackBash: false });
      await writeState(good, true, undefined, undefined, sd);
      await writeState(good2, true, undefined, undefined, sd);
      await writeState(sd, true, undefined, [bad, good, good2]);
      await runHook(stop, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
      expect((await readState(sd)).running).toBe(false);
      expect((await readState(good)).running).toBe(false);
      expect((await readState(good2)).running).toBe(false);
      expect(readFileSync(join(sd, 'hook.log'), 'utf8')).toContain('unlock failed');
    } finally {
      vi.restoreAllMocks();
      await fsp.rm(proj3, { recursive: true, force: true });
    }
  });
  test('UserPromptSubmit unlocks leftover linked folders, clears links and logs projectDir', async () => {
    const sd = storageDirFor(proj, env);
    const other = storageDirFor(proj2, env);
    mark(proj, [proj], { trackBash: false });
    await writeState(other, true, undefined, undefined, sd);
    await writeState(sd, false, undefined, [other]);
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect((await readState(other)).running).toBe(false);
    const s = await readState(sd);
    expect(s.running).toBe(true);
    expect(s.linked).toBeUndefined();
    expect(readFileSync(join(sd, 'hook.log'), 'utf8')).toContain(`UserPromptSubmit projectDir=${proj}`);
  });
  test('state without linked (older versions) still reads and writes', async () => {
    const sd = storageDirFor(proj, env);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'state.json'), JSON.stringify({ running: true, updatedAt: 'x', snapshot: 'abc' }));
    expect(await readState(sd)).toEqual({ running: true, updatedAt: 'x', snapshot: 'abc' });
    await writeState(sd, false);
    expect((await readState(sd)).linked).toBeUndefined();
  });
  test('owner folder running its own session is neither relocked nor unlocked by another session', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    write(proj2, 'b.ts', 'bk');
    const other = storageDirFor(proj2, env);
    await writeState(other, true, 'mysnap'); // proj2's own live session, no lockedBy
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'b.ts') } }), e);
    expect(readBaseline(proj2, 'b.ts').content).toBe('bk');
    expect((await readState(storageDirFor(proj, env))).linked).toBeUndefined();
    expect(await readState(other)).toMatchObject({ running: true, snapshot: 'mysnap' });
    await runHook(stop, '{}', e);
    expect(await readState(other)).toMatchObject({ running: true, snapshot: 'mysnap' });
  });
  test('routed lock records lockedBy; Stop and UserPromptSubmit only unlock folders this session locked', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    write(proj2, 'b.ts', 'bk');
    const sd = storageDirFor(proj, env);
    const other = storageDirFor(proj2, env);
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'b.ts') } }), e);
    expect((await readState(other)).lockedBy).toBe(sd);
    // another session takes over the lock before our Stop
    await writeState(other, true, undefined, undefined, 'someone-else');
    await runHook(stop, '{}', e);
    expect((await readState(other)).running).toBe(true);
    await runHook(ups, '{}', e);
    expect((await readState(other)).running).toBe(true);
    await writeState(other, true, undefined, undefined, sd);
    await writeState(sd, true, undefined, [other], undefined);
    await runHook(ups, '{}', e);
    expect((await readState(other)).running).toBe(false);
  });
  test('Stop keeps the session linked list until every linked folder is done', async () => {
    const sd = storageDirFor(proj, env);
    const l1 = storageDirFor(proj2, env);
    mark(proj, [proj], { trackBash: false });
    await writeState(l1, true, undefined, undefined, sd);
    await writeState(sd, true, undefined, [l1]);
    // a linked unlock that fails must not lose the record of the others: simulate by observing the final clear
    await runHook(stop, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    const s = await readState(sd);
    expect(s.running).toBe(false);
    expect(s.linked).toBeUndefined();
    expect((await readState(l1)).running).toBe(false);
  });
  test('first shell call snapshots sibling folders; Stop fills their baselines and unlocks them', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    write(proj, 'a.txt', 'a');
    write(proj2, 'gone.txt', 'was here\n');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm' } }), e);
    const other = storageDirFor(proj2, env);
    expect((await readState(other)).calls).toBeTruthy();
    expect((await readState(other)).running).toBe(true);
    expect((await readState(storageDirFor(proj, env))).linked).toEqual([other]);
    rmSync(join(proj2, 'gone.txt'));
    await runHook(stop, '{}', e);
    expect(readBaseline(proj2, 'gone.txt').content).toBe('was here\n');
    expect((await readState(other)).running).toBe(false);
    expect((await readState(storageDirFor(proj, env))).running).toBe(false);
  }, 60_000);
  test('Stop stamps the session id on the linked sibling folder baselines', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    write(proj, 'a.txt', 'a');
    write(proj2, 'gone.txt', 'was here\n');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, JSON.stringify({ session_id: 's-9' }), e);
    await runHook(pre, JSON.stringify({ session_id: 's-9', tool_name: 'Bash', tool_input: { command: 'rm' } }), e);
    rmSync(join(proj2, 'gone.txt'));
    await runHook(stop, JSON.stringify({ session_id: 's-9' }), e);
    expect(readBaseline(proj2, 'gone.txt')).toMatchObject({ content: 'was here\n', sessionId: 's-9' });
  }, 60_000);
  test('PostToolUse closes the call window in sibling folders too and keeps them locked until Stop', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    write(proj2, 'gone.txt', 'was here\n');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const input = JSON.stringify({ tool_name: 'Bash', tool_use_id: 'T1', tool_input: { command: 'rm' } });
    await runHook(ups, '{}', e);
    await runHook(pre, input, e);
    const other = storageDirFor(proj2, env);
    expect(Object.keys((await readState(other)).calls ?? {})).toEqual(['T1']);
    rmSync(join(proj2, 'gone.txt'));
    await runHook(['--claude-review', 'PostToolUse'], input, e);
    expect(readBaseline(proj2, 'gone.txt').content).toBe('was here\n');
    const st = await readState(other);
    expect(st.calls).toBeUndefined();
    expect(st.running).toBe(true);
    await runHook(stop, '{}', e);
    expect((await readState(other)).running).toBe(false);
  }, 60_000);
  test('sibling with trackBash off is not snapshotted or linked', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2], { trackBash: false });
    write(proj, 'a.txt', 'a');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), e);
    expect((await readState(storageDirFor(proj, env))).linked).toBeUndefined();
    expect((await readState(storageDirFor(proj2, env))).running).toBe(false);
  }, 60_000);
});

describe('subagent and MCP hook payloads (built dist/hook.js)', () => {
  const hook = (event: string, payload: object, e: NodeJS.ProcessEnv) => {
    const r = spawnSync('node', ['dist/hook.js', '--claude-review', event], { input: JSON.stringify(payload), env: e, timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(r.stdout.toString()).toBe(''); // the hook never prints to Claude
  };

  test('a subagent Bash call (agent_id/agent_type present) opens and closes a window, and the changed file gets a baseline', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    write(proj, 'sub.txt', 'before\n');
    hook('UserPromptSubmit', {}, e);
    const call = {
      session_id: 's1',
      cwd: proj,
      agent_id: 'agent-abc123',
      agent_type: 'general-purpose',
      tool_name: 'Bash',
      tool_use_id: 'toolu_sub1',
      tool_input: { command: 'echo after > sub.txt' },
    };
    hook('PreToolUse', call, e);
    expect(Object.keys((await readState(storageDirFor(proj, env))).calls ?? {})).toEqual(['toolu_sub1']);
    write(proj, 'sub.txt', 'after\n');
    hook('PostToolUse', { ...call, tool_response: { stdout: '' } }, e);
    expect(readBaseline(proj, 'sub.txt').content).toBe('before\n');
    const st = await readState(storageDirFor(proj, env));
    expect(st.calls).toBeUndefined();
    expect(st.running).toBe(true);
    hook('Stop', { agent_id: 'agent-abc123', agent_type: 'general-purpose' }, e);
    expect((await readState(storageDirFor(proj, env))).running).toBe(false);
  }, 120_000);

  test('mcp__fs__write_file with { path, content } is windowed and the overwritten file gets a baseline', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    write(proj, 'mcp.txt', 'old\n');
    hook('UserPromptSubmit', {}, e);
    const call = {
      session_id: 's1',
      cwd: proj,
      agent_id: 'agent-abc123',
      agent_type: 'general-purpose',
      tool_name: 'mcp__fs__write_file',
      tool_use_id: 'toolu_mcp1',
      tool_input: { path: join(proj, 'mcp.txt'), content: 'new\n' },
    };
    hook('PreToolUse', call, e);
    expect(Object.keys((await readState(storageDirFor(proj, env))).calls ?? {})).toEqual(['toolu_mcp1']);
    write(proj, 'mcp.txt', 'new\n');
    write(proj, 'created.txt', 'fresh\n');
    hook('PostToolUse', call, e);
    expect(readBaseline(proj, 'mcp.txt').content).toBe('old\n');
    expect(readBaseline(proj, 'created.txt').existed).toBe(false);
    expect((await readState(storageDirFor(proj, env))).calls).toBeUndefined();
    hook('Stop', {}, e);
    expect((await readState(storageDirFor(proj, env))).running).toBe(false);
  }, 120_000);

  test('an MCP tool whose name is not file-writing is not windowed', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    hook('UserPromptSubmit', {}, e);
    hook('PreToolUse', { tool_name: 'mcp__search__query', tool_use_id: 'toolu_q', tool_input: { q: 'x' } }, e);
    expect((await readState(storageDirFor(proj, env))).calls).toBeUndefined();
    hook('Stop', {}, e);
  }, 120_000);
});

describe('session id on baselines', () => {
  const ups = ['--claude-review', 'UserPromptSubmit'];
  const post = ['--claude-review', 'PostToolUse'];
  const stop = ['--claude-review', 'Stop'];
  test('Edit baseline carries session_id; absent without it', async () => {
    write(proj, 'a.txt', 'x');
    write(proj, 'b.txt', 'y');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'a.txt' }, cwd: proj, session_id: 's-3' }), e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'b.txt' }, cwd: proj }), e);
    expect(readBaseline(proj, 'a.txt').sessionId).toBe('s-3');
    expect('sessionId' in readBaseline(proj, 'b.txt')).toBe(false);
  });
  test('Bash Pre/Post: shell baseline carries session_id', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    write(proj, 'sh.txt', 'before\n');
    await runHook(ups, JSON.stringify({ session_id: 's-7' }), e);
    const call = { session_id: 's-7', cwd: proj, tool_name: 'Bash', tool_use_id: 'T7', tool_input: { command: 'x' } };
    await runHook(pre, JSON.stringify(call), e);
    write(proj, 'sh.txt', 'after\n');
    await runHook(post, JSON.stringify(call), e);
    expect(readBaseline(proj, 'sh.txt').sessionId).toBe('s-7');
  }, 60_000);
  test('Pre that gives up on a busy snapshot lock leaves a user-visible notice', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const sd = storageDirFor(proj, env);
    write(proj, 'busy.txt', 'before\n');
    await runHook(ups, JSON.stringify({ session_id: 's-9' }), e);
    const lock = join(sd, 'snapshot.lock');
    writeFileSync(lock, String(process.pid)); // a live holder (this process) that never lets go
    try {
      const call = { session_id: 's-9', cwd: proj, tool_name: 'Bash', tool_use_id: 'T9', tool_input: { command: 'x' } };
      await runHook(pre, JSON.stringify(call), e);
      await runHook(pre, JSON.stringify({ ...call, tool_use_id: 'T9b' }), e); // a second call: no second entry
    } finally {
      rmSync(lock, { force: true });
    }
    const busy = readNotices(sd).filter((n) => n.kind === 'fill-incomplete' && /busy/i.test(n.message));
    expect(busy).toHaveLength(1);
  }, 90_000);
  test('legacy fill at Stop (turn snapshot, no calls): baseline carries session_id', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const sd = storageDirFor(proj, env);
    write(proj, 'lg.txt', 'v0\n');
    await runHook(ups, JSON.stringify({ session_id: 's-10' }), e);
    const snap = await snapshotAll(proj, sd);
    await writeState(sd, { running: true, snapshot: snap!.tree, nestedSnapshots: snap!.nested, nestedRepos: snap!.repos, nestedScan: snap!.scan });
    write(proj, 'lg.txt', 'v1\n');
    await runHook(stop, JSON.stringify({ session_id: 's-10', cwd: proj }), e);
    expect(readBaseline(proj, 'lg.txt')).toMatchObject({ content: 'v0\n', sessionId: 's-10' });
  }, 60_000);
  test('Stop closing an open window: shell baseline carries session_id', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    write(proj, 'st.txt', 'before\n');
    await runHook(ups, JSON.stringify({ session_id: 's-7' }), e);
    const call = { session_id: 's-7', cwd: proj, tool_name: 'Bash', tool_use_id: 'T8', tool_input: { command: 'x' } };
    await runHook(pre, JSON.stringify(call), e);
    write(proj, 'st.txt', 'after\n');
    await runHook(stop, JSON.stringify({ session_id: 's-7', cwd: proj }), e);
    expect(readBaseline(proj, 'st.txt').sessionId).toBe('s-7');
  }, 60_000);
});

describe('Interrupt and StopFailure with real snapshots', () => {
  test.each(['Interrupt', 'StopFailure'])('%s: unlocks the folder and records shell changes; the next prompt keeps nothing of that turn', async (event) => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const sd = storageDirFor(proj, env);
    write(proj, 'sh.txt', 'before\n');
    const run = (ev: string, extra: object = {}) => runHook(['--claude-review', ev], JSON.stringify({ session_id: 's-1', cwd: proj, ...extra }), e);
    await run('UserPromptSubmit');
    await run('PreToolUse', { tool_name: 'Bash', tool_use_id: 'T1', tool_input: { command: 'x' } });
    write(proj, 'sh.txt', 'half done\n'); // Esc: no PostToolUse
    await run(event);
    const st = await readState(sd);
    expect(st.running).toBe(false);
    expect(st.calls).toBeUndefined();
    expect(readBaseline(proj, 'sh.txt')).toMatchObject({ content: 'before\n', sessionId: 's-1' });
    await run('UserPromptSubmit');
    expect(existsSync(baselinePath(sd, 'sh.txt'))).toBe(true);
    expect((await readState(sd)).running).toBe(true);
  }, 60_000);
  test.each(['Interrupt', 'StopFailure', 'SessionEnd'])('built dist/hook.js: %s exits 0, prints nothing and unlocks', async (event) => {
    const sd = storageDirFor(proj, env);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'config.json'), JSON.stringify({ trackBash: false }));
    for (const ev of ['UserPromptSubmit', event]) {
      const r = spawnSync('node', ['dist/hook.js', '--claude-review', ev], { input: JSON.stringify({ session_id: 's-1' }), env: { ...env, CLAUDE_PROJECT_DIR: proj }, timeout: 60_000 });
      expect(r.status).toBe(0);
      expect(r.stdout.toString()).toBe('');
      expect((await readState(sd)).running).toBe(ev === 'UserPromptSubmit');
    }
  }, 60_000);
});

describe('file-time probe', () => {
  test('its answer goes under the storage root of the env runHook received, not the one of the process', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const other = await fsp.mkdtemp(join(os.tmpdir(), 'cr-home2-')); // stands in for the real ~/.claude-review
    vi.stubEnv('CLAUDE_REVIEW_HOME', other);
    try {
      write(proj, 'p.txt', 'x\n');
      await runHook(['--claude-review', 'UserPromptSubmit'], '{}', e);
      await runHook(pre, JSON.stringify({ tool_name: 'Bash', tool_use_id: 'T1', tool_input: { command: 'x' } }), e);
      const probe = join(home, 'fs-probe.json');
      expect(existsSync(probe)).toBe(true);
      rmSync(probe);
      await runHook(['--claude-review', 'Stop'], '{}', e); // closes the window: the second place that asks
      expect(existsSync(probe)).toBe(true);
      expect(existsSync(join(other, 'fs-probe.json'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await fsp.rm(other, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('last-used.json', () => {
  const ups = ['--claude-review', 'UserPromptSubmit'];
  const lastUsedFile = () => join(storageDirFor(proj, env), 'last-used.json');
  const readAt = (): number => JSON.parse(readFileSync(lastUsedFile(), 'utf8')).at;

  test('last-used: a UserPromptSubmit run with no file creates it with a recent at', async () => {
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(Math.abs(readAt() - Date.now())).toBeLessThan(5000);
  }, 60_000);
  test('last-used: a PreToolUse Edit run also touches it', async () => {
    write(proj, 'lu.ts', 'x\n');
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj, 'lu.ts') } }), { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(Math.abs(readAt() - Date.now())).toBeLessThan(5000);
  }, 60_000);
  test('last-used: a touch within an hour leaves the file unchanged; after an hour it updates', async () => {
    const sd = storageDirFor(proj, env);
    const t0 = 1_800_000_000_000;
    await touchLastUsed(sd, t0);
    const first = readFileSync(lastUsedFile(), 'utf8');
    await touchLastUsed(sd, t0 + 600_000);
    expect(readFileSync(lastUsedFile(), 'utf8')).toBe(first);
    await touchLastUsed(sd, t0 + 3_600_001);
    expect(readAt()).toBe(t0 + 3_600_001);
  });
  test('last-used: boundary is exact (3_599_999 ms keeps the file, 3_600_000 ms updates it)', async () => {
    const sd = storageDirFor(proj, env);
    const t0 = 1_800_000_000_000;
    await touchLastUsed(sd, t0);
    await touchLastUsed(sd, t0 + 3_599_999);
    expect(readAt()).toBe(t0);
    await touchLastUsed(sd, t0 + 3_600_000);
    expect(readAt()).toBe(t0 + 3_600_000);
  });
  test('last-used: an `at` in the future (clock moved back) is rewritten once, then stays fresh', async () => {
    const sd = storageDirFor(proj, env);
    const t0 = 1_800_000_000_000;
    await touchLastUsed(sd, t0 + 10_000_000);
    await touchLastUsed(sd, t0);
    expect(readAt()).toBe(t0);
    await touchLastUsed(sd, t0 + 1000);
    expect(readAt()).toBe(t0);
  });
  test('last-used: a corrupt file is overwritten', async () => {
    mkdirSync(storageDirFor(proj, env), { recursive: true });
    writeFileSync(lastUsedFile(), 'not json');
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(Math.abs(readAt() - Date.now())).toBeLessThan(5000);
  }, 60_000);
  test('last-used: a failed write does not fail the hook (baseline still written)', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    // A directory where the file must go: reading it gives nothing and every write (rename onto it) fails.
    mkdirSync(lastUsedFile(), { recursive: true });
    write(proj, 'ro.txt', 'v0\n');
    await expect(runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj, 'ro.txt') } }), e)).resolves.toBeUndefined();
    expect(readBaseline(proj, 'ro.txt').content).toBe('v0\n');
    expect(readFileSync(join(storageDirFor(proj, env), 'hook.log'), 'utf8')).toContain('last-used write failed');
  }, 60_000);
});
