import { describe, expect, it } from 'vitest';
import { StaleHunkError } from '../../src/core/apply';
import { isTransientFsError, retryTransient } from '../../src/shared/retry';

const err = (code: string) => Object.assign(new Error(`${code}: busy`), { code });

describe('retryTransient', () => {
  it('classifies transient lock errors, including wrapped messages', () => {
    expect(isTransientFsError(err('EBUSY'))).toBe(true);
    expect(isTransientFsError(err('EPERM'))).toBe(true);
    expect(isTransientFsError(new Error('Error: EBUSY: resource busy or locked, open x'))).toBe(true);
    expect(isTransientFsError(err('ENOENT'))).toBe(false);
    expect(isTransientFsError('EBUSY')).toBe(false);
  });

  it('never retries StaleHunkError, even if its message names an errno-like file', async () => {
    expect(isTransientFsError(new StaleHunkError('EBUSY: x.txt changed in the editor'))).toBe(false);
    expect(isTransientFsError(new Error('EPERM.txt changed in the editor'))).toBe(false);
    let n = 0;
    await expect(
      retryTransient(
        () => {
          n++;
          throw new StaleHunkError('a.txt changed in the editor since it was read');
        },
        6,
        1,
      ),
    ).rejects.toBeInstanceOf(StaleHunkError);
    expect(n).toBe(1);
  });

  it('re-runs the whole closure on each attempt (freshness re-checked per attempt)', async () => {
    const order: string[] = [];
    let attempt = 0;
    let edited = false;
    await expect(
      retryTransient(
        async () => {
          attempt++;
          order.push(`check${attempt}`);
          if (edited) throw new StaleHunkError();
          order.push(`write${attempt}`);
          edited = true; // the user types while the retry sleeps
          throw err('EBUSY');
        },
        6,
        1,
      ),
    ).rejects.toBeInstanceOf(StaleHunkError);
    expect(order).toEqual(['check1', 'write1', 'check2']);
  });

  it('retries transient errors until success', async () => {
    let n = 0;
    const v = await retryTransient(
      async () => {
        if (++n < 3) throw err('EBUSY');
        return 'ok';
      },
      6,
      1,
    );
    expect(v).toBe('ok');
    expect(n).toBe(3);
  });

  it('does not retry other errors and gives up after the attempt limit', async () => {
    let n = 0;
    await expect(
      retryTransient(
        async () => {
          n++;
          throw err('ENOENT');
        },
        6,
        1,
      ),
    ).rejects.toThrow('ENOENT');
    expect(n).toBe(1);
    n = 0;
    await expect(
      retryTransient(
        async () => {
          n++;
          throw err('EBUSY');
        },
        4,
        1,
      ),
    ).rejects.toThrow('EBUSY');
    expect(n).toBe(4);
  });
});
