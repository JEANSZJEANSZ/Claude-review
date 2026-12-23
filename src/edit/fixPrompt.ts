// The texts of "Fix with Claude". No `vscode` import.
export interface Problem {
  message: string;
  source?: string;
  code?: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
}

/** The instruction for an edit in place. */
export function fixInstruction(_problems: Problem[]): string {
  return '';
}

/** The prompt for a new Claude Code chat. */
export function chatPrompt(_relPath: string, _problems: Problem[]): string {
  return '';
}
