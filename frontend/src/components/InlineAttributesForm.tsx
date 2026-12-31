import { X } from 'lucide-react';
import { PathFieldWrapper } from './PathField';
import { ConnectionField } from './ConnectionField';
import { picksConnection, wantedService, wantedTypes } from '@/lib/connectionChoices';
import { fieldWords } from '@/lib/stepForm';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { humanize } from '@/lib/planSummary';
import { firstSentence } from '@/lib/stepSettings';

interface InlineAttributesFormProps {
  /** JSON-Schema `properties` object from the component's schema. */
  properties: Record<string, any>;
  /** Ordered list of required field names for label styling. */
  required?: string[];
  /** Current attribute values. */
  values: Record<string, any>;
  onChange: (fieldName: string, newValue: any) => void;
  /** `{asset_key: {columns, dtypes}}` — from GET /assets/{id}/known-schemas.
   *  Powers column-picker dropdowns for `*_column` fields when the
   *  upstream has been previewed at least once. */
  knownSchemas?: Record<string, { columns: string[]; dtypes: Record<string, string> }>;
  /** All asset keys in the current project — used to render a proper
   *  multi-select for `deps` / `asset_selection` fields instead of a
   *  bare text box. */
  availableAssets?: string[];
  /** Field names to hide (usually because there's a dedicated UI for
   *  them elsewhere — upstream_asset_keys, sql_template, deps). */
  hideFields?: string[];
  /** Show just these fields. */
  onlyFields?: string[];
  /** Plain labels ("File path") and one-sentence help instead of the raw field name and full description. */
  friendly?: boolean;
}

/**
 * A stripped-down attribute editor that renders the "easy" fields of a
 * component schema inline (side panel, not a modal). It reuses the same
 * name-based widget heuristics as ComponentConfigModal — column pickers
 * for `*_column`, date inputs for `partition_start`, etc. — but skips
 * the heavy special cases (sql_template, dbt adapter state, translation
 * config, etc.) that only make sense in the full modal.
 *
 * Users always keep the "Configure →" button as an escape hatch for the
 * advanced flows.
 */
export function InlineAttributesForm({
  properties,
  required,
  values,
  onChange,
  knownSchemas = {},
  availableAssets = [],
  hideFields,
  onlyFields,
  friendly,
}: InlineAttributesFormProps) {
  const { simple } = useSimpleMode();
  const hiddenSet = new Set([
    // Always-hidden in the inline form because they need the modal's
    // richer UI (multiline SQL editor, DataFrame-filtered asset picker,
    // per-key translation editor, etc.). The main "Configure →" button
    // is the way to reach these.
    'sql_template',
    'upstream_asset_keys',
    'upstream_asset_key',
    'translation',
    'post_processing',
    ...(hideFields ?? []),
  ]);

  const requiredSet = new Set(required ?? []);

  const entries = Object.entries(properties).filter(([name]) => !hiddenSet.has(name) && (!onlyFields || onlyFields.includes(name)));
  if (entries.length === 0) return null;

  const upstreamColumns = (): string[] => {
    const raw = values['upstream_asset_keys'] ?? values['upstream_asset_key'] ?? '';
    const keys = String(raw)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const cols = new Set<string>();
    for (const k of keys) {
      const s = knownSchemas[k];
      if (s?.columns) s.columns.forEach((c) => cols.add(c));
    }
    return Array.from(cols);
  };

  return (
    <div className="space-y-3">
      {entries.map(([fieldName, fieldSchema]) => {
        // The same words as in the full form.
        const words = friendly ? fieldWords(fieldName, fieldSchema, simple, fieldSchema.title || humanize(fieldName)) : { label: fieldName, help: fieldSchema.description as string | undefined };
        const connection = friendly && fieldSchema.type !== 'object' && picksConnection(fieldName, fieldSchema);
        const long = friendly && /(^|_)(query|sql|prompt|message|template|instructions)$/.test(fieldName) && (!fieldSchema.type || fieldSchema.type === 'string') && !fieldSchema.enum && typeof (values[fieldName] ?? '') === 'string';
        return (
        <div key={fieldName}>
          <label className="block text-xs font-medium text-gray-700 mb-1">
            {words.label}
            {requiredSet.has(fieldName) && <span className="text-red-500 ml-0.5">*</span>}
          </label>
          {connection ? (
            <ConnectionField value={values[fieldName] || ''} onChange={(key) => onChange(fieldName, key)} wanted={wantedTypes(fieldSchema)} service={wantedService(fieldSchema)} />
          ) : long ? (
            <textarea
              aria-label={words.label}
              value={values[fieldName] ?? ''}
              onChange={(e) => onChange(fieldName, e.target.value)}
              rows={Math.min(8, Math.max(3, String(values[fieldName] ?? '').split('\n').length))}
              spellCheck={false}
              className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          ) : renderField(fieldName, fieldSchema, values[fieldName], onChange, upstreamColumns(), availableAssets)}
          {words.help && !connection && (
            <p className="text-[11px] text-gray-500 mt-0.5">{friendly ? firstSentence(words.help) : words.help}</p>
          )}
        </div>
        );
      })}
    </div>
  );
}

