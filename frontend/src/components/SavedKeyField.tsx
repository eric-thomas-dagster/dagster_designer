import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { connectionsApi } from '@/services/api';
import { isForService, rankKeys, usualNames } from '@/lib/savedKeys';
import { KeyFromPlus } from './KeyFromPlus';

const PASTE = '__paste__';
const NAME = '__name__';

/** A setting that needs a key: choose one saved in this project, or paste a new one. The setting itself only ever gets the
 *  name of the variable the key is kept in. */
export function SavedKeyField({ projectId, componentType, field, value, onChange, canPaste = true, oneService = false }: {
  projectId: string;
  componentType: string;
  field: string;
  value: string;
  onChange: (name: string) => void;
  /** Off where a key is saved somewhere else, as on Dagster+. */
  canPaste?: boolean;
  /** The setting is for one service, so keys of others are only offered on request. */
  oneService?: boolean;
}) {
  const queryClient = useQueryClient();
  const [chosen, setMode] = useState<'pick' | 'paste' | 'name' | null>(null);
  const [pasted, setPasted] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { data } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId });
  const names = rankKeys((data?.keys ?? []).map((k) => k.name), componentType, field);
  // Nothing saved yet leaves one thing to do. The box is there right away, without a list that is empty.
  const first = !!data && !value && canPaste && chosen === null && !(oneService ? names.filter((n) => isForService(n, componentType)) : names).length;
  const mode = first ? 'paste' : chosen ?? 'pick';
  const empty = !!data && !!value && /^\w+$/.test(value) && !data.keys.find((k) => k.name === value)?.filled_in;
  const offer = canPaste && !pasted && (!value || empty) && (
    <KeyFromPlus projectId={projectId} names={value ? [value] : usualNames(componentType, field)} sayName={!value} onCopied={(name) => { if (name !== value) onChange(name); setMode('pick'); }} />
  );
  const long = /credentials|json|pem|private_key/.test(field);
  const box = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm';

  const save = async () => {
    setSaving(true);
    setProblem(null);
    try {
      const { name } = await connectionsApi.keepKey(projectId, { component_type: componentType, field, value: pasted });
      await queryClient.invalidateQueries({ queryKey: ['saved-keys', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['ingestion-wizard-env-vars', projectId] });
      onChange(name);
      setPasted('');
      setMode('pick');
    } catch (e: any) {
      setProblem(e?.response?.data?.detail || 'The key could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  if (mode === 'paste') {
    // Going on to the next field or step must not lose what was pasted.
    const leave = (e: { currentTarget: HTMLElement; relatedTarget: EventTarget | null }) => {
      if (pasted.trim() && !saving && !e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) void save();
    };
    const props = { onBlur: leave, value: pasted, onChange: (e: { target: { value: string } }) => setPasted(e.target.value), autoFocus: !first, placeholder: first ? 'Paste it here' : undefined, autoComplete: 'off', 'aria-label': 'New key', className: box };
    return (
      <div className="space-y-1.5">
        {long ? <textarea {...props} rows={3} spellCheck={false} /> : (
          <input {...props} type="password" onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (pasted.trim() && !saving) save(); } }} />
        )}
        {(!first || pasted) && <div className="flex gap-2">
          <button type="button" onClick={save} disabled={!pasted.trim() || saving} className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50">{saving ? 'Saving…' : 'Save key'}</button>
          <button type="button" onClick={() => { setMode('pick'); setPasted(''); setProblem(null); }} className="rounded-md px-3 py-1 text-sm text-gray-700 hover:bg-gray-100">Cancel</button>
        </div>}
        {first && <p className="text-xs text-gray-500">Saved on this computer, not in the step itself. <button type="button" onClick={() => setMode('name')} className="text-primary hover:underline">It’s in an environment variable</button>{names.length > 0 && <> · <button type="button" onClick={() => setMode('pick')} className="text-primary hover:underline">Use a saved key</button></>}</p>}
        {offer}
        {problem && <p role="alert" className="text-xs text-red-700">{problem}</p>}
      </div>
    );
  }
  if (mode === 'name') {
    return (
      <div className="space-y-1">
        <input value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} autoComplete="off" autoFocus aria-label="Variable name" className={`${box} font-mono`} />
        <p className="text-xs text-gray-500">
          The name of an environment variable, not the key itself.{' '}
          <button type="button" onClick={() => setMode('pick')} className="text-primary hover:underline">Choose a saved key instead</button>
        </p>
        {offer}
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <select
        value={value}
        onChange={(e) => {
          if (e.target.value === PASTE) setMode('paste');
          else if (e.target.value === NAME) setMode('name');
          else onChange(e.target.value);
        }}
        className={box}
      >
        <option value="">Choose a saved key…</option>
        {canPaste && <option value={PASTE}>Paste a new key…</option>}
        {value && !names.includes(value) && <option value={value}>{value}</option>}
        {names.map((n) => <option key={n} value={n}>{n}</option>)}
        <option value={NAME}>Type a variable name…</option>
      </select>
      {!canPaste && <p className="text-xs text-gray-500">The keys saved on Dagster+. Add another on the Connections page, under Saved keys.</p>}
      {empty && canPaste && (
        <p className="text-xs text-amber-700">
          {value} is still empty. <button type="button" onClick={() => setMode('paste')} className="underline">Paste the key</button>
        </p>
      )}
      {offer}
    </div>
  );
}
