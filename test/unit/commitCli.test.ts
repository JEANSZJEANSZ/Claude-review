import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { buildArgs, findClaude, NOT_FOUND, runClaude, type ClaudeBin } from '../../src/commitMsg/claudeCli';

const SCHEMA = { type: 'object', properties: { subject: { type: 'string', description: 'say "hi" {x}' } } };

describe('buildArgs', () => {
  test('returns the exact argument order', () => {
    expect(buildArgs('haiku', SCHEMA, 'be terse')).toEqual([
      '-p',
      '--model', 'haiku',
      '--tools', '',
      '--strict-mcp-config',
      '--setting-sources', 'user',
      '--settings', '{"disableAllHooks":true}',
      '--no-session-persistence',
      '--output-format', 'json',
      '--json-schema', JSON.stringify(SCHEMA),
      '--system-prompt', 'be terse',
    ]);
  });

  test('never passes --bare', () => {
    expect(buildArgs('haiku', SCHEMA, 's')).not.toContain('--bare');
  });
});

// The shim npm writes for @anthropic-ai/claude-code with a native binary (copied from a real install).
const NATIVE_SHIM = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
  '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*', '',
].join('\r\n');

// The classic cmd-shim for a JavaScript entry point.
const NPM_JS_SHIM = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*', '',
].join('\r\n');

