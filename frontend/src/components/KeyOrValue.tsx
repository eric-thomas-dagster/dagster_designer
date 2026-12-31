import { useState } from 'react';
import { SavedKeyField } from './SavedKeyField';

const REFERENCE = /^\s*(?:\{\{\s*env\.(\w+)\s*\}\}|\$\{(\w+)\})\s*$/;
/** The saved key a setting points to, if that is all it holds. */
export const savedKeyIn = (value: string): string | null => { const m = REFERENCE.exec(value); return m ? m[1] ?? m[2] : null; };

/** A setting that holds the key itself. It can point to a saved key, which keeps the key out of the step's file, or have it typed in. */
export function KeyOrValue({ projectId, componentType, field, value, onChange, secret }: {
  projectId: string; componentType: string; field: string; value: string; onChange: (value: string) => void;
  /** Off for an address, which may have nothing to hide. */
  secret: boolean;
}) {
  const saved = savedKeyIn(value);
  const [typing, setTyping] = useState(saved === null && (!!value || !secret));
  if (typing) return (
    <div className="space-y-1">
      <input type={secret ? 'password' : 'text'} aria-label={field.replace(/_/g, ' ')} value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} autoComplete={secret ? 'new-password' : 'off'} className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm" />
      <p className="text-xs text-gray-500">{secret ? 'Kept as text in the step’s own file.' : 'Has a password in it?'} <button type="button" onClick={() => setTyping(false)} className="text-primary hover:underline">Use a saved key instead</button></p>
    </div>
  );
  return (
    <div className="space-y-1">
      <SavedKeyField projectId={projectId} componentType={componentType} field={field} value={saved ?? ''} onChange={(name) => onChange(name ? `{{ env.${name} }}` : '')} />
      <p className="text-xs text-gray-500">{value && saved === null && 'What was typed stays until you pick one. '}<button type="button" onClick={() => { if (saved !== null) onChange(''); setTyping(true); }} className="text-primary hover:underline">{secret ? 'Type it into the step instead' : 'Type the address instead'}</button></p>
    </div>
  );
}