// If a schema doesn't declare enum but the description reads like a
// short list of choices ("fail, replace, or append") pull the values
// out. Covers a bunch of community templates that only put the enum
// choices in the human description.
function inferEnumFromDescription(desc: string | undefined): string[] | null {
  if (!desc) return null;
  const m = desc.match(/([\w-]+(?:\s*,\s*[\w-]+)+(?:\s*,?\s*or\s+[\w-]+))/i);
  if (!m) return null;
  const parts = m[1].split(/\s*,\s*|\s+or\s+/i).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 12) return null;
  // Reject lowercase-english-sentence false positives — accept only if
  // every token is short identifier-shaped (no spaces).
  if (parts.some((p) => /\s/.test(p) || p.length > 24)) return null;
  return parts;
}

type Widget = 'column' | 'columns' | 'date' | 'cron' | 'default';

function pickWidget(fieldName: string, fieldSchema: any): Widget {
  const hint = (fieldSchema?.['x-dagster-widget'] || '').toString().toLowerCase();
  if (hint === 'column' || hint === 'column-single') return 'column';
  if (hint === 'columns' || hint === 'column-multi' || hint === 'column-list') return 'columns';
  if (hint === 'date' || hint === 'datetime') return 'date';
  if (hint === 'cron' || hint === 'crontab') return 'cron';
  if (/cron|schedule/i.test(fieldName) && !/kind|type|display/i.test(fieldName)) return 'cron';

  const lower = fieldName.toLowerCase();
  if (
    lower === 'columns' ||
    lower.endsWith('_columns') ||
    lower === 'group_by' ||
    lower === 'sort_by' ||
    lower === 'partition_by' ||
    lower === 'order_by' ||
    lower.endsWith('_columns_to_keep') ||
    lower.endsWith('_columns_to_drop')
  ) return 'columns';
  if (lower.endsWith('_column') || lower.endsWith('_col') || lower === 'column' || lower === 'col') return 'column';
  if (
    lower === 'partition_start' ||
    lower === 'partition_end' ||
    lower.endsWith('_date') ||
    lower.endsWith('_datetime') ||
    lower.endsWith('_timestamp') ||
    lower === 'start_date' ||
    lower === 'end_date'
  ) return 'date';
  return 'default';
}

