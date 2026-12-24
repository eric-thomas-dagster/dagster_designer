type Attributes = Record<string, unknown>;

const LINES = /^(deps|asset_name|asset_name_prefix|asset_key|per_step_ops|source|outputs)$|upstream|(^|_)asset_keys?$/;

/** Which steps there are and what each one reads, without what they do. */
const wiring = (steps: unknown) => (Array.isArray(steps) ? steps.map((s) => [s?.id, s?.op, s?.source, s?.sources, s?.inputs]) : steps);

/** Whether an edit changes what a step makes or what it reads from, so the canvas has to be read again. */
export function movesLines(before: Attributes = {}, after: Attributes = {}): boolean {
  const text = (v: unknown) => (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) ? '' : JSON.stringify(v));
  if (after.asset_name_prefix && text(wiring(before.steps)) !== text(wiring(after.steps))) return true;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].some((k) => LINES.test(k) && text(before[k]) !== text(after[k]));
}
