/**
 * Pure logic behind the ingestion wizard: which of a component's schema fields belong on which step, how a
 * credential is recognised, how a destination's structured fields become a connection string, and what the wizard
 * finally writes. No React here so it can be tested directly.
 */

import { fits, serviceOf, wantedService, wantedTypes } from './connectionChoices';
import { DEFAULT_DESTINATION_RULE, DESTINATION_ENUM } from './ingestionDestinations';
import { isFieldVisible, type VisibleWhenRule } from './fieldVisibility';

export type FieldSchema = {
  type?: string;
  label?: string;
  description?: string;
  default?: unknown;
  enum?: string[];
  items?: { type?: string };
  'ui:widget'?: string;
  'x-dagster-group'?: string;
  'x-dagster-destination-fields'?: DestinationRule;
  [key: string]: unknown;
};

export type DestinationField = {
  name: string;
  label?: string;
  required?: boolean;
  description?: string;
  widget?: string;
  default?: string;
};

export type DestinationOption = {
  fields?: DestinationField[];
  template?: { base: string; query_params?: Record<string, string> };
  credential_format?: 'json_blob';
  description?: string;
  placeholder?: string;
};

export type DestinationRule = {
  trigger_field: string;
  related_env_var_field?: string;
  options: Record<string, DestinationOption>;
};

export type ComponentSchemaShape = {
  properties?: Record<string, FieldSchema>;
  required?: string[];
};

// Fields every asset-producing component shares. They go on the Review step ("Asset details"), never on Connect.
const ASSET_DETAIL_FIELDS = new Set([
  'asset_name', 'description', 'group_name', 'owners', 'asset_tags', 'kinds', 'deps', 'column_lineage',
  'freshness_max_lag_minutes', 'freshness_cron', 'include_preview_metadata', 'preview_rows', 'on_schema_change',
  'asset_shape', 'hash_columns', 'hash_salt', 'hash_salt_env_var', 'exclude_columns', 'max_rows_per_resource',
]);
const DESTINATION_FIELDS = new Set([
  'destination', 'dataset_name', 'destination_credentials_url', 'destination_credentials_env_var', 'bucket_url',
  'athena_query_result_bucket', 'persist_only', 'destination_file_format',
]);
const isRetryField = (n: string) => /^retry_policy_/.test(n);
const isPartitionField = (n: string) =>
  /^partition_/.test(n) || n === 'dynamic_partition_name' || /^backfill_policy/.test(n);

export type FieldGroups = {
  connect: string[];
  destination: string[];
  partitions: string[];
  assetDetails: string[];
  advanced: string[];
};

/** Which step each of a component's fields belongs on, in schema order. */
export function groupFields(schema: ComponentSchemaShape): FieldGroups {
  const out: FieldGroups = { connect: [], destination: [], partitions: [], assetDetails: [], advanced: [] };
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    if (name === 'asset_name') continue; // asked for first, on its own
    if (DESTINATION_FIELDS.has(name) || field['x-dagster-group'] === 'destination') out.destination.push(name);
    else if (isPartitionField(name)) out.partitions.push(name);
    else if (ASSET_DETAIL_FIELDS.has(name)) out.assetDetails.push(name);
    else if (isRetryField(name) || field['x-dagster-group'] === 'advanced') out.advanced.push(name);
    else out.connect.push(name);
  }
  return out;
}

/** True when the field holds the NAME of an environment variable (`api_key_env_var`, `database_url_env`, ...). */
export function isEnvVarNameField(name: string, field?: FieldSchema): boolean {
  return /(_env_var|_env|_envvar)$/.test(name) || field?.['ui:widget'] === 'env_var';
}

const SECRET_NAME = /(^|_)(api_?key|access_?token|auth_?token|token|secret|client_?secret|password|passwd|private_?key)$/;

/** A field that takes a secret VALUE directly (as opposed to the name of a variable holding it). */
export function isSecretValueField(name: string, field?: FieldSchema): boolean {
  if (isEnvVarNameField(name, field)) return false;
  return field?.['ui:widget'] === 'password' || SECRET_NAME.test(name);
}

