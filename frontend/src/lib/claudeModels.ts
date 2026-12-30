/**
 * The Claude models to pick from, by their full names. A short name like "opus" means whatever the Claude Code on that computer
 * knew when it was installed, and that can be a model from long ago.
 */
export const CLAUDES: [string, string][] = [['claude-opus-5-6', 'Claude Opus 5.6'], ['claude-sonnet-5-6', 'Claude Sonnet 5.6'], ['claude-haiku-5-5', 'Claude Haiku 5.5']];
export const BEST_CLAUDE = CLAUDES[0][0];

const partsOf = (model: string) => {
  const m = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/);
  return m && { family: m[1], version: Number(m[2]) * 100 + Number(m[3] ?? 0), said: `${m[2]}${m[3] ? `.${m[3]}` : ''}` };
};

/** Its name for people: "Claude Opus 5.6". */
export function claudeName(model: string): string {
  const known = CLAUDES.find(([id]) => id === model), p = partsOf(model);
  if (known) return known[1];
  if (p) return `Claude ${p.family[0].toUpperCase()}${p.family.slice(1)} ${p.said}`;
  return /^(opus|sonnet|haiku)$/.test(model) ? `${model[0].toUpperCase()}${model.slice(1)}, the version Claude Code picks` : model;
}

/** What a task runs on here: the newest of the kind it ran on, and the best one when Claude doesn't say. Never an older one. */
export function claudeFor(ranOn?: string | null): string {
  if (!ranOn) return BEST_CLAUDE;
  const ran = partsOf(ranOn);
  if (!ran) return CLAUDES.find(([id]) => partsOf(id)!.family === ranOn)?.[0] ?? BEST_CLAUDE;
  const newest = CLAUDES.find(([id]) => partsOf(id)!.family === ran.family)?.[0];
  return newest && partsOf(newest)!.version >= ran.version ? newest : ranOn;
}
