// Which pending file comes next. No `vscode` import.

/** The file after (1) or before (-1) the current one, around the end; the first or last when the current one is not in the list. */
export function neighbour<T>(_files: readonly T[], _isCurrent: (f: T) => boolean, _step: 1 | -1): T | undefined {
  return undefined;
}
