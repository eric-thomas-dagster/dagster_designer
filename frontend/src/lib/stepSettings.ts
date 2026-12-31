// Which of a step's settings the side panel shows first: the ones that say what this step reads or does. Everything
// else stays one click away in the full form.

/** Shown elsewhere in the panel, or Dagster details that belong in the full form. */
const NOT_ESSENTIAL = /^(asset_name|asset_key|name|label|description|group_name|owners|tags|asset_tags|kinds|metadata|deps|key_prefix|code_version|sql_template|upstream_asset_keys?|translation|post_processing|automation_condition|freshness.*|retry.*|partition.*|dynamic_partition.*|column_lineage.*|include_.*(preview|metadata).*|preview_rows|output_type)$/;

const MAX_SHOWN = 6;

function isSimple(schema: any, value: unknown): boolean {
  if (value !== null && typeof value === 'object') {
    return Array.isArray(value) && value.every((v) => typeof v === 'string');
  }
  const type = schema?.type;
  return !type || ['string', 'number', 'integer', 'boolean'].includes(type) || Array.isArray(type);
}

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
}

/** Field names to show, in the schema's order: required ones and ones this step already sets. */
export function essentialSettings(
  properties: Record<string, any> | undefined,
  required: string[] | undefined,
  saved: Record<string, any>,
): string[] {
  const must = new Set(required ?? []);
  const usable = Object.entries(properties ?? {}).filter(([n, s]) => !NOT_ESSENTIAL.test(n) && isSimple(s, saved[n]));
  const needed = usable.filter(([n, s]) => must.has(n) || s?.required === true || s?.['x-dagster-schema-required'] === true);
  const set = usable.filter(([n]) => isSet(saved[n]) && !needed.some(([m]) => m === n));
  const chosen = new Set([...needed, ...set].slice(0, MAX_SHOWN).map(([n]) => n));
  return usable.map(([n]) => n).filter((n) => chosen.has(n));
}

/** The attributes to save: `edited`, without the settings that were left blank and weren't there before. */
export function settingsToSave(edited: Record<string, any>, saved: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(edited).filter(([k, v]) => isSet(v) || k in saved));
}

/** "Path to the CSV file. Supports globs..." -> "Path to the CSV file." */
export function firstSentence(text: string | undefined): string {
  const t = (text ?? '').trim();
  const m = t.match(/^(.+?[.!?])(\s|$)/s);
  const s = m ? m[1] : t;
  return s.length > 140 ? `${s.slice(0, 139)}…` : s;
}
