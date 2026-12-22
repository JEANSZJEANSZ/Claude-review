import { promises as fsp } from 'node:fs';
import path from 'node:path';

/** Options for CurrentFileIO.read. */
export interface ReadOptions {
  /**
   * True only for the read inside a mutating op whose result the op may write back. An IO
   * that guards against concurrent editor changes records its freshness stamp only for these
   * reads, so background refresh reads can never overwrite an op's stamp.
   */
  forWrite?: boolean;
}

/** Access to the user's current files. The UI provides one backed by open editor documents. */
export interface CurrentFileIO {
  /** File bytes, or undefined when there is no file: also when a folder is at the path, or a file in place of a parent. */
  read(absPath: string, opts?: ReadOptions): Promise<Buffer | undefined>;
  /** Write the file, creating parent directories as needed. `mode`: permission bits to give it; ignored on Windows. */
  write(absPath: string, data: string | Buffer, opts?: { mode?: number }): Promise<void>;
  /** Delete the file. A missing file is not an error. */
  remove(absPath: string): Promise<void>;
  /**
   * The op that read this file with `forWrite` is over, whether or not it wrote or failed: forget
   * what was remembered about that read. Must not throw.
   */
  release?(absPath: string): void;
  /** Whether an editor holds changes of this file that are not saved. Restore leaves such a file alone. */
  hasUnsavedChanges?(absPath: string): boolean;
}

/** Not on Windows. A file system without permission bits must not make the write fail. */
export async function setMode(absPath: string, mode: number | undefined): Promise<void> {
  if (mode === undefined || process.platform === 'win32') return;
  await fsp.chmod(absPath, mode & 0o777).catch(() => undefined);
}

export const nodeFileIO: CurrentFileIO = {
  async read(absPath) {
    try {
      return await fsp.readFile(absPath);
    } catch (e) {
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw e;
    }
  },
  async write(absPath, data, opts) {
    await fsp.mkdir(path.dirname(absPath), { recursive: true });
    await fsp.writeFile(absPath, data);
    await setMode(absPath, opts?.mode);
  },
  async remove(absPath) {
    await fsp.rm(absPath, { force: true });
  },
};
