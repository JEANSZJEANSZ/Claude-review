import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

/** The small part of the VS Code API that vscodeIO needs to read and to write bytes past the document. */
const vs = vi.hoisted(() => {
  class FileSystemError extends Error {
    code = 'FileNotFound';
  }
  return {
    FileSystemError,
    docs: [] as unknown[],
    disk: new Map<string, Buffer>(),
    /** Runs at the start of every disk read. */
    onRead: undefined as (() => void) | undefined,
  };
});

vi.mock('vscode', () => ({
  EndOfLine: { LF: 1, CRLF: 2 },
  FileSystemError: vs.FileSystemError,
  Uri: { file: (p: string) => ({ scheme: 'file', fsPath: p }) },
  workspace: {
    get textDocuments() {
      return vs.docs;
    },
    fs: {
      async readFile(uri: { fsPath: string }) {
        vs.onRead?.();
        const b = vs.disk.get(uri.fsPath);
        if (!b) throw new vs.FileSystemError();
        return b;
      },
      async writeFile(uri: { fsPath: string }, data: Uint8Array) {
        vs.disk.set(uri.fsPath, Buffer.from(data));
      },
      async createDirectory() {},
    },
  },
}));

import { StaleHunkError } from '../../src/core/apply';
import { createVscodeIO } from '../../src/ui/vscodeIO';

const file = path.resolve('a.txt');
const onDisk = () => vs.disk.get(file)!.toString('utf8');
/** Open documents use CRLF and the tests write LF, so vscodeIO writes the bytes instead of editing the document. */
const open = (text: string, version = 1) => {
  const d = { uri: { scheme: 'file', fsPath: file }, version, isDirty: false, eol: 2, getText: () => text };
  vs.docs = [d];
  return d;
};

describe('vscodeIO', () => {
  beforeEach(() => {
    vs.docs = [];
    vs.disk = new Map([[file, Buffer.from('one\n')]]);
    vs.onRead = undefined;
  });

  it('release forgets the read: a later write to an open document is refused', async () => {
    open('one\n');
    const io = createVscodeIO();
    await io.read(file, { forWrite: true });
    io.release!(file);
    await expect(io.write(file, 'x\n')).rejects.toBeInstanceOf(StaleHunkError);
    expect(onDisk()).toBe('one\n');
    await io.read(file, { forWrite: true });
    await io.write(file, 'x\n');
    expect(onDisk()).toBe('x\n');
  });

  it('a folder, or a file in place of a parent folder, reads as no file', async () => {
    for (const code of ['FileIsADirectory', 'FileNotADirectory']) {
      vs.onRead = () => {
        throw Object.assign(new vs.FileSystemError(), { code });
      };
      expect(await createVscodeIO().read(file)).toBeUndefined();
    }
  });

  it('says whether an open document has unsaved changes', () => {
    const io = createVscodeIO();
    expect(io.hasUnsavedChanges!(file)).toBe(false);
    const d = open('one\n');
    expect(io.hasUnsavedChanges!(file)).toBe(false);
    d.isDirty = true;
    expect(io.hasUnsavedChanges!(file)).toBe(true);
  });

  it('release does not stand in the way when no document is open', async () => {
    const io = createVscodeIO();
    await io.read(file, { forWrite: true });
    io.release!(file);
    await io.write(file, 'x\n');
    expect(onDisk()).toBe('x\n');
  });

  it('writes after VS Code reloaded the clean document with the same bytes', async () => {
    const d = open('one\n');
    const io = createVscodeIO();
    await io.read(file, { forWrite: true });
    d.version++;
    await io.write(file, 'x\n');
    expect(onDisk()).toBe('x\n');
  });

  it('refuses when the reload brought other bytes, also of the same length', async () => {
    for (const other of ['two\n', 'longer\n']) {
      vs.disk.set(file, Buffer.from('one\n'));
      const d = open('one\n');
      const io = createVscodeIO();
      await io.read(file, { forWrite: true });
      d.version++;
      vs.disk.set(file, Buffer.from(other));
      await expect(io.write(file, 'x\n')).rejects.toBeInstanceOf(StaleHunkError);
      expect(onDisk()).toBe(other);
    }
  });

  it('refuses when the user types, before the check or during the re-read', async () => {
    const d = open('one\n');
    const io = createVscodeIO();
    await io.read(file, { forWrite: true });
    d.version++;
    d.isDirty = true;
    await expect(io.write(file, 'x\n')).rejects.toBeInstanceOf(StaleHunkError);
    d.isDirty = false;
    await io.read(file, { forWrite: true });
    d.version++;
    vs.onRead = () => void d.version++;
    await expect(io.write(file, 'x\n')).rejects.toBeInstanceOf(StaleHunkError);
    expect(onDisk()).toBe('one\n');
  });
});
