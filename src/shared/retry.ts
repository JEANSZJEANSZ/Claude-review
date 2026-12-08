/**
 * Windows briefly locks a file that another process (an indexer, antivirus, VS Code's own
 * post-save work, or a concurrent reader) has open: writes, renames and deletes then fail with
 * EBUSY / EPERM / EACCES, and deleting a directory can fail with ENOTEMPTY while a delete is
 * pending. These clear within milliseconds, so retry a few times with backoff.
 */
const TRANSIENT_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const TRANSIENT_MESSAGE = /\b(EBUSY|EPERM|EACCES|ENOTEMPTY)\b/;

export function isTransientFsError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (code && TRANSIENT_CODES.has(code)) return true;
  // vscode.FileSystemError wraps the node error: code 'Unknown', errno name in the message.
  return e instanceof Error && TRANSIENT_MESSAGE.test(e.message);
}

/** Run `fn`, retrying transient file-lock errors (default: 6 tries, ~375 ms worst case). */
export async function retryTransient<T>(fn: () => PromiseLike<T>, attempts = 6, delayMs = 25): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts || !isTransientFsError(e)) throw e;
      await new Promise((r) => setTimeout(r, delayMs * i));
    }
  }
}
