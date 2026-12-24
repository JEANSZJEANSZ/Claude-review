export function parseArgs(argv: string[]): { dryRun: boolean; stores: string[] };
export function parseRemote(url: string): { owner: string; repo: string } | undefined;
export function commitState(status: number): 'found' | 'absent' | 'unknown';
export function testState(checkRuns: object[]): { state: string; detail: string };
export function preReleaseChecks(facts: {
  branch: string;
  dirty: string | undefined;
  head: string | undefined;
  remoteMain: string | undefined;
  commit: { state: string };
  tests: { state: string; detail: string };
}): { name: string; ok: boolean; message: string }[];
export function newerThanLive(version: string, live: unknown): { ok: boolean; message: string };
export function changelogFor(text: string, version: string): string;
