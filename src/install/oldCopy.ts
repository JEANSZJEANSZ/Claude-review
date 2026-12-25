// The extension ID changed in 1.0.1 (another publisher and name), so the editor sees the copy from before as another extension.
// Both register the same commands, so only one can run. And the uninstall script of the old copy removes every hook
// entry of this editor, also the entries of this copy: they are put back here.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Memento } from 'vscode';
import { knownProjects } from './removeAll';
import { isEnabled, mergeHooks, parseSettings } from './settings';
import { linkLeavingProject, normPath, readText, registerProject, settingsFilePath, updateCreated, writeSettings } from './settingsFile';

/** The second one was only in test builds of 1.0.1. */
export const OLD_IDS = ['MarqoChocolate.claude-review', 'JEANSZJEANSZ.claude-review'];
/** globalState key: the projects that had hooks while the old copy was installed. */
export const OLD_COPY_KEY = 'claudeReview.oldCopyProjects';

const enabledIn = (projectDir: string): boolean => {
  try {
    return isEnabled(parseSettings(readText(settingsFilePath(projectDir)) ?? ''));
  } catch {
    return false; // unreadable or malformed: not ours to change
  }
};

/** Known projects with hooks, together with those remembered before. */
export function projectsToRemember(before: readonly string[], known: readonly string[] = knownProjects()): string[] {
  const all = new Map(before.map((p) => [normPath(p), p]));
  for (const p of known) if (enabledIn(p)) all.set(normPath(p), p);
  return [...all.values()];
}

/** The user turned Claude Reviewer off in these projects: do not turn it on again. */
export async function forgetProjects(state: Memento, projectDirs: readonly string[]): Promise<void> {
  const before = state.get<string[]>(OLD_COPY_KEY, []);
  const off = new Set(projectDirs.map(normPath));
  const left = before.filter((p) => !off.has(normPath(p)));
  if (left.length < before.length) await state.update(OLD_COPY_KEY, left.length > 0 ? left : undefined);
}

/** After Remove Hooks From All Folders, which can be cancelled or leave some out: forget the projects without hooks. */
export function forgetDisabled(state: Memento): Promise<void> {
  return forgetProjects(state, state.get<string[]>(OLD_COPY_KEY, []).filter((p) => !enabledIn(p)));
}

/** The editor deletes the folder of a removed extension after its uninstall script has run. */
export function oldCopyOnDisk(extensionDir: string): boolean {
  try {
    const dir = path.dirname(extensionDir);
    return fs.readdirSync(dir).some((n) => OLD_IDS.some((id) => n.toLowerCase().startsWith(`${id.toLowerCase()}-`)) && fs.existsSync(path.join(dir, n, 'package.json')));
  } catch {
    return false;
  }
}

/** Write the hooks again where they are gone. Returns the projects that could not be written. */
export async function putHooksBack(projects: readonly string[], hookJs: string, turnEnd: boolean, log: (m: string) => void): Promise<string[]> {
  const failed: string[] = [];
  for (const dir of projects) {
    try {
      if (!fs.existsSync(dir)) continue;
      const file = settingsFilePath(dir);
      const text = readText(file);
      const settings = parseSettings(text ?? '');
      if (isEnabled(settings)) continue;
      const link = linkLeavingProject(dir);
      if (link) throw new Error(`${link} is a link that leads outside the project`);
      const dirExisted = fs.existsSync(path.dirname(file));
      await writeSettings(file, mergeHooks(settings, hookJs, { turnEnd }));
      if (text === undefined) updateCreated(normPath(file), { dir: !dirExisted }); // so that Disable takes it away again
      registerProject(dir);
      log(`hooks put back after the old copy was removed: ${file}`);
    } catch (e) {
      failed.push(dir);
      log(`hooks not put back in ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return failed;
}
