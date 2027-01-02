import { useState } from 'react';
import { EnvVarPicker } from './EnvVarPicker';
import { SavedKeyField } from '../SavedKeyField';
import { keyHelp, keyLabel } from '@/lib/savedKeys';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { useLiveAgent } from '@/lib/liveAgent';
import { fieldWords } from '@/lib/stepForm';
import { CONNECTION_HELP, connectionLabel, wantedService, wantedTypes } from '@/lib/connectionChoices';
import { FieldHelp } from '../FieldHelp';
import { optionLabel } from '@/lib/fieldHelp';
import { ConnectionField, useConnectionCatalog } from '../ConnectionField';
import { PathFieldWrapper } from '../PathField';
import {
  compatibleResources, isResourceField, isSecretValue, newSecret, type ProjectResource, type SecretValue,
  envVarCounterpart, isEnvVarNameField, isSecretValueField, labelFor, suggestEnvName, type FieldSchema,
} from '@/lib/ingestionWizardFlow';

const inputClass =
  'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';

export function FieldShell({
  label, required, description, children,
}: { label: string; required?: boolean; description?: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-sm font-medium text-gray-800">
        {label}
        {required && <span className="ml-0.5 text-red-500">*</span>}
      </label>
      {children}
      {description && <FieldHelp text={description} />}
    </div>
  );
}

