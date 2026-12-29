import { useState } from 'react';
import { toolWords } from '@/lib/toolChoice';

/** Which tools of a service agents get at all. An agent can be given fewer again in its own form. */
export function ToolChoice({ all, chosen, onChange }: { all: string[]; chosen: string[]; onChange: (tools: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const on = all.filter((t) => chosen.includes(t));
  return (
    <div className="text-sm text-gray-700">
      Agents can use {on.length === all.length ? `all ${all.length} of its tools` : `${on.length} of its ${all.length} tools`}.{' '}
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="text-primary hover:underline">{open ? 'Done' : 'Choose'}</button>
      {open && (
        <fieldset className="mt-2 rounded-md border border-gray-200 p-3">
          <legend className="sr-only">Tools agents can use</legend>
          <div className="mb-2 flex gap-3 text-xs">
            <button type="button" onClick={() => onChange(all)} className="text-primary hover:underline">All</button>
            <button type="button" onClick={() => onChange([])} className="text-primary hover:underline">None</button>
          </div>
          <ul className="max-h-56 space-y-1.5 overflow-y-auto">
            {all.map((t) => (
              <li key={t}>
                <label className="flex items-center gap-2" title={t}>
                  <input type="checkbox" checked={on.includes(t)} onChange={(e) => onChange(all.filter((o) => (o === t ? e.target.checked : on.includes(o))))} />
                  {toolWords(t)}
                </label>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-gray-500">What you leave out can’t be used by any agent. You can give an agent fewer in its own form.</p>
        </fieldset>
      )}
      {!on.length && <p role="alert" className="mt-1 text-xs text-red-700">Choose at least one.</p>}
    </div>
  );
}
