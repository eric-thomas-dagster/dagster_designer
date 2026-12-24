type Attributes = Record<string, unknown>;

const LINES = /^(deps|asset_name|asset_key|per_step_ops)$|upstream|(^|_)asset_keys?$/;

/** Whether an edit changes what a step makes or what it reads from, so the canvas has to be read again. */
export function movesLines(before: Attributes = {}, after: Attributes = {}): boolean {
  const text = (v: unknown) => (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) ? '' : JSON.stringify(v));
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].some((k) => LINES.test(k) && text(before[k]) !== text(after[k]));
}
