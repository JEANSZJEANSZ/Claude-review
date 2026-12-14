// Pure parts of the update check: which release in metadata.json, if any, to offer. No VS Code, no network.

/** One release as metadata.json describes it (written by scripts/release.mjs). */
export interface Release {
  version: string;
  /** Absolute https address of the .vsix. */
  url: string;
  /** Lower-case hex; '' when metadata.json has none. */
  sha256: string;
  size: number;
  notes: string;
  mandatory: boolean;
}

/** -1, 0 or 1 comparing dotted numeric versions ("0.2.10" > "0.2.9"). A pre-release tag sorts below its release. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre = ''] = String(v).trim().replace(/^v/, '').split('-', 2);
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}

/**
 * The release metadata.json offers when it is newer than `current` and this editor can run it, else undefined.
 * `url` (or `file`) may be relative to `metaUrl`; only https addresses are accepted.
 */
export function pickRelease(meta: unknown, current: string, editorVersion: string, metaUrl: string): Release | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const m = meta as Record<string, unknown>;
  if (typeof m.version !== 'string' || !m.version) return undefined;
  if (compareVersions(m.version, current) <= 0) return undefined;
  if (typeof m.minVscode === 'string' && m.minVscode && compareVersions(editorVersion, m.minVscode) < 0) return undefined;
  const ref = typeof m.url === 'string' && m.url ? m.url : typeof m.file === 'string' ? m.file : '';
  if (!ref) return undefined;
  let url: URL;
  try {
    url = new URL(ref, metaUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  return {
    version: m.version,
    url: url.toString(),
    sha256: typeof m.sha256 === 'string' ? m.sha256.toLowerCase() : '',
    size: typeof m.size === 'number' ? m.size : 0,
    notes: typeof m.notes === 'string' ? m.notes : '',
    mandatory: m.mandatory === true,
  };
}
