export function runRelease(deps: {
  root: string;
  argv: string[];
  env: Record<string, string | undefined>;
  run: (command: string, args: string[], options: any) => { status: number | null; stdout: string };
  fetch: (url: string, init?: any) => Promise<{ status: number; json: () => Promise<any> }>;
  log: (line: string) => void;
}): Promise<number>;
