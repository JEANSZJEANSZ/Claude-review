// Finds a program on PATH without starting one. Programs are started by their full path: on Windows a bare name is looked
// up in the working folder first, which would run a `git.exe` that a downloaded project brings.
import * as fs from 'node:fs';
import * as path from 'node:path';

const isWin = process.platform === 'win32';

/** The first of `names` in a PATH folder, or undefined. No shell, no `where`/`which` process. */
function onPath(names: string[], env: NodeJS.ProcessEnv): string | undefined {
  for (const entry of (env.PATH ?? '').split(path.delimiter)) {
    // Windows PATH entries may be quoted ("C:\Program Files\x").
    const dir = entry.replace(/^"|"$/g, '');
    // Empty and relative entries would mean "the folder that happens to be open".
    if (!path.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** The file `name` (with its extension) on the PATH. */
export const whichOnPath = (name: string): string | undefined => onPath([name], process.env);

/** The program `name` (without an extension) on the PATH. */
export const findProgram = (name: string, env: NodeJS.ProcessEnv = process.env): string | undefined =>
  onPath(isWin ? [`${name}.exe`, `${name}.com`] : [name], env);
