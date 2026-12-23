/** How often a paused queue looks again. */
const PAUSE_MS = 50;

/**
 * Highlight `texts` one after the other. Each one blocks the extension host while it is tokenized, and hundreds of files
 * in one go took seconds in which a click on Keep All had to wait. So:
 * - The host gets a turn between two texts.
 * - Nothing is highlighted while `isBusy`: Keep All takes many short steps, and each would wait for one more text.
 * - The rest is skipped once `isCurrent` is false.
 * Returns whether every text was done.
 */
export async function highlightInTurn(
  texts: readonly (readonly [text: string, relPath: string])[],
  highlight: (text: string, relPath: string) => Promise<unknown>,
  isCurrent: () => boolean,
  isBusy: () => boolean = () => false,
): Promise<boolean> {
  for (const [text, relPath] of texts) {
    // setImmediate, not a promise: only then are waiting messages (clicks) handled.
    await new Promise<void>((resolve) => setImmediate(resolve));
    while (isCurrent() && isBusy()) await new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS));
    if (!isCurrent()) return false;
    await highlight(text, relPath);
  }
  return isCurrent();
}
