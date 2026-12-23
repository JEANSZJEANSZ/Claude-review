// Which pending file comes next. No `vscode` import.

/** The file after (1) or before (-1) the current one, around the end; the first or last when the current one is not in the list. */
export function neighbour<T>(files: readonly T[], isCurrent: (f: T) => boolean, step: 1 | -1): T | undefined {
  const at = files.findIndex(isCurrent);
  if (at < 0) return files[step > 0 ? 0 : files.length - 1];
  return files[(at + step + files.length) % files.length];
}