function renderField(
  fieldName: string,
  fieldSchema: any,
  value: any,
  onChange: (name: string, next: any) => void,
  upstreamCols: string[],
  availableAssets: string[],
) {
  const widget = pickWidget(fieldName, fieldSchema);
  const fieldType = fieldSchema.type;

  // `deps` / `asset_selection` — asset multi-select. Ingestion authors
  // often list this on their schema even when it's usually empty; give
  // users a proper picker so they don't have to type asset keys by hand.
  if (fieldName === 'deps' || fieldName === 'asset_selection') {
    const selected: string[] = Array.isArray(value)
      ? value
      : (value ? String(value).split(',').map((s) => s.trim()).filter(Boolean) : []);
    if (availableAssets.length === 0) {
      return (
        <input
          type="text"
          value={selected.join(', ')}
          onChange={(e) => onChange(fieldName, e.target.value.split(',').map((s) => s.trim()).filter(Boolean))}
          placeholder="No assets in project yet — comma-separated keys"
          className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
      );
    }
    return (
      <div>
        <div className="flex flex-wrap gap-1 mb-1">
          {selected.map((k) => (
            <span key={k} className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] bg-blue-50 border border-blue-200 rounded text-blue-700">
              {k}
              <button
                type="button"
                onClick={() => onChange(fieldName, selected.filter((x) => x !== k))}
                className="hover:text-blue-900"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
        <select
          value=""
          onChange={(e) => {
            const k = e.target.value;
            if (!k || selected.includes(k)) return;
            onChange(fieldName, [...selected, k]);
          }}
          className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          <option value="">+ add an asset dependency…</option>
          {availableAssets.filter((k) => !selected.includes(k)).map((k) => (
            <option key={k} value={k}>{k}</option>
          ))}
        </select>
      </div>
    );
  }

  if (widget === 'column' && upstreamCols.length > 0) {
    return (
      <select
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(fieldName, e.target.value)}
        className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
      >
        <option value="">— pick a column —</option>
        {upstreamCols.map((c) => (
          <option key={c} value={c}>{c}</option>
        ))}
      </select>
    );
  }

  if (widget === 'columns' && upstreamCols.length > 0) {
    const selected = String(value ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // Write back in whatever shape the schema actually declares -- this
    // widget is reused for many fields (group_by, sort_by, partition_by,
    // order_by, *_columns, ...) across many components, some array-typed
    // and some a comma-separated string. Always joining to a string used
    // to silently corrupt an array-typed field back into a string on
    // every edit (same failure class as the upstream_asset_keys
    // incidents, just for this field family).
    const isArrayField = fieldType === 'array';
    const commit = (next: string[]) => onChange(fieldName, isArrayField ? next : next.join(', '));
    return (
      <div>
        <div className="flex flex-wrap gap-1 mb-1">
          {selected.map((c) => (
            <span key={c} className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] bg-blue-50 border border-blue-200 rounded text-blue-700">
              {c}
              <button
                type="button"
                onClick={() => commit(selected.filter((x) => x !== c))}
                className="hover:text-blue-900"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
        <select
          value=""
          onChange={(e) => {
            const c = e.target.value;
            if (!c || selected.includes(c)) return;
            commit([...selected, c]);
          }}
          className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          <option value="">+ add a column…</option>
          {upstreamCols.filter((c) => !selected.includes(c)).map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
      </div>
    );
  }

  if (widget === 'date') {
    return (
      <input
        type="date"
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(fieldName, e.target.value)}
        className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
      />
    );
  }
  if (widget === 'cron') {
    const presets: { label: string; value: string }[] = [
      { label: '15m', value: '*/15 * * * *' },
      { label: 'Hourly', value: '0 * * * *' },
      { label: 'Daily 2am', value: '0 2 * * *' },
      { label: 'Weekdays 9am', value: '0 9 * * 1-5' },
      { label: 'Weekly Mon', value: '0 6 * * 1' },
    ];
    const cur = typeof value === 'string' ? value : '';
    return (
      <div className="space-y-1">
        <input
          type="text"
          value={cur}
          onChange={(e) => onChange(fieldName, e.target.value)}
          placeholder="0 9 * * 1-5"
          className="w-full px-2 py-1.5 text-xs font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <div className="flex flex-wrap gap-1">
          {presets.map((p) => (
            <button
              key={p.value}
              type="button"
              onClick={() => onChange(fieldName, p.value)}
              className={`px-1.5 py-0.5 text-[10px] rounded border ${
                cur === p.value
                  ? 'bg-primary/10 border-primary/40 text-primary'
                  : 'border-gray-200 text-gray-600 hover:bg-gray-50'
              }`}
            >
              {p.label}
            </button>
          ))}
          {cur && (
            <a
              href={`https://crontab.guru/#${encodeURIComponent(cur.replace(/\s+/g, '_'))}`}
              target="_blank"
              rel="noreferrer"
              className="ml-auto text-[10px] text-blue-600 hover:underline"
            >
              explain ↗
            </a>
          )}
        </div>
      </div>
    );
  }

  if (fieldType === 'boolean') {
    return (
      <label className="inline-flex items-center gap-2 cursor-pointer">
        <input
          type="checkbox"
          checked={!!value}
          onChange={(e) => onChange(fieldName, e.target.checked)}
          className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500"
        />
        <span className="text-xs text-gray-600">Enable</span>
      </label>
    );
  }

  if (fieldType === 'number' || fieldType === 'integer') {
    return (
      <input
        type="number"
        value={value ?? ''}
        onChange={(e) => onChange(fieldName, e.target.value === '' ? null : Number(e.target.value))}
        className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
      />
    );
  }

  // Explicit enum (declared in schema) OR inferred from description text
  // (e.g. "fail, replace, or append") — community templates often only
  // put the choices in the human description, so infer as a fallback.
  const enumValues: string[] | null = fieldSchema.enum && Array.isArray(fieldSchema.enum)
    ? fieldSchema.enum
    : inferEnumFromDescription(fieldSchema.description);
  if (enumValues && enumValues.length > 0) {
    return (
      <select
        value={value ?? ''}
        onChange={(e) => onChange(fieldName, e.target.value)}
        className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
      >
        <option value=""></option>
        {enumValues.map((v) => (
          <option key={v} value={v}>{v}</option>
        ))}
      </select>
    );
  }

  // Fall through to text input. When the field LOOKED like a column
  // picker but we have no upstream schema (common on ingestion sources
  // — the upstream is external, not a Dagster asset), give a hint that
  // fits the domain instead of the misleading "preview upstream…".
  const columnPending = (widget === 'column' || widget === 'columns') && upstreamCols.length === 0;
  let placeholder = fieldSchema.description || fieldName;
  if (columnPending) {
    const lower = fieldName.toLowerCase();
    if (lower.includes('date') || lower.includes('time')) {
      placeholder = 'e.g. event_date, created_at, updated_at';
    } else if (lower.includes('id') || lower.includes('key')) {
      placeholder = 'e.g. id, user_id, primary_key';
    } else {
      placeholder = 'Type the column name in your source data';
    }
  }
  // No cached upstream schema yet, but the field is still array-typed --
  // parse the typed comma-separated text before writing back instead of
  // the plain fallback's raw-string write, which would corrupt an
  // array-typed field the same way the chip-picker above used to.
  if (widget === 'columns' && fieldType === 'array') {
    const displayText = Array.isArray(value) ? value.join(', ') : (typeof value === 'string' ? value : '');
    return (
      <input
        type="text"
        value={displayText}
        onChange={(e) => onChange(
          fieldName,
          e.target.value.split(',').map((s) => s.trim()).filter(Boolean)
        )}
        className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        placeholder={placeholder}
      />
    );
  }

  return (
    <PathFieldWrapper name={fieldName} schema={fieldSchema} value={value} compact disabled={columnPending} onPicked={(p) => onChange(fieldName, p)}>
      <input
        type="text"
        value={value ?? ''}
        onChange={(e) => onChange(fieldName, e.target.value)}
        className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        placeholder={placeholder}
      />
    </PathFieldWrapper>
  );
}


/** Components with more settings than this (the DataFrame transformer has ~80, one per kind of operation) aren't shown
 *  inline in the side panel: a wall of fields is worse than the "Generated By Component -> Advanced" card. Their
 *  settings live in the Advanced modal. */
export const MAX_INLINE_SETTINGS = 12;

const ALWAYS_HIDDEN_INLINE = ['sql_template', 'upstream_asset_keys', 'upstream_asset_key', 'translation', 'post_processing'];

/** How many settings the inline form would show for this schema. */
export function inlineSettingCount(properties: Record<string, any> | undefined, hideFields: string[] = []): number {
  const hidden = new Set([...ALWAYS_HIDDEN_INLINE, ...hideFields]);
  return Object.keys(properties ?? {}).filter((n) => !hidden.has(n)).length;
}
