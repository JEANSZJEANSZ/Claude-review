/**
 * Notifications turn `[text](link)` into a link, also one that runs a command. Text from a project (names, errors) or from
 * Claude must not make one.
 */
export const noLinks = (text: string): string => text.replace(/\]\(/g, '] (');
