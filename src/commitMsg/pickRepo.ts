// Chooses which git repository a commit message is written for. Pure: no
// `vscode` import, so it is unit-testable.
import { normalizeProjectDir } from '../shared/paths';

export interface RepoLike {
  rootUri: { fsPath: string };
}

/** True when file is root itself or inside it (segment-boundary aware). */
function inside(root: string, file: string): boolean {
  if (file === root) return true;
  return file.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/**
 * The repo to describe:
 * 1. `fromScm` (the Source Control repo the command was invoked from), when it is a known repo;
 * 2. otherwise the repo containing the most pending files (a file counts for its innermost
 *    repo only), ties going to the first in list order;
 * 3. otherwise the only repo;
 * 4. otherwise undefined: the caller lets the user pick.
 */
export function pickRepo<R extends RepoLike>(
  repos: readonly R[],
  opts: { fromScm?: { fsPath: string }; pendingFiles: readonly string[] },
): R | undefined {
  const roots = repos.map((r) => normalizeProjectDir(r.rootUri.fsPath));

  if (opts.fromScm) {
    const want = normalizeProjectDir(opts.fromScm.fsPath);
    const i = roots.indexOf(want);
    if (i >= 0) return repos[i];
  }

  const counts = new Array<number>(repos.length).fill(0);
  for (const f of opts.pendingFiles) {
    const file = normalizeProjectDir(f);
    let best = -1;
    for (let i = 0; i < roots.length; i++) {
      if (inside(roots[i], file) && (best < 0 || roots[i].length > roots[best].length)) best = i;
    }
    if (best >= 0) counts[best]++;
  }
  let top = -1;
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] > 0 && (top < 0 || counts[i] > counts[top])) top = i;
  }
  if (top >= 0) return repos[top];

  return repos.length === 1 ? repos[0] : undefined;
}
