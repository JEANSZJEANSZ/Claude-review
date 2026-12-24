// The model of "Edit with Claude" and "Fix with Claude": the setting, and the list to choose from.
import * as vscode from 'vscode';

const SECTION = 'claudeReview.inlineEdit';

const MODELS = [
  { id: 'haiku', label: 'Haiku', detail: 'Fastest, for small changes' },
  { id: 'sonnet', label: 'Sonnet', detail: 'Default' },
  { id: 'opus', label: 'Opus', detail: 'Strongest, uses more of your limit' },
];
const DEFAULT = 'sonnet';

const wanted = (): string => vscode.workspace.getConfiguration(SECTION).get<string>('model', DEFAULT);

/** The model to use; `unknown` is a value in the settings that is not one of ours. */
export function editModel(): { model: string; unknown?: string } {
  const value = wanted();
  return MODELS.some((m) => m.id === value) ? { model: value } : { model: DEFAULT, unknown: value };
}

/** The name of the model to use, as shown to the user. */
export const editModelLabel = (): string => MODELS.find((m) => m.id === editModel().model)!.label;

/** Let the user choose the model. It is saved in the user settings, so the next edits use it too. */
export async function chooseEditModel(): Promise<void> {
  const now = editModel().model;
  const picked = await vscode.window.showQuickPick(
    MODELS.map((m) => ({ id: m.id, label: m.label, description: m.id === now ? `${m.detail} (selected)` : m.detail })),
    { placeHolder: 'Model for Edit with Claude and Fix with Claude' },
  );
  if (!picked || picked.id === now) return;
  try {
    await vscode.workspace.getConfiguration(SECTION).update('model', picked.id, vscode.ConfigurationTarget.Global);
  } catch (e) {
    void vscode.window.showErrorMessage(`The model could not be saved in your settings: ${e instanceof Error ? e.message : String(e)}`);
  }
}
