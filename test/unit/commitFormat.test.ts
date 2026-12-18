import { describe, expect, test } from 'vitest';
import {
  assemble,
  autoFix,
  detectStyle,
  header,
  validate,
  type Draft,
  type RepoStyle,
} from '../../src/commitMsg/format';

const conv: RepoStyle = { conventional: true, capitalized: false, ticketPrefix: null };
const plainCap: RepoStyle = { conventional: false, capitalized: true, ticketPrefix: null };

function draft(over: Partial<Draft> = {}): Draft {
  return { type: 'feat', scope: 'hook', subject: 'add x', body: [], breaking: null, ...over };
}

function subjects(conventionalCount: number, total: number, other = 'Update readme'): string[] {
  const out: string[] = [];
  for (let i = 0; i < total; i++) out.push(i < conventionalCount ? `feat(core): add thing ${i}` : `${other} ${i}`);
  return out;
}

describe('detectStyle', () => {
  test('12 of 20 conventional subjects is conventional', () => {
    expect(detectStyle(subjects(12, 20)).conventional).toBe(true);
  });
  test('11 of 20 conventional subjects is not conventional', () => {
    expect(detectStyle(subjects(11, 20)).conventional).toBe(false);
  });
  test('empty list gives the conventional default', () => {
    expect(detectStyle([])).toEqual({ conventional: true, capitalized: false, ticketPrefix: null });
  });
  test('a conventional repo is never capitalized', () => {
    expect(detectStyle(subjects(20, 20)).capitalized).toBe(false);
  });
  test('ticket prefix is detected when at least 60% of subjects carry it', () => {
    const s = [
      ...Array.from({ length: 6 }, (_, i) => `ABC-${i + 1} Fix the thing`),
      ...Array.from({ length: 4 }, () => 'Tidy up'),
    ];
    expect(detectStyle(s).ticketPrefix).toBe('ABC-');
  });
  test('ticket prefix is null below 60%', () => {
    const s = [
      ...Array.from({ length: 5 }, (_, i) => `ABC-${i + 1} Fix the thing`),
      ...Array.from({ length: 5 }, () => 'Tidy up'),
    ];
    expect(detectStyle(s).ticketPrefix).toBeNull();
  });
  test('capitalized when at least 60% of non-conventional subjects start uppercase', () => {
    const s = [...Array.from({ length: 6 }, () => 'Fix bug'), ...Array.from({ length: 4 }, () => 'fix bug')];
    expect(detectStyle(s)).toMatchObject({ conventional: false, capitalized: true });
  });
  test('ticket prefix does not count as an uppercase start', () => {
    const s = Array.from({ length: 10 }, (_, i) => `ABC-${i + 1} fix bug`);
    expect(detectStyle(s)).toMatchObject({ conventional: false, capitalized: false, ticketPrefix: 'ABC-' });
  });
  test('not capitalized when under 60% of non-conventional subjects start uppercase', () => {
    const s = [...Array.from({ length: 5 }, () => 'Fix bug'), ...Array.from({ length: 5 }, () => 'fix bug')];
    expect(detectStyle(s)).toMatchObject({ conventional: false, capitalized: false });
  });
});

describe('header', () => {
  test('conventional header with scope', () => {
    expect(header(draft(), conv)).toBe('feat(hook): add x');
  });
  test('breaking adds ! after the scope', () => {
    expect(header(draft({ breaking: 'old API removed' }), conv)).toBe('feat(hook)!: add x');
  });
  test('conventional header without scope', () => {
    expect(header(draft({ scope: null }), conv)).toBe('feat: add x');
  });
  test('non-conventional capitalized style gives the capitalized subject only', () => {
    expect(header(draft(), plainCap)).toBe('Add x');
  });
});

