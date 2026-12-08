/** `1 file`, `2 files`: count plus the noun, pluralized with a trailing "s". */
export function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
