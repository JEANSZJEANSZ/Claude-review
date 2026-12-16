import { promises as fsp, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { captureBaseline } from '../../src/hook/capture';
import { encodeText } from '../../src/core/text';
import { reviewable } from '../../src/shared/reviewable';
import { storageDirFor } from '../../src/shared/paths';
import { nodeFileIO } from '../../src/store/io';
import { ReviewStore } from '../../src/store/store';
import { hiddenBinaryNote, rejectAllMessage } from '../../src/ui/confirmText';
import { buildOverviewModel, renderOverviewHtml } from '../../src/ui/overviewModel';

let proj: string;
let home: string;
let env: NodeJS.ProcessEnv;
let store: ReviewStore;

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-bin-proj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-bin-home-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
  store = new ReviewStore({ projectDir: proj, storageDir: storageDirFor(proj, env), io: nodeFileIO });
});

afterEach(async () => {
  for (const d of [proj, home]) await fsp.rm(d, { recursive: true, force: true });
});

function write(rel: string, data: string | Buffer): void {
  const p = join(proj, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, data);
}
const capture = (rel: string) => captureBaseline(proj, join(proj, rel), env);
const entries = () => store.files.map((file) => ({ folderKey: 'file:///ws', folderName: 'ws', file, baseText: store.baselineText(file.relPath) }));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13, 0xff, 0x00])]);

async function overwritePng(): Promise<void> {
  write('logo.png', PNG);
  await capture('logo.png');
  write('logo.png', Buffer.from([0x89, 0x50, 0, 7, 7, 7]));
  await store.refresh();
}

describe('binary files', () => {
  test('overwritten PNG: kind binary, grouped under Binary files (1), not reviewable, Undo File restores bytes', async () => {
    await overwritePng();
    const f = store.files.find((x) => x.relPath === 'logo.png')!;
    expect(f.kind).toBe('binary');
    expect(f.isBinary).toBe(true);
    expect(reviewable({ file: f })).toBe(false);

    const m = buildOverviewModel(false, entries());
    expect(m.groups[0].rows).toEqual([]);
    expect(m.groups[0].binaries.map((r) => r.relPath)).toEqual(['logo.png']);
    expect(m.changeCount).toBe(0);
    const html = renderOverviewHtml(m, 'n', 'c');
    expect(html).toContain('Binary files (1)');
    expect(html).toContain('data-action="rejectBinaries"');
    expect(html).toContain('data-action="acceptBinaries"');
    expect(html).toContain('Undo File');
    expect(html).toContain('Keep File');
    expect(html).not.toContain('class="pos"');

    await store.rejectFile('logo.png');
    expect(readFileSync(join(proj, 'logo.png')).equals(PNG)).toBe(true);
  });

  test('showBinaryFiles false: not in the model, Undo All still restores it, confirm says hidden', async () => {
    await overwritePng();
    write('a.txt', 'one\n');
    await capture('a.txt');
    write('a.txt', 'two\n');
    await store.refresh();

    const m = buildOverviewModel(false, entries(), false);
    expect(m.groups[0].rows.map((r) => r.relPath)).toEqual(['a.txt']);
    expect(m.groups[0].binaries).toEqual([]);
    expect(m.hiddenBinaryCount).toBe(1);
    expect(renderOverviewHtml(m, 'n', 'c')).not.toContain('logo.png');

    const hidden = store.files.filter((f) => f.kind === 'binary').length;
    expect(rejectAllMessage(store.files.length, hidden)).toContain('including 1 hidden binary file?');
    expect(rejectAllMessage(2, 0)).not.toContain('hidden');
    expect(hiddenBinaryNote(2)).toBe(', including 2 hidden binary files');

    await store.rejectAll();
    expect(readFileSync(join(proj, 'logo.png')).equals(PNG)).toBe(true);
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('one\n');
  });

  test('Undo / Keep All Binaries touch only binaries', async () => {
    await overwritePng();
    write('a.txt', 'one\n');
    await capture('a.txt');
    write('a.txt', 'two\n');
    await store.refresh();
    await store.rejectBinaries();
    expect(readFileSync(join(proj, 'logo.png')).equals(PNG)).toBe(true);
    expect(store.files.map((f) => f.relPath)).toEqual(['a.txt']);
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('two\n');
  });

  test('Keep All Binaries keeps the new bytes and leaves text pending', async () => {
    await overwritePng();
    write('a.txt', 'one\n');
    await capture('a.txt');
    write('a.txt', 'two\n');
    await store.refresh();
    await store.acceptBinaries();
    expect(readFileSync(join(proj, 'logo.png')).equals(Buffer.from([0x89, 0x50, 0, 7, 7, 7]))).toBe(true);
    expect(store.files.map((f) => f.relPath)).toEqual(['a.txt']);
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('two\n');
  });

  test('edited CP1252 text (no NUL) is undecodable, not binary', async () => {
    write('c.txt', Buffer.from('caf\xe9\n', 'latin1'));
    await capture('c.txt');
    write('c.txt', Buffer.from('caf\xe9 au lait\n', 'latin1'));
    await store.refresh();
    const f = store.files.find((x) => x.relPath === 'c.txt')!;
    expect(f.isBinary).toBe(true);
    expect(f.kind).toBe('undecodable');
  });

  test('empty state names hidden binaries and keeps Keep All / Undo All', async () => {
    await overwritePng();
    const html = renderOverviewHtml(buildOverviewModel(false, entries(), false), 'n', 'c');
    expect(html).toContain('1 hidden binary file still pending');
    expect(html).toContain('data-action="rejectAll"');
    expect(html).toContain('data-action="acceptAll"');
  });

  test('UTF-16 file switched to UTF-8: kind undecodable, stays in the main list', async () => {
    write('u.txt', encodeText('1\n', 'utf16le'));
    await capture('u.txt');
    write('u.txt', '1\n');
    await store.refresh();
    const f = store.files.find((x) => x.relPath === 'u.txt')!;
    expect(f.isBinary).toBe(true);
    expect(f.kind).toBe('undecodable');
    expect(reviewable({ file: f })).toBe(true);
    const m = buildOverviewModel(false, entries());
    expect(m.groups[0].rows.map((r) => r.relPath)).toEqual(['u.txt']);
    expect(m.groups[0].binaries).toEqual([]);
    expect(renderOverviewHtml(m, 'n', 'c')).toContain('Binary file — use the file buttons above.');
  });
});