/** One schema field as the right kind of input. Credentials become an env var picker. */
export function SchemaField({
  name, field, value, onChange, required, projectId, sourceName, canCreateEnv, allProps, resources = [],
}: {
  name: string;
  field: FieldSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  required?: boolean;
  projectId: string;
  sourceName: string;
  canCreateEnv: boolean;
  allProps: Record<string, FieldSchema>;
  /** Resource components already in the project, for saved-connection fields. */
  resources?: ProjectResource[];
}) {
  const catalog = useConnectionCatalog();
  // Its keys are the ones saved on Dagster+. One pasted here would stay on this computer.
  const online = useLiveAgent() !== null;
  const { simple } = useSimpleMode();
  const words = fieldWords(name, field, simple, labelFor(name, field));
  const label = (isResourceField(name, field) && connectionLabel(field, catalog, name)) || words.label;
  const description = typeof field.description === 'string' ? words.help : undefined;

  if (isResourceField(name, field)) {
    const choices = compatibleResources(field, resources);
    const wanted = wantedTypes(field);
    if (wanted?.length === 0) return null; // only a resource written in Python fits
    if (!choices.length && wanted) {
      return (
        <FieldShell label={label} required={required} description={CONNECTION_HELP}>
          <ConnectionField value={typeof value === 'string' ? value : ''} onChange={(key) => onChange(key || undefined)} wanted={wanted} service={wantedService(field)} />
        </FieldShell>
      );
    }
    if (!choices.length) {
      return (
        <FieldShell label={label} required={required} description={description}>
          <input className={inputClass} value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value || undefined)} />
        </FieldShell>
      );
    }
    const current = typeof value === 'string' ? value : '';
    return (
      <FieldShell label={label} required={required} description={description ?? 'Reuse a connection already set up in this project instead of entering the details again.'}>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={label}>
          {[{ key: '', type: '' }, ...choices].map((r) => (
            <button
              key={r.key || 'none'}
              type="button"
              role="radio"
              aria-checked={current === r.key}
              onClick={() => onChange(r.key || undefined)}
              className={`rounded-full border px-3.5 py-1.5 text-sm ${current === r.key ? 'border-blue-500 bg-blue-50 font-medium text-blue-700' : 'border-gray-300 text-gray-700 hover:border-gray-400'}`}
            >
              {r.key || 'Enter details instead'}
            </button>
          ))}
        </div>
        <div className="mt-1.5"><ConnectionField hideSelect value={current} onChange={(key) => onChange(key || undefined)} wanted={wanted} service={wantedService(field)} /></div>
      </FieldShell>
    );
  }

  if (isEnvVarNameField(name, field) && canCreateEnv) {
    return (
      <FieldShell label={keyLabel(labelFor(name, field))} required={required} description={keyHelp(field.description ?? '')}>
        <SavedKeyField oneService canPaste={!online} projectId={projectId} componentType={sourceName} field={name} value={typeof value === 'string' ? value : ''} onChange={(v) => onChange(v || undefined)} />
      </FieldShell>
    );
  }
  if (isEnvVarNameField(name, field)) {
    return (
      <FieldShell label={label} required={required} description={description}>
        <EnvVarPicker
          projectId={projectId}
          value={typeof value === 'string' ? value : ''}
          onChange={onChange}
          suggestion={suggestEnvName(name, sourceName)}
          canCreate={canCreateEnv}
        />
      </FieldShell>
    );
  }

  if (field.enum?.length) {
    const shown = String(value ?? field.default ?? '');
    // A handful of choices read best all at once; a long list stays a dropdown.
    if (field.enum.length <= 6) {
      const options = [...(required ? [] : ['']), ...field.enum];
      return (
        <FieldShell label={label} required={required} description={description}>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={label}>
            {options.map((o) => (
              <button
                key={o || 'none'}
                type="button"
                role="radio"
                aria-checked={shown === o}
                onClick={() => onChange(o || undefined)}
                className={`rounded-full border px-3.5 py-1.5 text-sm ${shown === o ? 'border-blue-500 bg-blue-50 font-medium text-blue-700' : 'border-gray-300 text-gray-700 hover:border-gray-400'}`}
              >
                {o ? optionLabel(name, o) : 'None'}
              </button>
            ))}
          </div>
        </FieldShell>
      );
    }
    return (
      <FieldShell label={label} required={required} description={description}>
        <select className={inputClass} value={shown} onChange={(e) => onChange(e.target.value || undefined)}>
          {(!required || shown === '') && <option value="">{required ? 'Choose…' : '—'}</option>}
          {field.enum.map((o) => <option key={o} value={o}>{optionLabel(name, o)}</option>)}
        </select>
      </FieldShell>
    );
  }

  if (field.type === 'boolean') {
    return (
      <label className="flex items-start gap-2 text-sm text-gray-800">
        <input type="checkbox" className="mt-0.5 h-4 w-4" checked={value === undefined ? field.default === true : !!value} onChange={(e) => onChange(e.target.checked)} />
        <span>
          <span className="font-medium">{label}</span>
          {description && <span className="mt-0.5 block text-xs text-gray-500">{description}</span>}
        </span>
      </label>
    );
  }

  if (field.type === 'integer' || field.type === 'number') {
    return (
      <FieldShell label={label} required={required} description={description}>
        <input
          type="number"
          className={inputClass}
          value={value === undefined || value === null ? '' : String(value)}
          placeholder={field.default != null ? String(field.default) : undefined}
          onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
        />
      </FieldShell>
    );
  }

  if (field.type === 'array') {
    return <ListField label={label} required={required} description={description} value={value} onChange={onChange} />;
  }

  if (field.type === 'object') {
    return <JsonField label={label} required={required} description={description} value={value} onChange={onChange} />;
  }

  if (isSecretValueField(name, field)) {
    if (envVarCounterpart(name, allProps)) return null; // the *_env_var field is shown instead
    return (
      <SecretField
        label={label} required={required} description={description}
        value={isSecretValue(value) ? value : newSecret(name, sourceName)}
        onChange={onChange} projectId={projectId} suggestion={suggestEnvName(name, sourceName)} canCreateEnv={canCreateEnv} name={name} sourceName={sourceName}
      />
    );
  }

  const multiline = field['ui:widget'] === 'code' || field['ui:widget'] === 'textarea';
  return (
    <FieldShell label={label} required={required} description={description}>
      {multiline ? (
        <textarea className={`${inputClass} font-mono`} rows={3} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <PathFieldWrapper name={name} schema={field} value={value} onPicked={(p) => onChange(p)}>
          <input
            className={inputClass}
            value={String(value ?? '')}
            placeholder={field.default != null ? String(field.default) : undefined}
            onChange={(e) => onChange(e.target.value)}
          />
        </PathFieldWrapper>
      )}
    </FieldShell>
  );
}