describe('assemble', () => {
  test('body items become bullets after a blank line', () => {
    const d = draft({ body: ['explain why the cap moved', 'second point'] });
    expect(assemble(d, conv, true)).toBe('feat(hook): add x\n\n- explain why the cap moved\n- second point');
  });
  test('long bullets wrap at 72 with 2-space continuation indent', () => {
    const long = 'word '.repeat(30).trim();
    const out = assemble(draft({ body: [long] }), conv, true);
    const lines = out.split('\n').slice(2);
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(72);
    expect(lines[0].startsWith('- ')).toBe(true);
    for (const l of lines.slice(1)) expect(l.startsWith('  ') && !l.startsWith('   ')).toBe(true);
    expect(lines.map((l) => l.slice(2)).join(' ')).toBe(long);
  });
  test('breaking adds the BREAKING CHANGE footer', () => {
    const d = draft({ body: ['why'], breaking: 'config key renamed' });
    expect(assemble(d, conv, true)).toBe('feat(hook)!: add x\n\n- why\n\nBREAKING CHANGE: config key renamed');
  });
  test('withBody=false gives the header only', () => {
    expect(assemble(draft({ body: ['why'] }), conv, false)).toBe('feat(hook): add x');
  });
  test('withBody=false still adds the BREAKING CHANGE footer', () => {
    const d = draft({ body: ['why'], breaking: 'config key renamed' });
    expect(assemble(d, conv, false)).toBe('feat(hook)!: add x\n\nBREAKING CHANGE: config key renamed');
  });
  test('whitespace-only breaking is ignored: no ! and no footer', () => {
    const d = draft({ body: ['why'], breaking: '   ' });
    expect(header(d, conv)).toBe('feat(hook): add x');
    expect(assemble(d, conv, true)).toBe('feat(hook): add x\n\n- why');
  });
  test('breaking text has internal whitespace collapsed', () => {
    const d = draft({ breaking: 'config\n  key renamed' });
    expect(assemble(d, conv, false)).toBe('feat(hook)!: add x\n\nBREAKING CHANGE: config key renamed');
  });
  test('leading list markers in body items are stripped', () => {
    const d = draft({ body: ['- explain why', '* second', '• third'] });
    expect(assemble(d, conv, true)).toBe('feat(hook): add x\n\n- explain why\n- second\n- third');
  });
  test('a single word longer than the wrap width stays on one line (documented limit)', () => {
    const url = 'https://example.com/' + 'a'.repeat(80);
    const out = assemble(draft({ body: [`see ${url}`] }), conv, true);
    expect(out).toBe(`feat(hook): add x\n\n- see\n  ${url}`);
  });
  test('empty body gives the header only', () => {
    expect(assemble(draft(), conv, true)).toBe('feat(hook): add x');
  });
});

describe('validate', () => {
  test('valid draft has no errors', () => {
    expect(validate(draft(), conv)).toEqual([]);
  });
  test('trailing period', () => {
    expect(validate(draft({ subject: 'add x.' }), conv)).toContain('Subject must not end with a period.');
  });
  test('header longer than 72 characters', () => {
    const d = draft({ subject: 'add ' + 'a'.repeat(70) });
    const len = header(d, conv).length;
    expect(validate(d, conv)).toContain(`Header is longer than 72 characters (${len}).`);
  });
  test('header of exactly 72 characters is valid', () => {
    const prefix = 'feat(hook): ';
    const d = draft({ subject: 'add ' + 'a'.repeat(72 - prefix.length - 4) });
    expect(header(d, conv).length).toBe(72);
    expect(validate(d, conv)).toEqual([]);
  });
  test('past tense names the actual word', () => {
    expect(validate(draft({ subject: 'added x' }), conv)).toContain('Use the imperative mood: "add", not "added".');
  });
  test('third person names the actual word', () => {
    expect(validate(draft({ subject: 'fixes x' }), conv)).toContain('Use the imperative mood: "fix", not "fixes".');
  });
  test('gerund names the actual word', () => {
    expect(validate(draft({ subject: 'updating x' }), conv)).toContain(
      'Use the imperative mood: "update", not "updating".',
    );
  });
  test.each([
    ['added', 'add'], ['fixed', 'fix'], ['updated', 'update'], ['removed', 'remove'], ['changed', 'change'],
    ['implemented', 'implement'], ['refactored', 'refactor'], ['created', 'create'], ['deleted', 'delete'],
    ['improved', 'improve'], ['renamed', 'rename'], ['moved', 'move'], ['adds', 'add'], ['fixes', 'fix'],
    ['updates', 'update'], ['adding', 'add'], ['fixing', 'fix'], ['updating', 'update'],
  ])('non-imperative "%s" maps to "%s"', (word, imp) => {
    expect(validate(draft({ subject: `${word} x` }), conv)).toContain(`Use the imperative mood: "${imp}", not "${word}".`);
  });
  test('uppercase start in conventional style', () => {
    expect(validate(draft({ subject: 'Add x' }), conv)).toContain('Start the subject with a lowercase letter.');
  });
  test('uppercase start is fine in non-conventional style', () => {
    expect(validate(draft({ subject: 'Add x' }), plainCap)).toEqual([]);
  });
  test('subject with surrounding whitespace is valid and emitted trimmed', () => {
    const d = draft({ subject: ' add x ' });
    expect(validate(d, conv)).toEqual([]);
    expect(header(d, conv)).toBe('feat(hook): add x');
    expect(assemble(d, conv, true)).toBe('feat(hook): add x');
  });
  test('first word followed by punctuation is still checked', () => {
    expect(validate(draft({ subject: 'added: x' }), conv)).toContain('Use the imperative mood: "add", not "added".');
  });
  test('empty subject', () => {
    expect(validate(draft({ subject: '   ' }), conv)).toContain('Subject is empty.');
  });
});

