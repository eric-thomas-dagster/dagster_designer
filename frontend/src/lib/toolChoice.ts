/** `list_calendars` -> "List calendars". */
export const toolWords = (name: string) => {
  const words = name.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The tools to start with after signing in: everything, without what the person had left out before. */
export function toolsAfterSignIn(offered: string[], before: string[] = [], chosen = before): string[] {
  const left = new Set(before.filter((t) => !chosen.includes(t)));
  const kept = offered.filter((t) => !left.has(t));
  return kept.length ? kept : offered;
}
