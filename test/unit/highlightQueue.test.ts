import { describe, expect, it } from 'vitest';
import { highlightInTurn } from '../../src/ui/highlightQueue';

const texts = (n: number): [string, string][] => Array.from({ length: n }, (_, i) => [`text ${i}`, `f${i}.ts`]);

describe('highlightInTurn', () => {
  it('lets a click in between two texts', async () => {
    const done: string[] = [];
    let atClick = -1;
    setImmediate(() => (atClick = done.length));
    const all = await highlightInTurn(texts(20), async (text) => void done.push(text), () => true);
    expect(all).toBe(true);
    expect(done).toHaveLength(20);
    expect(atClick).toBeGreaterThanOrEqual(0);
    expect(atClick).toBeLessThanOrEqual(1);
  });

  it('stops as soon as the list on the page has changed', async () => {
    const done: string[] = [];
    let current = true;
    const all = await highlightInTurn(texts(20), async (text) => {
      done.push(text);
      if (done.length === 3) current = false;
    }, () => current);
    expect(all).toBe(false);
    expect(done).toHaveLength(3);
  });

  it('does nothing while a Keep or Undo runs, then goes on', async () => {
    const done: string[] = [];
    let busy = true;
    const run = highlightInTurn(texts(5), async (text) => void done.push(text), () => true, () => busy);
    await new Promise((r) => setTimeout(r, 120));
    expect(done).toHaveLength(0);
    busy = false;
    expect(await run).toBe(true);
    expect(done).toHaveLength(5);
  });
});
