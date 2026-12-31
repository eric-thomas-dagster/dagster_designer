/**
 * Form fields for a nested object schema (`type: object` with `properties`),
 * and a key/value editor for free-form maps (`additionalProperties` of a
 * scalar type). Used by ComponentConfigModal for any field of those shapes.
 *
 * Nested fields follow the same `x-dagster-visible-when` rules as top-level
 * ones, scoped to the object: `protection.password_env_var` names
 * `{field: "mode", values: ["password"]}`, i.e. `protection.mode`. Nested
 * objects recurse (static_site_publish's `protection.signin`), and enums,
 * booleans, numbers and `ui:widget: env_var` render as real inputs rather
 * than text boxes.
 */
import { isFieldVisible, isKeyMap, isScalarMapSchema, mapToRows, rowsToMap } from '@/lib/fieldVisibility';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { KeyOrValue } from './KeyOrValue';
import { SavedKeyField } from './SavedKeyField';
import { PathFieldWrapper } from './PathField';

const inputClass =
  'w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500';

const prettify = (name: string) => name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Rows for a `{key: value}` map; blank-key rows stay on screen while typing but aren't saved. */
export function KeyValueEditor({
  value,
  valueType = 'string',
  onChange,
  keyPlaceholder = 'KEY',
  valuePlaceholder = 'value',
  keysOf,
}: {
  value: unknown;
  valueType?: string;
  onChange: (next: Record<string, unknown> | undefined) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  /** The values are names of saved keys: this is the setting they are for. */
  keysOf?: string;
}) {
  const keys = useContext(KeysOf);
  const [rows, setRows] = useState<Array<[string, string]>>(() => mapToRows(value));
  // A pasted key takes a moment to save, and what was typed meanwhile has to stay.
  const latest = useRef(rows);
  latest.current = rows;
  // Follow outside changes (e.g. the form reloaded), but not the echo of our own edits.
  useEffect(() => {
    const fromValue = JSON.stringify(rowsToMap(mapToRows(value), valueType));
    if (fromValue !== JSON.stringify(rowsToMap(rows, valueType))) setRows(mapToRows(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const commit = (next: Array<[string, string]>) => {
    setRows(next);
    const map = rowsToMap(next, valueType);
    onChange(Object.keys(map).length ? map : undefined);
  };

  return (
    <div className="space-y-1.5" data-testid="key-value-editor">
      {rows.map(([k, v], i) => (
        <div key={i} className="flex gap-2 items-center">
          <input
            type="text"
            aria-label="Key"
            value={k}
            placeholder={keyPlaceholder}
            spellCheck={false}
            onChange={(e) => commit(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))}
            className={`${inputClass} font-mono flex-1`}
          />
          {keys && keysOf ? (
            <div className="min-w-0 flex-1"><SavedKeyField {...keys} field={`${keysOf}_${k || 'key'}`} value={v} onChange={(name) => commit(latest.current.map((r, j) => (j === i ? [r[0], name] : r)))} /></div>
          ) : <input
            type="text"
            aria-label="Value"
            value={v}
            placeholder={valuePlaceholder}
            spellCheck={false}
            onChange={(e) => commit(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))}
            className={`${inputClass} font-mono flex-1`}
          />}
          <button
            type="button"
            aria-label="Remove row"
            onClick={() => commit(rows.filter((_, j) => j !== i))}
            className="px-2 py-1 text-sm text-gray-500 hover:text-red-600"
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => setRows([...rows, ['', '']])}
        className="text-xs text-blue-600 hover:text-blue-800"
      >
        + Add entry
      </button>
    </div>
  );
}

/** Whose keys these are, in a project on this computer. Without it a key's name or the key itself is typed in. */
export const KeysOf = createContext<{ projectId: string; componentType: string } | null>(null);

function ScalarField({ name, schema, value, onChange }: { name?: string; schema: any; value: any; onChange: (v: any) => void }) {
  const type = schema?.type;
  const widget = String(schema?.['ui:widget'] || schema?.['x-dagster-widget'] || '').toLowerCase();

  const keys = useContext(KeysOf);

  if (Array.isArray(schema?.enum)) {
    return (
      <select
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
        className={inputClass}
      >
        <option value="">{schema.default !== undefined ? `Default (${schema.default})` : 'Select...'}</option>
        {schema.enum.map((opt: any) => (
          <option key={String(opt)} value={opt}>
            {String(opt)}
          </option>
        ))}
      </select>
    );
  }
  if (type === 'boolean') {
    const checked = value === undefined ? !!schema.default : !!value;
    return (
      <label className="inline-flex items-center gap-2 text-sm text-gray-700">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        {checked ? 'Yes' : 'No'}
      </label>
    );
  }
  if (type === 'integer' || type === 'number') {
    return (
      <input
        type="number"
        value={value ?? ''}
        min={schema.minimum}
        max={schema.maximum}
        placeholder={schema.default !== undefined ? String(schema.default) : undefined}
        onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
        className={inputClass}
      />
    );
  }
  if (keys && name && (widget === 'env_var' || /_env_var$/.test(name))) return <SavedKeyField {...keys} field={name} value={value ?? ''} onChange={(v) => onChange(v || undefined)} />;
  if (keys && name && (widget === 'password' || widget === 'secret')) return <KeyOrValue {...keys} field={name} secret value={value ?? ''} onChange={(v) => onChange(v || undefined)} />;
  if (widget === 'env_var') {
    return (
      <input
        type="text"
        value={value ?? ''}
        placeholder={schema.default ?? 'ENV_VAR_NAME'}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
        className={`${inputClass} font-mono`}
      />
    );
  }
  if (widget === 'password' || widget === 'secret') {
    return (
      <input
        type="password"
        value={value ?? ''}
        autoComplete="new-password"
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
        className={inputClass}
      />
    );
  }
  if (schema?.multiline) {
    return (
      <textarea
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value)}
        className={`${inputClass} font-mono`}
        rows={6}
      />
    );
  }
  const input = (
    <input
      type="text"
      value={value ?? ''}
      placeholder={schema?.default !== undefined ? String(schema.default) : undefined}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
      className={inputClass}
    />
  );
  if (!name) return input;
  return (
    <PathFieldWrapper name={name} schema={schema} value={value} onPicked={onChange}>
      {input}
    </PathFieldWrapper>
  );
}

function ArrayField({ value, onChange }: { value: any; onChange: (v: any) => void }) {
  // Arrays of scalars: one item per line. Arrays of objects: JSON (agentic_pipeline.steps and the like).
  const hasObjects = Array.isArray(value) && value.some((v) => v !== null && typeof v === 'object');
  if (hasObjects) {
    return (
      <textarea
        value={JSON.stringify(value, null, 2)}
        onChange={(e) => {
          try {
            const parsed = JSON.parse(e.target.value);
            if (Array.isArray(parsed)) onChange(parsed);
          } catch {
            // mid-edit
          }
        }}
        className={`${inputClass} font-mono`}
        rows={Math.min(20, Math.max(6, JSON.stringify(value, null, 2).split('\n').length))}
      />
    );
  }
  return (
    <textarea
      value={Array.isArray(value) ? value.join('\n') : ''}
      onChange={(e) => {
        const items = e.target.value.split('\n').filter(Boolean);
        onChange(items.length ? items : undefined);
      }}
      className={`${inputClass} font-mono`}
      placeholder="One item per line"
      rows={3}
    />
  );
}

function JsonObjectField({ value, onChange }: { value: any; onChange: (v: any) => void }) {
  return (
    <textarea
      value={value && typeof value === 'object' ? JSON.stringify(value, null, 2) : ''}
      onChange={(e) => {
        try {
          onChange(JSON.parse(e.target.value));
        } catch {
          // mid-edit
        }
      }}
      className={`${inputClass} font-mono`}
      placeholder="{}"
      rows={4}
    />
  );
}

/** One schema value of any shape. */
export function SchemaValueField({ name, schema, value, onChange }: { name?: string; schema: any; value: any; onChange: (v: any) => void }) {
  if (schema?.type === 'object' && schema.properties && typeof schema.properties === 'object') {
    return <SchemaObjectFields schema={schema} value={value} onChange={onChange} />;
  }
  if (isKeyMap(name, schema)) return <KeyValueEditor value={value} keysOf={name!.replace(/_?(storage_options_)?env_vars$/, '')} keyPlaceholder="setting" valuePlaceholder="name of its key" onChange={onChange} />;
  if (isScalarMapSchema(schema)) {
    return <KeyValueEditor value={value} valueType={schema.additionalProperties.type} onChange={onChange} />;
  }
  if (schema?.type === 'object') return <JsonObjectField value={value} onChange={onChange} />;
  if (schema?.type === 'array') return <ArrayField value={value} onChange={onChange} />;
  return <ScalarField name={name} schema={schema} value={value} onChange={onChange} />;
}

/**
 * The visible sub-fields of an object schema. Changing a sub-field to empty
 * removes its key, and an object left with no keys is reported as undefined
 * so an untouched optional block isn't written as `{}`.
 */
export function SchemaObjectFields({ schema, value, onChange }: { schema: any; value: any; onChange: (v: any) => void }) {
  const props: Record<string, any> = schema.properties || {};
  const obj: Record<string, any> = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const visible = Object.entries(props).filter(([, fs]) => isFieldVisible(fs, obj, props));

  const setSub = (name: string, v: any) => {
    const next = { ...obj };
    if (v === undefined) delete next[name];
    else next[name] = v;
    onChange(Object.keys(next).length ? next : undefined);
  };

  return (
    <div className="space-y-3 pl-4 border-l-2 border-blue-200 bg-blue-50 p-3 rounded" data-testid="schema-object-fields">
      {visible.map(([name, fs]) => (
        <div key={name}>
          <label className="block text-xs font-medium text-gray-700 mb-1">{fs.label || prettify(name)}</label>
          {fs.description && <p className="text-xs text-gray-500 mb-1">{fs.description}</p>}
          <SchemaValueField name={name} schema={fs} value={obj[name]} onChange={(v) => setSub(name, v)} />
        </div>
      ))}
    </div>
  );
}
