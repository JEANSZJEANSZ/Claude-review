// Asks Claude to rewrite one selection. No `vscode` import.
import type { ClaudeBin, runClaude } from '../commitMsg/claudeCli';

export interface InlineEditRequest {
  relPath: string;
  languageId: string;
  instruction: string;
  /** The lines before the selection, at most 60. All texts use LF. */
  before: string;
  selection: string;
  /** The lines after the selection, at most 60. */
  after: string;
}

export type InlineEditResult = { replacement: string; explanation: string } | { error: string };

export interface InlineEditDeps {
  bin: ClaudeBin;
  model: string;
  cwd: string;
  signal?: AbortSignal;
  run?: typeof runClaude;
}

export async function editSelection(_req: InlineEditRequest, _deps: InlineEditDeps): Promise<InlineEditResult> {
  return { error: 'Not available yet.' };
}