/** The env-var NAME field that stands in for a secret value field, if the schema has one (`api_key` <-> `api_key_env_var`). */
export function envVarCounterpart(name: string, props: Record<string, FieldSchema>): string | null {
  for (const suffix of ['_env_var', '_env']) {
    if (props[name + suffix]) return name + suffix;
  }
  return null;
}

export const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
export const isValidEnvName = (name: string) => ENV_NAME_PATTERN.test(name);

/** A sensible variable name to offer: `anthropic_usage_ingestion` + `admin_api_key_env_var` -> ANTHROPIC_ADMIN_API_KEY. */
export function suggestEnvName(fieldName: string, sourceName: string): string {
  const stem = fieldName.replace(/_(env_var|env|envvar)$/, '');
  const source = sourceName.replace(/_(ingestion|to_database_asset|source)$/, '').split('_')[0] || '';
  const upper = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const a = upper(source);
  const b = upper(stem);
  return b.startsWith(a) || !a ? b : `${a}_${b}`;
}

export const humanize = (name: string) =>
  name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\b(Api|Url|Id|Sql|Uri)\b/g, (w) => w.toUpperCase());

export const labelFor = (name: string, field?: FieldSchema) => field?.label || humanize(name);

/** A usable asset name: lowercase letters, digits and underscores, not starting with a digit. */
export function sanitizeAssetName(text: string): string {
  const s = text.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[0-9]/.test(s) ? `_${s}` : s;
}

/** What to keep while someone is still typing an asset name: the same characters as `sanitizeAssetName`, but nothing is trimmed, so a trailing
 * underscore survives until the next letter arrives (trimming on every keystroke made `partner_invoices` impossible to type). Tidy it on blur. */
export function typingAssetName(text: string): string {
  const s = text.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return /^[0-9]/.test(s) ? `_${s}` : s;
}

export function defaultAssetName(componentType: string): string {
  const cls = componentType.slice(componentType.lastIndexOf('.') + 1).replace(/Component$/, '');
  const snake = cls.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase();
  return sanitizeAssetName(snake.replace(/_ingestion$/, ''));
}

/** Connection string from a destination's structured fields (same rules the full form uses). */
export function assembleDestinationUrl(option: DestinationOption, values: Record<string, string>): string {
  const get = (name: string) => values[name] || option.fields?.find((f) => f.name === name)?.default || '';
  let url = String(option.template?.base ?? '').replace(/\{(\w+)\}/g, (_m, key: string) => encodeURIComponent(get(key)));
  const params = Object.entries(option.template?.query_params ?? {})
    .map(([q, field]) => [q, get(field)] as const)
    .filter(([, v]) => v)
    .map(([q, v]) => `${q}=${encodeURIComponent(v)}`);
  if (params.length) url += (url.includes('?') ? '&' : '?') + params.join('&');
  return url;
}

export function missingDestinationFields(option: DestinationOption | undefined, values: Record<string, string>): string[] {
  return (option?.fields ?? []).filter((f) => f.required && !values[f.name] && !f.default).map((f) => f.label || f.name);
}

// ── Partitions ───────────────────────────────────────────────────────────────────────────────────────────────
export const PARTITION_KINDS = [
  { value: '', label: 'No partitions', hint: 'Each run loads everything.' },
  { value: 'daily', label: 'Daily', hint: 'One partition per day. Backfill any day.' },
  { value: 'hourly', label: 'Hourly', hint: 'One partition per hour.' },
  { value: 'weekly', label: 'Weekly', hint: 'One partition per week.' },
  { value: 'monthly', label: 'Monthly', hint: 'One partition per month.' },
  { value: 'static', label: 'Fixed list', hint: 'A fixed set of named partitions, such as regions.' },
  { value: 'dynamic', label: 'Dynamic', hint: 'Partitions added over time, such as one per customer.' },
] as const;

