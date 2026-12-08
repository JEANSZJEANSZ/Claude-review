import { promises as fsp } from 'node:fs';
import path from 'node:path';

/** Access to the user's current files. The UI provides one backed by open editor documents. */
export interface CurrentFileIO {
  /** File bytes, or undefined when the file is missing. */
  read(absPath: string): Promise<Buffer | undefined>;
  /** Write the file, creating parent directories as needed. */
  write(absPath: string, data: string | Buffer): Promise<void>;
  /** Delete the file. A missing file is not an error. */
  remove(absPath: string): Promise<void>;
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
