/**
 * Notifications turn `[text](link)` into a link, also one that runs a command. Text from a project (names, errors) or from
 * Claude must not make one.
 */
export const noLinks = (text: string): string => text.replace(/\]\(/g, '] (');

/** The arguments of a `command:` link in Markdown. `encodeURIComponent` leaves brackets, and `)` would end the link. */
export const linkArg = (args: unknown): string =>
  encodeURIComponent(JSON.stringify(args)).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'));
