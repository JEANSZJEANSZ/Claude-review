import { compareVersions } from '../update/release';

/** First Claude Code version with the `Interrupt` hook. Older ones may reject a settings file that names it. */
export const TURN_END_MIN = '2.1.335';

/** Whether this Claude Code version knows the events that end a turn without Stop (Interrupt, StopFailure, SessionEnd). */
export function turnEndSupported(version: string | undefined): boolean {
  return !!version && compareVersions(version, TURN_END_MIN) >= 0;
}