describe('findClaude', () => {
  const ext = (v: string) => `C:/u/.vscode/extensions/anthropic.claude-code-${v}-win32-x64`;
  const winBin = (v: string) => `${ext(v)}/resources/native-binary/claude.exe`;

  function opts(over: Partial<Parameters<typeof findClaude>[0]> = {}): Parameters<typeof findClaude>[0] {
    return {
      setting: '',
      extensionPaths: [],
      platform: 'win32',
      exists: () => false,
      which: () => undefined,
      readFile: () => undefined,
      ...over,
    };
  }

  test('1. the setting wins over everything', () => {
    const r = findClaude(opts({
      setting: 'D:/tools/claude.exe',
      extensionPaths: [ext('2.1.351')],
      exists: () => true,
      which: (n) => `C:/bin/${n}`,
    }));
    expect(r).toEqual({ command: 'D:/tools/claude.exe' });
  });

  test('a whitespace-only setting is ignored', () => {
    const r = findClaude(opts({ setting: '   ', which: (n) => (n === 'claude.exe' ? 'C:/bin/claude.exe' : undefined) }));
    expect(r).toEqual({ command: 'C:/bin/claude.exe' });
  });

  test('a .cmd setting is resolved to its target, never run through a shell', () => {
    const r = findClaude(opts({ setting: 'C:\\npm\\claude.cmd', readFile: () => NATIVE_SHIM, exists: (p) => p === 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe' }));
    expect(r).toEqual({ command: 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe' });
  });

  test('an unresolvable .cmd setting counts as not found', () => {
    expect(findClaude(opts({ setting: 'C:/npm/claude.cmd', readFile: () => '@echo off\r\nclaude-real %*\r\n', which: (n) => `C:/bin/${n}` }))).toBeUndefined();
  });

  test('2. the extension binary with the highest semver', () => {
    const paths = [ext('2.1.9'), ext('2.1.351'), ext('2.1.40'), ext('1.9.999')];
    const r = findClaude(opts({ extensionPaths: paths, exists: () => true, which: () => 'C:/bin/claude.exe' }));
    expect(r).toEqual({ command: path.win32.normalize(winBin('2.1.351')) });
  });

  test('2. skips a newer extension whose binary is missing', () => {
    const paths = [ext('2.1.351'), ext('2.1.300')];
    const present = new Set([path.win32.join(ext('2.1.300'), 'resources', 'native-binary', 'claude.exe')]);
    const r = findClaude(opts({ extensionPaths: paths, exists: (p) => present.has(p) }));
    expect(r?.command).toBe([...present][0]);
  });

  test('2. non-win32 uses the claude binary without .exe', () => {
    const p = '/home/u/.vscode/extensions/anthropic.claude-code-2.1.351-linux-x64';
    const seen: string[] = [];
    const r = findClaude(opts({ platform: 'linux', extensionPaths: [p], exists: (x) => { seen.push(x); return true; } }));
    expect(r?.prefixArgs).toBeUndefined();
    expect(r?.command).toBe(`${p}/resources/native-binary/claude`);
  });

  test('3. claude.exe on PATH before claude.cmd', () => {
    const r = findClaude(opts({ which: (n) => `C:/bin/${n}` }));
    expect(r).toEqual({ command: 'C:/bin/claude.exe' });
  });

  test('4. claude.cmd on PATH (native-exe shim) spawns the exe directly', () => {
    const shim = 'C:\\Users\\me\\AppData\\Local\\node v24\\claude.cmd';
    const exe = 'C:\\Users\\me\\AppData\\Local\\node v24\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const read: string[] = [];
    const r = findClaude(opts({
      which: (n) => (n === 'claude.cmd' ? shim : undefined),
      readFile: (p) => { read.push(p); return NATIVE_SHIM; },
      exists: (p) => p === exe,
    }));
    expect(r).toEqual({ command: exe });
    expect(read).toEqual([shim]);
  });

  test('4. claude.cmd on PATH (npm cli.js shim) spawns node with the script', () => {
    const shim = 'C:\\npm\\claude.cmd';
    const js = 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
    const r = findClaude(opts({
      which: (n) => (n === 'claude.cmd' ? shim : n === 'node.exe' ? 'C:\\node\\node.exe' : undefined),
      readFile: () => NPM_JS_SHIM,
      exists: (p) => p === js,
    }));
    expect(r).toEqual({ command: 'C:\\node\\node.exe', prefixArgs: [js] });
  });

  test('4. npm cli.js shim prefers the node.exe next to the shim', () => {
    const js = 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
    const r = findClaude(opts({
      which: (n) => (n === 'claude.cmd' ? 'C:\\npm\\claude.cmd' : n === 'node.exe' ? 'C:\\node\\node.exe' : undefined),
      readFile: () => NPM_JS_SHIM,
      exists: (p) => p === js || p === 'C:\\npm\\node.exe',
    }));
    expect(r).toEqual({ command: 'C:\\npm\\node.exe', prefixArgs: [js] });
  });

  test('4. cli.js shim without any node counts as not found', () => {
    const r = findClaude(opts({
      which: (n) => (n === 'claude.cmd' ? 'C:\\npm\\claude.cmd' : undefined),
      readFile: () => NPM_JS_SHIM,
      exists: (p) => p.endsWith('cli.js'),
    }));
    expect(r).toBeUndefined();
  });

  test('4. unparseable, unreadable or dangling shims count as not found', () => {
    const which = (n: string) => (n === 'claude.cmd' ? 'C:\\npm\\claude.cmd' : n === 'node.exe' ? 'C:\\node\\node.exe' : undefined);
    expect(findClaude(opts({ which, readFile: () => '@echo off\r\nsomething %*' , exists: () => true }))).toBeUndefined();
    expect(findClaude(opts({ which, readFile: () => undefined, exists: () => true }))).toBeUndefined();
    expect(findClaude(opts({ which, readFile: () => NATIVE_SHIM, exists: () => false }))).toBeUndefined();
  });

  test('non-win32 looks up plain claude on PATH', () => {
    const asked: string[] = [];
    const r = findClaude(opts({ platform: 'darwin', which: (n) => { asked.push(n); return n === 'claude' ? '/usr/local/bin/claude' : undefined; } }));
    expect(r).toEqual({ command: '/usr/local/bin/claude' });
    expect(asked).toEqual(['claude']);
  });

  test('nothing found gives undefined', () => {
    expect(findClaude(opts({ extensionPaths: [ext('2.1.351')] }))).toBeUndefined();
  });
});

// ---- runClaude ----

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  killed: boolean;
  kill: () => boolean;
}

interface Call { command: string; args: string[]; options: Record<string, unknown>; stdin: string; child: FakeChild; }

function fakeSpawn(behave: (c: Call) => void) {
  const calls: Call[] = [];
  const impl = ((command: string, args: string[], options: Record<string, unknown>) => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
      return true;
    };
    const call: Call = { command, args, options, stdin: '', child };
    calls.push(call);
    child.stdin.on('data', (d) => { call.stdin += d.toString(); });
    child.stdin.on('finish', () => behave(call));
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
  return { impl, calls };
}

function finish(c: Call, out: string, err = '', code = 0) {
  setImmediate(() => {
    c.child.stdout.end(out);
    c.child.stderr.end(err);
    setImmediate(() => c.child.emit('close', code, null));
  });
}

const bin: ClaudeBin = { command: 'C:/x/claude.exe' };
const base = { model: 'haiku', schema: SCHEMA, system: 'sys', stdin: 'the diff\nline 2', cwd: 'C:/store/commit-msg', timeoutMs: 60_000 };

describe('runClaude', () => {
  afterEach(() => { vi.useRealTimers(); });

  test('success returns structured_output and total_cost_usd', async () => {
    const structured = { type: 'feat', subject: 'add x' };
    const { impl, calls } = fakeSpawn((c) => finish(c, JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: structured, total_cost_usd: 0.0021 }) + '\n'));
    const r = await runClaude(bin, base, impl);
    expect(r).toEqual({ ok: true, structured, costUsd: 0.0021 });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe('C:/x/claude.exe');
    expect(calls[0].args).toEqual(buildArgs('haiku', SCHEMA, 'sys'));
    expect(calls[0].stdin).toBe('the diff\nline 2');
    expect(calls[0].options).toMatchObject({ cwd: 'C:/store/commit-msg', shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  });

  test('missing total_cost_usd gives costUsd null', async () => {
    const { impl } = fakeSpawn((c) => finish(c, JSON.stringify({ is_error: false, structured_output: { a: 1 } })));
    expect(await runClaude(bin, base, impl)).toEqual({ ok: true, structured: { a: 1 }, costUsd: null });
  });

  test('parses the last JSON object when stdout has noise before it', async () => {
    const { impl } = fakeSpawn((c) => finish(c, 'warning: something\n' + JSON.stringify({ is_error: false, structured_output: { a: 2 }, total_cost_usd: 1 }) + '\n'));
    expect(await runClaude(bin, base, impl)).toEqual({ ok: true, structured: { a: 2 }, costUsd: 1 });
  });

  test('is_error:true surfaces the CLI result text', async () => {
    const { impl } = fakeSpawn((c) => finish(c, JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login' }), '', 1));
    expect(await runClaude(bin, base, impl)).toEqual({ ok: false, error: 'Not logged in · Please run /login' });
  });

  test('non-zero exit with stderr and no JSON gives the stderr', async () => {
    const { impl } = fakeSpawn((c) => finish(c, '', 'boom\n', 2));
    expect(await runClaude(bin, base, impl)).toEqual({ ok: false, error: 'boom' });
  });

  test('success JSON without structured_output is an error', async () => {
    const { impl } = fakeSpawn((c) => finish(c, JSON.stringify({ is_error: false, result: 'plain text' })));
    const r = await runClaude(bin, base, impl);
    expect(r.ok).toBe(false);
  });

  test('spawn error (ENOENT) is an error result', async () => {
    const { impl } = fakeSpawn((c) => setImmediate(() => c.child.emit('error', new Error('spawn claude ENOENT'))));
    expect(await runClaude(bin, base, impl)).toEqual({ ok: false, error: 'spawn claude ENOENT' });
  });

  test('timeout kills the child', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { impl, calls } = fakeSpawn(() => { /* never answers */ });
    const p = runClaude(bin, base, impl);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await p).toEqual({ ok: false, error: 'Claude did not answer within 60 s.' });
    expect(calls[0].child.killed).toBe(true);
  });

  test('abort signal kills the child', async () => {
    const ac = new AbortController();
    const { impl, calls } = fakeSpawn(() => { setImmediate(() => ac.abort()); });
    const r = await runClaude(bin, { ...base, signal: ac.signal }, impl);
    expect(r).toEqual({ ok: false, error: 'Cancelled.' });
    expect(calls[0].child.killed).toBe(true);
  });

  test('an already-aborted signal never spawns', async () => {
    const ac = new AbortController();
    ac.abort();
    const { impl, calls } = fakeSpawn(() => {});
    expect(await runClaude(bin, { ...base, signal: ac.signal }, impl)).toEqual({ ok: false, error: 'Cancelled.' });
    expect(calls).toHaveLength(0);
  });

  test('prefixArgs go before the CLI arguments, with no shell', async () => {
    const nodeBin: ClaudeBin = { command: 'C:\\node\\node.exe', prefixArgs: ['C:\\npm\\cli.js'] };
    const { impl, calls } = fakeSpawn((c) => finish(c, JSON.stringify({ is_error: false, structured_output: {} })));
    await runClaude(nodeBin, base, impl);
    expect(calls[0].command).toBe('C:\\node\\node.exe');
    expect(calls[0].args).toEqual(['C:\\npm\\cli.js', ...buildArgs('haiku', SCHEMA, 'sys')]);
    expect(calls[0].options.shell).toBe(false);
  });

  test('shell metacharacters and newlines reach spawn byte-for-byte', async () => {
    const nasty = { type: 'object', properties: { s: { type: 'string', pattern: '^[a-z0-9-]{1,20}$', description: 'use %PATH% & "quotes" <= 72 | ^caret' } } };
    const system = 'line one "quoted" & more\nline two %PATH% ^ < > |\r\nfix: x" & calc & "';
    const { impl, calls } = fakeSpawn((c) => finish(c, JSON.stringify({ is_error: false, structured_output: {} })));
    await runClaude({ command: 'C:\\Program Files\\claude\\claude.exe' }, { ...base, schema: nasty, system }, impl);
    const { command, args, options } = calls[0];
    expect(options.shell).toBe(false);
    expect(command).toBe('C:\\Program Files\\claude\\claude.exe');
    expect(args[args.indexOf('--json-schema') + 1]).toBe(JSON.stringify(nasty));
    expect(args[args.indexOf('--system-prompt') + 1]).toBe(system);
    expect(args).toEqual(buildArgs('haiku', nasty, system));
  });

  test('ENOENT maps to the not-found message', async () => {
    const { impl } = fakeSpawn((c) => setImmediate(() => c.child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }))));
    expect(await runClaude(bin, base, impl)).toEqual({ ok: false, error: NOT_FOUND });
  });

  test('a synchronous spawn throw resolves with an error', async () => {
    const impl = (() => { throw new Error('ERR_INVALID_ARG_VALUE'); }) as unknown as typeof import('node:child_process').spawn;
    expect(await runClaude(bin, base, impl)).toEqual({ ok: false, error: 'ERR_INVALID_ARG_VALUE' });
  });

  test('long stderr is clipped to 300 characters', async () => {
    const { impl } = fakeSpawn((c) => finish(c, '', 'x'.repeat(1000), 1));
    const r = await runClaude(bin, base, impl);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.length).toBe(300);
  });
});

describe('runClaude spawn errors', () => {
  test.each(['EACCES', 'EISDIR', 'EINVAL', 'UNKNOWN'])('%s gives a clear message', async (code) => {
    const { impl } = fakeSpawn((c) => setImmediate(() => c.child.emit('error', Object.assign(new Error(`spawn x ${code}`), { code }))));
    expect(await runClaude({ command: 'C:\\tools\\claude.ps1' }, base, impl)).toEqual({
      ok: false,
      error: `Could not run the Claude Code CLI at C:\\tools\\claude.ps1: ${code}. Check claudeReview.commitMessage.claudePath.`,
    });
  });
});
