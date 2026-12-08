// Hook input contract verified against https://code.claude.com/docs/en/hooks
// (docs.claude.com redirects there): stdin JSON carries tool_name, tool_input, cwd;
// env CLAUDE_PROJECT_DIR is exported to command hooks; settings shape is
// hooks.<Event>[].matcher + .hooks[].{type:"command",command}. matcher is ignored
// for UserPromptSubmit/Stop. tool_input.notebook_path (NotebookEdit) could not be
// confirmed from the fetched part of the page; handled defensively.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { storageDirFor } from '../shared/paths';
import { captureBaseline } from './capture';
import { writeState } from './state';

const TRACKED_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

async function log(storageDir: string | undefined, event: string, message: string): Promise<void> {
  if (!storageDir) return;
  try {
    await fsp.mkdir(storageDir, { recursive: true });
    await fsp.appendFile(path.join(storageDir, 'hook.log'), `${new Date().toISOString()} ${event} ${message}\n`);
  } catch {
    // logging must never fail the hook
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export async function runHook(argv: string[], stdinText: string, env: NodeJS.ProcessEnv): Promise<void> {
  let storageDir: string | undefined;
  const idx = argv.indexOf('--claude-review');
  const event = (idx >= 0 ? argv[idx + 1] : undefined) ?? '(none)';
  try {
    let json: Record<string, unknown> | undefined;
    let parseError: string | undefined;
    try {
      const parsed: unknown = JSON.parse(stdinText);
      if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
      else parseError = 'stdin is not a JSON object';
    } catch (e) {
      parseError = `bad JSON: ${(e as Error).message}`;
    }

    const projectDir = str(env.CLAUDE_PROJECT_DIR) ?? str(json?.cwd);
    if (projectDir) storageDir = storageDirFor(projectDir, env);

    if (event !== 'UserPromptSubmit' && event !== 'PreToolUse' && event !== 'Stop') {
      await log(storageDir, event, `unknown event`);
      return;
    }
    if (!projectDir || !storageDir) return;

    if (event === 'UserPromptSubmit') return await writeState(storageDir, true);
    if (event === 'Stop') return await writeState(storageDir, false);

    if (!json) return await log(storageDir, event, parseError ?? 'no input');
    const tool = str(json.tool_name);
    if (!tool || !TRACKED_TOOLS.has(tool)) return;
    const input = (json.tool_input ?? {}) as Record<string, unknown>;
    const file = str(input.file_path) ?? str(input.notebook_path);
    if (!file) return await log(storageDir, event, `${tool}: no file path`);
    await captureBaseline(projectDir, file, env);
  } catch (e) {
    await log(storageDir, event, `error: ${(e as Error)?.message ?? String(e)}`);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

if (typeof require !== 'undefined' && require.main === module) {
  (async () => {
    try {
      await runHook(process.argv.slice(2), await readStdin(), process.env);
    } catch {
      // never break Claude
    }
    process.exit(0);
  })();
}
