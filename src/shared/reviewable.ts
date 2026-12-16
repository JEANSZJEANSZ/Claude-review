import type { PendingFile } from './types';

/**
 * A file the review walks through (the i/N bar and top-to-bottom jump). Binary files are grouped away in the views
 * and not part of it.
 */
export const reviewable = (p: { file: PendingFile }): boolean =>
  p.file.kind !== 'binary' && (p.file.status === 'deleted' || p.file.isBinary || p.file.hunks.length > 0);
