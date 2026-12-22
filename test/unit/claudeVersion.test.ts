import { describe, expect, test } from 'vitest';
import { TURN_END_MIN, turnEndSupported } from '../../src/install/claudeVersion';

describe('turnEndSupported', () => {
  test.each([
    [undefined, false],
    ['', false],
    ['2.1.334', false],
    ['2.0.999', false],
    ['2.1.335', true],
    ['2.1.354', true],
    ['2.2.0', true],
    ['3.0.0', true],
  ])('%s: %s', (version, want) => {
    expect(turnEndSupported(version)).toBe(want);
  });
  test('the minimum is the first version with the Interrupt hook', () => {
    expect(TURN_END_MIN).toBe('2.1.335');
  });
});