describe('autoFix', () => {
  test('removes the trailing period', () => {
    expect(autoFix(draft({ subject: 'add x.' }), conv).subject).toBe('add x');
  });
  test('lowercases the first character in conventional style', () => {
    expect(autoFix(draft({ subject: 'Add x' }), conv).subject).toBe('add x');
  });
  test.each(['added', 'adds', 'adding'])('maps "%s" to "add"', (w) => {
    expect(autoFix(draft({ subject: `${w} x` }), conv).subject).toBe('add x');
  });
  test('maps a capitalized past-tense word to imperative', () => {
    expect(autoFix(draft({ subject: 'Fixed crash' }), conv).subject).toBe('fix crash');
  });
  test('truncates the subject at the last space so the header fits 72', () => {
    const d = draft({ subject: 'add ' + 'longword '.repeat(12).trim() });
    const fixed = autoFix(d, conv);
    expect(header(fixed, conv).length).toBeLessThanOrEqual(72);
    expect(fixed.subject.endsWith(' ')).toBe(false);
    expect(d.subject.startsWith(fixed.subject + ' ')).toBe(true);
  });
  test('hard-cuts a subject with no space to fit', () => {
    const fixed = autoFix(draft({ subject: 'add' + 'a'.repeat(100) }), conv);
    expect(header(fixed, conv).length).toBeLessThanOrEqual(72);
  });
  test('does not mutate the input', () => {
    const d = draft({ subject: 'Added x.' });
    autoFix(d, conv);
    expect(d.subject).toBe('Added x.');
  });
  test('result passes validate', () => {
    const bad = draft({ subject: 'Updated the ' + 'very long description '.repeat(5) + 'here.' });
    expect(validate(bad, conv).length).toBeGreaterThan(0);
    expect(validate(autoFix(bad, conv), conv)).toEqual([]);
  });
  test('an empty subject stays empty and validate still reports it (caller must treat as hard error)', () => {
    const fixed = autoFix(draft({ subject: '  .  ' }), conv);
    expect(fixed.subject).toBe('');
    expect(validate(fixed, conv)).toEqual(['Subject is empty.']);
  });
  test('drops an oversized scope so the header fits', () => {
    const fixed = autoFix(draft({ scope: 's'.repeat(66) }), conv);
    expect(fixed.scope).toBeNull();
    expect(header(fixed, conv)).toBe('feat: add x');
    expect(validate(fixed, conv)).toEqual([]);
  });
  test('maps a first word followed by punctuation', () => {
    expect(autoFix(draft({ subject: 'added: x' }), conv).subject).toBe('add: x');
  });
  test('result passes validate for a breaking draft with long subject', () => {
    const bad = draft({ subject: 'Removes ' + 'old thing '.repeat(10) + '.', breaking: 'gone' });
    expect(validate(autoFix(bad, conv), conv)).toEqual([]);
  });
});

describe('hyphenated first word', () => {
  test('validate does not flag it', () => {
    expect(validate(draft({ subject: 'fixed-width parser' }), conv)).toEqual([]);
  });
  test('autoFix leaves it alone', () => {
    expect(autoFix(draft({ subject: 'fixed-width parser' }), conv).subject).toBe('fixed-width parser');
  });
});