/** Comma-separated entry for a list of strings; shows what was typed until the field loses focus. */
function ListField({
  label, required, description, value, onChange,
}: { label: string; required?: boolean; description?: string; value: unknown; onChange: (v: unknown) => void }) {
  const items = Array.isArray(value) ? (value as unknown[]).map(String) : [];
  const [text, setText] = useState(items.join(', '));
  return (
    <FieldShell label={label} required={required} description={description ?? 'Separate entries with commas.'}>
      <input
        className={inputClass}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const next = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
          onChange(next.length ? next : undefined);
        }}
      />
    </FieldShell>
  );
}

/** JSON entry for a free-form object; only a value that parses is kept. */
function JsonField({
  label, required, description, value, onChange,
}: { label: string; required?: boolean; description?: string; value: unknown; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(value && typeof value === 'object' ? JSON.stringify(value, null, 2) : '');
  const [error, setError] = useState<string | null>(null);
  return (
    <FieldShell label={label} required={required} description={description}>
      <textarea
        className={`${inputClass} font-mono`}
        rows={3}
        value={text}
        placeholder='{"key": "value"}'
        onChange={(e) => {
          setText(e.target.value);
          if (!e.target.value.trim()) { setError(null); onChange(undefined); return; }
          try { onChange(JSON.parse(e.target.value)); setError(null); } catch { setError('Not valid JSON yet'); }
        }}
      />
      {error && <p className="mt-1 text-xs text-amber-700">{error}</p>}
    </FieldShell>
  );
}

/** A credential: by default a variable read at run time, so the secret never lands in the configuration. */
function SecretField({
  label, required, description, value, onChange, projectId, suggestion, canCreateEnv, name, sourceName,
}: {
  label: string; required?: boolean; description?: string; value: SecretValue; onChange: (v: SecretValue) => void;
  projectId: string; suggestion: string; canCreateEnv: boolean; name: string; sourceName: string;
}) {
  const online = useLiveAgent() !== null;
  if (canCreateEnv && value.mode === 'env') {
    return (
      <FieldShell label={label} required={required} description={description}>
        <SavedKeyField oneService canPaste={!online} projectId={projectId} componentType={sourceName} field={name} value={value.envName} onChange={(envName) => onChange({ ...value, envName })} />
      </FieldShell>
    );
  }
  const choices: Array<[SecretValue['mode'], string, string]> = [
    ['env', 'Environment variable', 'recommended'],
    ['value', 'Enter the value', 'stored in the configuration as text'],
  ];
  return (
    <FieldShell label={label} required={required} description={description}>
      <div className="space-y-2">
        <div className="flex flex-col gap-1.5 text-sm">
          {choices.map(([mode, text, hint]) => (
            <label key={mode} className="flex cursor-pointer items-baseline gap-2">
              <input type="radio" checked={value.mode === mode} onChange={() => onChange({ ...value, mode })} />
              <span>{text} <span className="text-xs text-gray-500">· {hint}</span></span>
            </label>
          ))}
        </div>
        {value.mode === 'env' ? (
          <EnvVarPicker projectId={projectId} value={value.envName} onChange={(envName) => onChange({ ...value, envName })} suggestion={suggestion} canCreate={canCreateEnv} />
        ) : (
          <>
            <input type="password" autoComplete="off" className={inputClass} value={value.value} onChange={(e) => onChange({ ...value, value: e.target.value })} />
            <p className="text-xs text-amber-700">This value is written into the component's YAML (and any pull request). Use an environment variable to keep it out.</p>
          </>
        )}
      </div>
    </FieldShell>
  );
}
