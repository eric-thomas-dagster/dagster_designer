type Settings = Record<string, any>;

const empty = (v: unknown) => v === undefined || v === null || v === '';
const same = (a: unknown, b: unknown) => (empty(a) && empty(b)) || JSON.stringify(a) === JSON.stringify(b);

/** What to save when a step changed elsewhere (its file, another window) while its form was open: a setting the person left alone is
 *  what it is `now`, and one they changed is theirs. */
export function withNewer(sent: Settings, openedWith: Settings, now: Settings | undefined): Settings {
  const out = { ...sent };
  if (!now) return out;
  for (const key of new Set([...Object.keys(openedWith), ...Object.keys(now)])) {
    if (same(now[key], openedWith[key]) || !same(sent[key], openedWith[key])) continue;
    if (key in now) out[key] = now[key];
    else delete out[key];
  }
  return out;
}
