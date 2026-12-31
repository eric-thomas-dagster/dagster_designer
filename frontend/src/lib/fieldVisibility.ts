/**
 * Generic schema.json annotations for fields whose relevance or meaning
 * depends on the current value of another field in the same form --
 * `x-dagster-visible-when` and `x-dagster-label-by`. Not specific to any
 * one component or field: the first users were `bucket_url` on ingestion
 * components (relevant only when `destination` is
 * filesystem/databricks/athena) and static_site_publish (each host's
 * settings per `target`, `protection` sub-fields per `protection.mode`).
 * Documented for schema authors in Eric's component library at
 * docs/SCHEMA_FORM_HINTS.md.
 *
 * Both are read straight off the field's own schema entry, so a schema
 * author opts a field in without any frontend changes -- same convention
 * as `x-dagster-destination-fields`/`ui:widget`.
 *
 * Rule shape: `{"field": "target", "values": ["s3", "gcs"]}`, or a list of
 * such rules that must all hold. `field` names a sibling: a top-level
 * attribute for a top-level field, or a field of the same object for one
 * inside `properties`. Values may be strings, numbers or booleans.
 */

export type RuleValue = string | number | boolean;

export interface VisibleWhenRule {
  field: string;
  values: RuleValue[];
}

export interface LabelByRule {
  field: string;
  labels: Record<string, string>;
}

/** The rules a field declares, as a list (empty when it declares none or the value is malformed). */
export function visibleWhenRules(fieldSchema: any): VisibleWhenRule[] {
  const raw = fieldSchema?.['x-dagster-visible-when'];
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((r): r is VisibleWhenRule => !!r && typeof r.field === 'string' && Array.isArray(r.values));
}

/** The trigger's value as it will be saved: what's set, else the sibling schema's default. */
function triggerValue(field: string, formData: Record<string, unknown>, siblings?: Record<string, any>): unknown {
  const v = formData?.[field];
  if (v !== undefined && v !== null && v !== '') return v;
  return siblings?.[field]?.default;
}

/** Same value, compared loosely across string/number/boolean so `true` matches "true" (YAML round-trips). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === undefined || a === null) return false;
  return a === b || String(a) === String(b);
}

/**
 * True unless the field declares `x-dagster-visible-when` and a named
 * trigger field's current value (or, when unset, its default from
 * `siblings`) isn't in that rule's `values`. A field with no rule is
 * always visible.
 */
export function isFieldVisible(
  fieldSchema: any,
  formData: Record<string, unknown>,
  siblings?: Record<string, any>,
): boolean {
  return visibleWhenRules(fieldSchema).every((rule) => {
    const v = triggerValue(rule.field, formData, siblings);
    return rule.values.some((allowed) => sameValue(v, allowed));
  });
}

/**
 * A copy of `data` without the values of fields hidden by their rules,
 * recursing into nested objects that declare `properties`. Keys the schema
 * doesn't know are kept. Saving this instead of the raw form state means
 * switching e.g. `target` doesn't leave another target's settings behind,
 * which a component's own validator may reject.
 */
export function pruneHiddenFields(
  properties: Record<string, any> | undefined,
  data: Record<string, any>,
): Record<string, any> {
  if (!properties || !data || typeof data !== 'object') return data;
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(data)) {
    const fs = properties[key];
    if (!fs) {
      out[key] = value;
      continue;
    }
    if (!isFieldVisible(fs, data, properties)) continue;
    if (fs.properties && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = pruneHiddenFields(fs.properties, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The field's display label: `x-dagster-label-by`'s entry for the current
 * trigger value when present and non-empty, else the given fallback
 * (callers pass their own prettified-field-name fallback so this stays
 * usable without importing any particular formatting convention).
 */
export function labelFor(fieldSchema: any, formData: Record<string, unknown>, fallback: string): string {
  const rule: LabelByRule | undefined = fieldSchema?.['x-dagster-label-by'];
  if (rule) {
    const byValue = rule.labels?.[formData[rule.field] as string];
    if (byValue) return byValue;
  }
  return fallback;
}

/** A free-form map of scalars (`additionalProperties: {type: string|number|integer|boolean}` and no `properties`). */
export function isScalarMapSchema(fieldSchema: any): boolean {
  if (fieldSchema?.type !== 'object' || fieldSchema.properties) return false;
  const ap = fieldSchema.additionalProperties;
  return !!ap && typeof ap === 'object' && ['string', 'number', 'integer', 'boolean'].includes(ap.type);
}

/** A map of settings to the names their keys are saved under, such as `source_storage_options_env_vars`. */
export const isKeyMap = (name: string | undefined, fieldSchema: any): boolean =>
  fieldSchema?.type === 'object' && !fieldSchema.properties && /(^|_)(storage_options|header)_env_vars$/.test(name ?? '');

/** Key/value rows for a map editor: a row per entry, values shown as text. */
export function mapToRows(value: unknown): Array<[string, string]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v)]);
}

/**
 * The map the rows describe. Rows with a blank key are left out (a row being
 * typed); a later duplicate key wins. Values are coerced to the map's value
 * type when it's numeric or boolean and the text parses as one.
 */
export function rowsToMap(rows: Array<[string, string]>, valueType: string = 'string'): Record<string, RuleValue> {
  const out: Record<string, RuleValue> = {};
  for (const [rawKey, text] of rows) {
    const key = rawKey.trim();
    if (!key) continue;
    if ((valueType === 'number' || valueType === 'integer') && text.trim() !== '' && !Number.isNaN(Number(text))) {
      out[key] = Number(text);
    } else if (valueType === 'boolean' && (text === 'true' || text === 'false')) {
      out[key] = text === 'true';
    } else {
      out[key] = text;
    }
  }
  return out;
}
