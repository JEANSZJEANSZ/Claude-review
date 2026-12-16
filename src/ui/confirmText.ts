import { plural } from '../shared/plural';

/** `, including 2 hidden binary files` when the Review tab hides binaries that the action still covers; '' otherwise. */
export const hiddenBinaryNote = (hidden: number): string => (hidden > 0 ? `, including ${plural(hidden, 'hidden binary file')}` : '');

/** Confirm text of Undo All over `n` pending files, `hidden` of them binaries the views hide. */
export const rejectAllMessage = (n: number, hidden: number): string =>
  `Reject all changes in ${plural(n, 'file')}${hiddenBinaryNote(hidden)}? Added files will be deleted.`;

/** Confirm text of Undo All Binaries over `n` binary files. */
export const rejectBinariesMessage = (n: number): string => `Reject all changes in ${plural(n, 'binary file')}? Added files will be deleted.`;
