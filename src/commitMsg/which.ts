// Finds a program on PATH without starting one. Programs are started by their full path: on Windows a bare name is looked
// up in the working folder first, which would run a `git.exe` that a downloaded project brings.
import * as fs from 'node:fs';
import * as path from 'node:path';

/** `name` in a PATH folder, or undefined. No shell, no `where`/`which` process. */
export function whichOnPath(name: string): string | undefined {
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    // Windows PATH entries may be quoted ("C:\Program Files\x").
    const dir = entry.replace(/^"|"$/g, '');
    // Empty and relative entries would mean "the folder that happens to be open".
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}
