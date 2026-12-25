import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { snapshotBudgetMs } from '../../src/hook/hook';
import { readState, updateState, writeState } from '../../src/hook/state';
import { NOTICES_CAP, appendNotice, isRecentDuplicate, readNotices } from '../../src/hook/notices';
import type { Notice } from '../../src/shared/types';
import { nextTurn, noticesToShow, warningText } from '../../src/ui/noticesModel';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(os.tmpdir(), 'cr-notice-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('notices.json', () => {
  test('appends newest last with at/kind/folder/message', () => {
    appendNotice(dir, { kind: 'git-missing', folder: '/p', message: 'a' }, 1);
    appendNotice(dir, { kind: 'fill-budget', folder: '/p', message: 'b' }, 2);
    expect(readNotices(dir)).toEqual([
      { at: 1, kind: 'git-missing', folder: '/p', message: 'a' },
      { at: 2, kind: 'fill-budget', folder: '/p', message: 'b' },
    ]);
  });
  test('capped at 50, oldest dropped', () => {
    for (let i = 0; i < 60; i++) appendNotice(dir, { kind: 'ignored-cap', folder: '/p', message: `m${i}` }, i);
    const all = readNotices(dir);
    expect(all).toHaveLength(NOTICES_CAP);
    expect(NOTICES_CAP).toBe(50);
    expect(all[0].message).toBe('m10');
    expect(all[49].message).toBe('m59');
  });
  test('garbage file reads as none', () => {
    writeFileSync(join(dir, 'notices.json'), '{nope');
    expect(readNotices(dir)).toEqual([]);
    appendNotice(dir, { kind: 'git-missing', folder: '/p', message: 'x' });
    expect(readNotices(dir)).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, 'notices.json'), 'utf8'))).toHaveLength(1);
  });
});

describe('snapshot budget setting', () => {
  test('config seconds become ms; missing or invalid is 20000', async () => {
    expect(await snapshotBudgetMs(dir)).toBe(20000);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ trackBash: true, snapshotBudgetSeconds: 7 }));
    expect(await snapshotBudgetMs(dir)).toBe(7000);
    for (const bad of ['7', 3, 99, null, Number.NaN]) {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ snapshotBudgetSeconds: bad }));
      expect(await snapshotBudgetMs(dir)).toBe(20000);
    }
    writeFileSync(join(dir, 'config.json'), '{bad');
    expect(await snapshotBudgetMs(dir)).toBe(20000);
  });
});

describe('which notices to show', () => {
  const n = (at: number, message = 'm'): Notice => ({ at, kind: 'snapshot-timeout', folder: '/proj', message });
  const base = { turnStart: 100, muted: [] as string[], shownThisTurn: false, folder: '/proj' };
  test('only notices from the current turn', () => {
    expect(noticesToShow([n(50), n(100), n(150)], base).map((x) => x.at)).toEqual([100, 150]);
    expect(noticesToShow([n(50)], base)).toEqual([]);
  });
  test('muted folder shows nothing, compared normalized', () => {
    expect(noticesToShow([n(150)], { ...base, muted: ['/proj/'] })).toEqual([]);
    expect(noticesToShow([n(150)], { ...base, muted: ['/other'] })).toHaveLength(1);
  });
  test('once per folder per turn', () => {
    expect(noticesToShow([n(150)], { ...base, shownThisTurn: true })).toEqual([]);
  });
  test('text names the folder and the newest message', () => {
    expect(warningText('proj', [n(1, 'first.'), n(2, 'snapshot timed out (36,935 files)')])).toBe(
      'Claude Reviewer may have missed shell changes in proj: snapshot timed out (36,935 files) (and 1 more).',
    );
    expect(warningText('proj', [n(1, 'git was not found.')])).toBe('Claude Reviewer may have missed shell changes in proj: git was not found.');
  });
});

describe('turn tracking', () => {
  const track = { turnStart: 1000, running: false };
  test('turnStartedAt is the turn start and a change is a new turn', () => {
    const a = nextTurn(track, { running: true, turnStartedAt: 5000, updatedAt: '' }, 9999);
    expect(a).toEqual({ track: { turnStart: 5000, turnId: 5000, running: true }, newTurn: true });
    const b = nextTurn(a.track, { running: true, turnStartedAt: 5000, updatedAt: new Date(8000).toISOString() }, 9999); // later writes do not move it
    expect(b.track.turnStart).toBe(5000);
    expect(b.newTurn).toBe(false);
    const c = nextTurn(b.track, { running: false, turnStartedAt: 5000, updatedAt: '' }, 9999); // Stop keeps it
    expect(c.track.turnStart).toBe(5000);
    expect(nextTurn(c.track, { running: true, turnStartedAt: 7000, updatedAt: '' }, 9999).newTurn).toBe(true);
  });
  test('a finished turn seen at first sight is history', () => {
    const r = nextTurn(track, { running: false, turnStartedAt: 500, updatedAt: '' }, 9999);
    expect(r.newTurn).toBe(false);
    expect(r.track.turnStart).toBe(1000);
  });
  test('without turnStartedAt it falls back to the running edge and updatedAt', () => {
    const r = nextTurn(track, { running: true, updatedAt: new Date(4000).toISOString() }, 9999);
    expect(r).toEqual({ track: { turnStart: 4000, running: true }, newTurn: true });
  });
});

describe('turnStartedAt in state', () => {
  test('set at turn start, kept by later updates and by the unlock', async () => {
    await writeState(dir, { running: true, turnStartedAt: 1234 });
    await updateState(dir, (st) => void (st.linked = ['/x']));
    expect((await readState(dir)).turnStartedAt).toBe(1234);
    await writeState(dir, { running: false });
    expect((await readState(dir)).turnStartedAt).toBe(1234);
    await writeState(dir, { running: true, turnStartedAt: 99999 });
    expect((await readState(dir)).turnStartedAt).toBe(99999);
  });
});

describe('birthtime-unreliable notice', () => {
  test('a stored notice of that kind is accepted by readNotices', () => {
    appendNotice(dir, { kind: 'birthtime-unreliable', folder: '/p', message: "New files created by shell commands can't be shown as added on this filesystem." }, 5);
    expect(readNotices(dir)).toEqual([{ at: 5, kind: 'birthtime-unreliable', folder: '/p', message: "New files created by shell commands can't be shown as added on this filesystem." }]);
  });
});

describe('isRecentDuplicate', () => {
  const add = (message: string, at: number, kind: 'fill-incomplete' | 'git-missing' = 'fill-incomplete') => appendNotice(dir, { kind, folder: 'f', message }, at);
  test('true for the newest notice with the same kind and message under a minute old', () => {
    add('busy', 1_000_000);
    expect(isRecentDuplicate(dir, 'fill-incomplete', 'busy', 1_000_000 + 59_999)).toBe(true);
  });
  test('false at a minute, for another message or kind, when the match is not the newest, or with no notices', () => {
    expect(isRecentDuplicate(dir, 'fill-incomplete', 'busy', 5)).toBe(false);
    add('busy', 1_000_000);
    expect(isRecentDuplicate(dir, 'fill-incomplete', 'busy', 1_000_000 + 60_000)).toBe(false);
    expect(isRecentDuplicate(dir, 'fill-incomplete', 'other', 1_000_001)).toBe(false);
    expect(isRecentDuplicate(dir, 'git-missing', 'busy', 1_000_001)).toBe(false);
    add('other', 1_000_002);
    expect(isRecentDuplicate(dir, 'fill-incomplete', 'busy', 1_000_003)).toBe(false);
  });
});
