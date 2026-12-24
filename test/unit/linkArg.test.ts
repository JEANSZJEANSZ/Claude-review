import { expect, test } from 'vitest';
import { linkArg } from '../../src/ui/noLinks';

test('a bracket in a file name does not end the link', () => {
  const args = ['src/copy (1).ts', 'h1', 'file:///demo-workspace'];
  expect(linkArg(args)).not.toMatch(/[()\s]/);
  expect(JSON.parse(decodeURIComponent(linkArg(args)))).toEqual(args);
});