export type PartitionChoice = { type: string; start: string; values: string; dynamicName: string };
export const NO_PARTITIONS: PartitionChoice = { type: '', start: '', values: '', dynamicName: '' };
const TIME_BASED = new Set(['daily', 'hourly', 'weekly', 'monthly']);
export const isTimePartition = (type: string) => TIME_BASED.has(type);

export function partitionProblem(p: PartitionChoice): string | null {
  if (isTimePartition(p.type) && !/^\d{4}-\d{2}-\d{2}/.test(p.start.trim())) return 'Pick a start date for the first partition.';
  if (p.type === 'static' && !p.values.split(',').some((v) => v.trim())) return 'List at least one partition value.';
  if (p.type === 'dynamic' && !p.dynamicName.trim()) return 'Name the dynamic partition set.';
  return null;
}

// ── Secret values: an env var reference or a typed value ────────────────────────────────────────────────────
/** What a credential field holds while editing: a variable to read at run time (recommended) or the value itself. */
export type SecretValue = { __secret: true; mode: 'env' | 'value'; envName: string; value: string };
export const isSecretValue = (v: unknown): v is SecretValue =>
  typeof v === 'object' && v !== null && (v as SecretValue).__secret === true;
export const newSecret = (fieldName: string, sourceName: string): SecretValue =>
  ({ __secret: true, mode: 'env', envName: suggestEnvName(fieldName, sourceName), value: '' });

/** How a variable is referenced inside a component's YAML (Dagster's own template syntax; None when unset). */
export const envTemplate = (name: string) => `{{ env.${name} }}`;
const ENV_TEMPLATE = /^\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;
export const envTemplateName = (text: string): string | null => ENV_TEMPLATE.exec(text.trim())?.[1] ?? null;

/** The value a secret writes: the template for a variable, the text for a typed value, nothing when empty. */
export function secretToConfig(s: SecretValue): string | undefined {
  if (s.mode === 'env') return s.envName.trim() ? envTemplate(s.envName.trim()) : undefined;
  return s.value.trim() ? s.value : undefined;
}

// ── Final attributes ─────────────────────────────────────────────────────────────────────────────────────────
export type WizardState = {
  assetName: string;
  /** Values for connect / asset-detail / advanced fields, keyed by field name. */
  values: Record<string, unknown>;
  destination: {
    kind: string; // '' = keep as a DataFrame (no destination)
    credentialMode: 'env' | 'fields';
    envName: string;
    fieldValues: Record<string, Record<string, string>>;
    datasetName: string;
    bucketUrl: string;
    /** What to write when the destination is a folder; CSV unless chosen otherwise. */
    fileType?: string;
    athenaQueryResultBucket: string;
    persistOnly: boolean;
  };
  partitions: PartitionChoice;
};

const isBlank = (v: unknown) =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

