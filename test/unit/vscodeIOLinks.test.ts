// Undo must not reach outside the project through a link that now stands where a file or a folder was.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vs = vi.hoisted(() => ({ root: '', written: [] as string[], removed: [] as string[] }));

vi.mock('vscode', () => ({
  EndOfLine: { LF: 1, CRLF: 2 },
  FileSystemError: class extends Error {},
  Uri: { file: (p: string) => ({ scheme: 'file', fsPath: p }) },
  workspace: {
    textDocuments: [],
    getWorkspaceFolder: () => ({ uri: { fsPath: vs.root } }),
    fs: {
      async readFile() {
        return Buffer.from('new\n');
      },
      async writeFile(uri: { fsPath: string }) {
        vs.written.push(uri.fsPath);
      },
      async delete(uri: { fsPath: string }) {
        vs.removed.push(uri.fsPath);
      },
      async createDirectory() {},
    },
  },
}));

import { createVscodeIO } from '../../src/ui/vscodeIO';

let base: string;
let outside: string;
const link = (target: string, at: string) => symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

beforeEach(() => {
  vs.written = [];
  vs.removed = [];
  base = mkdtempSync(path.join(os.tmpdir(), 'cr-sec-io-'));
  vs.root = path.join(base, 'demo-workspace');
  outside = path.join(base, 'elsewhere');
  mkdirSync(path.join(vs.root, 'real'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'keep.txt'), 'mine');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const at = (...parts: string[]) => path.join(vs.root, ...parts);

describe('links that leave the folder', () => {
  it('nothing is written or deleted through a linked folder', async () => {
    link(outside, at('linked'));
    const io = createVscodeIO();
    for (const target of [at('linked', 'keep.txt'), at('linked', 'new.txt'), at('linked', 'sub', 'new.txt')]) {
      await expect(io.write(target, 'old\n')).rejects.toThrow(/outside this folder/);
      await expect(io.remove(target)).rejects.toThrow(/outside this folder/);
    }
    expect(vs.written).toEqual([]);
    expect(vs.removed).toEqual([]);
  });

  it('nothing is written through a link that leads nowhere', async () => {
    link(path.join(outside, 'gone'), at('dangling'));
    await expect(createVscodeIO().write(at('dangling'), 'old\n')).rejects.toThrow(/outside this folder/);
    expect(vs.written).toEqual([]);
  });

  it('a link that is itself removed touches nothing else', async () => {
    link(outside, at('linked'));
    await createVscodeIO().remove(at('linked'));
    expect(vs.removed).toEqual([at('linked')]);
    expect(existsSync(path.join(outside, 'keep.txt'))).toBe(true);
  });

  it('links that stay inside the folder work as before, also when the folder itself is opened through a link', async () => {
    link(at('real'), at('alias'));
    const io = createVscodeIO();
    await io.write(at('alias', 'a.txt'), 'old\n');
    link(vs.root, path.join(base, 'door'));
    vs.root = path.join(base, 'door');
    await io.write(at('alias', 'b.txt'), 'old\n');
    await io.write(at('plain', 'c.txt'), 'old\n');
    expect(vs.written).toHaveLength(3);
  });
});
