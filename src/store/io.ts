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
  /** File bytes, or undefined when the file is missing. */
  read(absPath: string, opts?: ReadOptions): Promise<Buffer | undefined>;
  /** Write the file, creating parent directories as needed. */
  write(absPath: string, data: string | Buffer): Promise<void>;
  /** Delete the file. A missing file is not an error. */
  remove(absPath: string): Promise<void>;
  /**
   * The op that read this file with `forWrite` is over, whether or not it wrote or failed: forget
   * what was remembered about that read. Must not throw.
   */
  release?(absPath: string): void;
}

export const nodeFileIO: CurrentFileIO = {
  async read(absPath) {
    try {
      return await fsp.readFile(absPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  },
  async write(absPath, data) {
    await fsp.mkdir(path.dirname(absPath), { recursive: true });
    await fsp.writeFile(absPath, data);
  },
  async remove(absPath) {
    await fsp.rm(absPath, { force: true });
  },
};