/** The attributes to write: only what was set, so the saved file stays small and readable. */
export function buildAttributes(schema: ComponentSchemaShape, state: WizardState): Record<string, unknown> {
  const props = schema.properties ?? {};
  const attrs: Record<string, unknown> = { asset_name: state.assetName };

  for (const [name, raw] of Object.entries(state.values)) {
    const value = isSecretValue(raw) ? secretToConfig(raw) : raw;
    if (!props[name] || isBlank(value)) continue;
    if (value === props[name].default) continue;
    attrs[name] = value;
  }
  // A chosen saved connection replaces the inline connection fields; don't write both.
  for (const name of Object.keys(props)) {
    if (isResourceField(name, props[name]) && attrs[name]) for (const r of fieldsReplacedBy(props, name)) delete attrs[r];
  }
  // A conditional field that isn't showing (an archive folder when nothing is archived) is not written.
  for (const name of Object.keys(attrs)) {
    if (name !== 'asset_name' && !isVisible(props, attrs, name)) delete attrs[name];
  }

  const d = state.destination;
  if (d.kind && props.destination) {
    attrs.destination = d.kind;
    const rule = props.destination_credentials_url?.['x-dagster-destination-fields'] ?? DEFAULT_DESTINATION_RULE;
    const option = rule.options?.[d.kind];
    // Destinations without a credential form (DuckDB, storage, Databricks, Athena) read theirs from the environment.
    if (option && d.credentialMode === 'env' && d.envName) {
      attrs[rule.related_env_var_field ?? 'destination_credentials_env_var'] = d.envName;
    } else if (option && d.credentialMode === 'fields') {
      const raw = option.credential_format === 'json_blob' ? d.fieldValues[d.kind]?.__json : '';
      const url = option.credential_format === 'json_blob' ? raw : assembleDestinationUrl(option, d.fieldValues[d.kind] ?? {});
      if (url) attrs.destination_credentials_url = url;
    }
    if (d.datasetName) attrs.dataset_name = d.datasetName;
    if (d.bucketUrl) attrs.bucket_url = d.bucketUrl.trim();
    // Older versions of the library don't have the choice; the files are then dlt's compressed JSON.
    if (d.kind === 'filesystem' && props.destination_file_format) attrs.destination_file_format = d.fileType || 'csv';
    if (d.athenaQueryResultBucket) attrs.athena_query_result_bucket = d.athenaQueryResultBucket;
    // Files can't be read back as a table afterwards, so there is no choice to make.
    const persistOnly = d.kind === 'filesystem' || d.persistOnly;
    if (props.persist_only && persistOnly !== props.persist_only.default) attrs.persist_only = persistOnly;
  }

  const p = state.partitions;
  if (p.type && props.partition_type) {
    attrs.partition_type = p.type === 'dynamic' ? 'dynamic' : p.type;
    if (isTimePartition(p.type) && p.start) attrs.partition_start = p.start.trim();
    if (p.type === 'static') attrs.partition_values = p.values.split(',').map((v) => v.trim()).filter(Boolean).join(',');
    if (p.type === 'dynamic' && p.dynamicName) attrs.dynamic_partition_name = p.dynamicName.trim();
  }
  return attrs;
}

/** Names of environment variables the final attributes point at. */
export function referencedEnvVars(schema: ComponentSchemaShape, attrs: Record<string, unknown>): string[] {
  const props = schema.properties ?? {};
  const names = new Set<string>();
  for (const [name, value] of Object.entries(attrs)) {
    if (typeof value !== 'string' || !value) continue;
    if (isEnvVarNameField(name, props[name]) || name === 'destination_credentials_env_var') names.add(value);
    else {
      const fromTemplate = envTemplateName(value);
      if (fromTemplate) names.add(fromTemplate);
    }
  }
  return [...names];
}

// ── Rules: visibility, required-unless, and what counts as "up front" ───────────────────────────────────────
type Rules = {
  required?: boolean;
  'x-dagster-schema-required'?: boolean;
  'x-dagster-required-unless'?: string[];
  'x-dagster-visible-when'?: VisibleWhenRule | VisibleWhenRule[];
};
const rulesOf = (f?: FieldSchema) => (f ?? {}) as Rules;

const hasValue = (v: unknown) =>
  !(v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) ||
    (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0));

/** A field's value as it will be saved: what was set, else the schema default. */
const effective = (props: Record<string, FieldSchema>, attrs: Record<string, unknown>, key: string) =>
  attrs[key] !== undefined ? attrs[key] : props[key]?.default;

/** False when the field declares `x-dagster-visible-when` and its trigger field has another value. */
export function isVisible(props: Record<string, FieldSchema>, attrs: Record<string, unknown>, name: string): boolean {
  // Same rule as the full config form (lists of rules, boolean values, the trigger's default when unset).
  return isFieldVisible(props[name], attrs, props);
}

/** Required outright (schema `required` list or the field's own flag), or required unless an alternative is set. */
export function isRequired(schema: ComponentSchemaShape, attrs: Record<string, unknown>, name: string): boolean {
  const props = schema.properties ?? {};
  if ((schema.required ?? []).includes(name) || rulesOf(props[name]).required === true || rulesOf(props[name])['x-dagster-schema-required'] === true) return true;
  const unless = rulesOf(props[name])['x-dagster-required-unless'];
  // A saved connection OR a username and password: each says "required unless the other". Ask for the plain fields and
  // leave the saved connection as the shortcut it is, rather than marking both.
  if (unless && isResourceField(name, props[name]) && fieldsReplacedBy(props, name).some((k) => unless.includes(k))) return false;
  return !!unless && !unless.some((k) => hasValue(attrs[k]));
}

/** Names of visible, required fields that are still empty, in schema order. */
export function missingRequiredNames(schema: ComponentSchemaShape, attrs: Record<string, unknown>): string[] {
  const props = schema.properties ?? {};
  return Object.keys(props).filter(
    (n) => isVisible(props, attrs, n) && isRequired(schema, attrs, n) && !hasValue(effective(props, attrs, n)) && n !== 'persist_only',
  );
}

/** Required fields (by the schema) that the attributes still lack, as labels. */
export function missingRequired(schema: ComponentSchemaShape, attrs: Record<string, unknown>): string[] {
  const props = schema.properties ?? {};
  return missingRequiredNames(schema, attrs).map((n) => labelFor(n, props[n]));
}

const CONNECTION_NAME = /^(host|hostname|url|base_url|endpoint|account|account_id|domain|subdomain|workspace|instance|project|project_id|database|bucket_name|region_name|username|user)$/;

/** The file or folder a source reads. A schema that also takes it from another step doesn't mark it required. */
const WHAT_IT_READS = /^(file_path|path|folder|folder_path|directory|directory_path)$/;
export const isWhatItReads = (name: string) => WHAT_IT_READS.test(name);

/** Its own help says it is for one case ("Only used when the file is in Azure"). Asked for up front only once an address filled in is that case. */
function forAnotherCase(field: FieldSchema | undefined, attrs: Record<string, unknown>): boolean {
  const help = String(field?.description ?? '').toLowerCase();
  if (!/^(only (used|needed|required|applies)|required (for|when|if)|used (only|when)) /.test(help)) return false;
  const schemes = Object.values(attrs).flatMap((v) => (typeof v === 'string' ? /^([a-z][a-z0-9+.-]+):\/\//i.exec(v.trim())?.[1].toLowerCase() ?? [] : []));
  return !schemes.some((s) => help.includes(`${s}://`));
}

/** What to say when the thing it reads hasn't been chosen, though the schema can't require it (another step may give it instead). */
export function nothingToRead(props: Record<string, FieldSchema>, attrs: Record<string, unknown>): string | null {
  const others = ['from_upstream', 'from_run_config'].filter((n) => props[n]);
  const name = Object.keys(props).find((n) => WHAT_IT_READS.test(n));
  if (!name || !others.length || hasValue(attrs[name]) || others.some((n) => hasValue(attrs[n]))) return null;
  return name.startsWith('file') ? 'Choose the file.' : 'Choose where the data is.';
}

/**
 * Splits the Connect step's fields into those shown up front and those under "More options". Up front: anything
 * required (now or unless something else is set), every credential, the file it reads, and the usual connection settings -- otherwise a
 * source whose schema marks nothing required would open with an empty form.
 */
export function splitConnectFields(
  schema: ComponentSchemaShape, attrs: Record<string, unknown>, names: string[],
): { primary: string[]; optional: string[] } {
  const props = schema.properties ?? {};
  const visible = names.filter((n) => isVisible(props, attrs, n));
  const isPrimary = (n: string) =>
    isResourceField(n, props[n]) || isRequired(schema, attrs, n) || (isEnvVarNameField(n, props[n]) && (hasValue(attrs[n]) || !forAnotherCase(props[n], attrs))) || CONNECTION_NAME.test(n) || WHAT_IT_READS.test(n) ||
    !!rulesOf(props[n])['x-dagster-required-unless'];
  // A saved-connection field goes first: choosing one changes which of the others are needed.
  const primary = visible.filter(isPrimary).sort((a, b) => Number(isResourceField(b, props[b])) - Number(isResourceField(a, props[a])));
  return { primary, optional: visible.filter((n) => !isPrimary(n)) };
}

// ── Saved connections (resources) ────────────────────────────────────────────────────────────────────────────
export type ProjectResource = { key: string; type: string; service?: string };

/** Resource components already in the project: any component that registers itself under a `resource_key`. */
export function projectResources(components: Array<{ component_type?: string; type?: string; attributes?: Record<string, unknown> }>): ProjectResource[] {
  const seen = new Set<string>();
  const out: ProjectResource[] = [];
  for (const c of components) {
    const type = c.component_type ?? c.type ?? '';
    const key = c.attributes?.resource_key;
    const cls = type.slice(type.lastIndexOf('.') + 1);
    if (typeof key !== 'string' || !key || seen.has(key) || !/resource|io.?manager/i.test(cls)) continue;
    seen.add(key);
    out.push({ key, type, service: serviceOf(c.attributes) });
  }
  return out;
}

/** Resources a field can pick from: those of a declared type, or all. */
export function compatibleResources(field: FieldSchema | undefined, resources: ProjectResource[]): ProjectResource[] {
  const wanted = wantedTypes(field);
  return wanted ? resources.filter((r) => fits(r, wanted, wantedService(field))) : resources;
}

/** True for a field that references a saved connection rather than holding a value of its own. */
export const isResourceField = (name: string, field?: FieldSchema) =>
  field?.['ui:widget'] !== 'text' && (name === 'resource_key' || field?.['ui:widget'] === 'resource-picker' || field?.['x-dagster-resource-type'] !== undefined);

/** Connection fields a chosen saved connection replaces (the ones that are required only when none is chosen). */
export function fieldsReplacedBy(props: Record<string, FieldSchema>, resourceField: string): string[] {
  return Object.keys(props).filter((n) => (rulesOf(props[n])['x-dagster-required-unless'] ?? []).includes(resourceField));
}

// ── Describe-to-fill: turn an assistant answer into starting wizard state ───────────────────────────────────
export type IngestionPrefill = {
  assetName?: string;
  attributes: Record<string, unknown>;
  /** One line shown at the top of the wizard: what was picked and why. */
  summary?: string;
  assumptions?: string[];
  needsFromUser?: string[];
};

const DESTINATION_KEYS = new Set([
  'destination', 'destination_credentials_url', 'destination_credentials_env_var', 'dataset_name', 'bucket_url',
  'athena_query_result_bucket', 'persist_only', 'destination_file_format',
]);

/** Apply a prefill on top of the wizard's blank state. Only fields the schema has are used; credentials are never filled. */
export function applyPrefill(schema: ComponentSchemaShape, base: WizardState, prefill?: IngestionPrefill | null): WizardState {
  if (!prefill) return base;
  const props = schema.properties ?? {};
  const a = prefill.attributes ?? {};
  const values: Record<string, unknown> = { ...base.values };
  for (const [name, value] of Object.entries(a)) {
    if (!props[name] || DESTINATION_KEYS.has(name) || isBlank(value)) continue;
    if (isSecretValueField(name, props[name])) {
      // The form shows the *_env_var field instead when there is one; otherwise only an env template is kept.
      const envName = typeof value === 'string' && !envVarCounterpart(name, props) ? envTemplateName(value) : null;
      if (envName) values[name] = { __secret: true, mode: 'env', envName, value: '' } satisfies SecretValue;
      continue;
    }
    values[name] = value;
  }
  const kind = typeof a.destination === 'string' && DESTINATION_ENUM.includes(a.destination) && props.destination ? a.destination : '';
  const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '');
  return {
    ...base,
    assetName: prefill.assetName ? sanitizeAssetName(prefill.assetName) || base.assetName : base.assetName,
    values,
    destination: kind
      ? { ...base.destination, kind, datasetName: str('dataset_name'), bucketUrl: str('bucket_url'), fileType: str('destination_file_format') || undefined, athenaQueryResultBucket: str('athena_query_result_bucket') }
      : base.destination,
  };
}
