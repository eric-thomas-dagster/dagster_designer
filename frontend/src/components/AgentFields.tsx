import * as Dialog from '@radix-ui/react-dialog';
import { Maximize2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { readable, toId } from '@/lib/agentFlow';

export type Settings = Record<string, any>;
export const INPUT_CLASS = 'w-full px-2 py-1.5 text-sm font-normal border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500';
export const HEADING = 'text-xs font-semibold text-gray-700';
export const LINK = 'inline-flex items-center gap-1 text-xs text-primary hover:underline';

export function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <label className="block text-xs font-medium text-gray-700">{label}
      <span className="mt-1 block">{children}</span>
      {help && <span className="mt-0.5 block text-[11px] font-normal text-gray-500">{help}</span>}
    </label>
  );
}

export const Instructions = ({ label = 'Instructions', value, onChange, rows = 4 }: { label?: string; value?: string; onChange: (v: string) => void; rows?: number }) => (
  <div>
    <Field label={label}><textarea rows={rows} value={value ?? ''} onChange={(e) => onChange(e.target.value)} className={INPUT_CLASS} /></Field>
    {(value?.length ?? 0) > 300 && <BigEditor label={label} value={value!} onChange={onChange} />}
  </div>
);

/** Room to work on long instructions. */
function BigEditor({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger className="mt-1 inline-flex items-center gap-1 text-xs text-primary hover:underline"><Maximize2 className="h-3 w-3" /> Open it large</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-[80] flex h-[88vh] w-[960px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-lg bg-white p-5 shadow-xl">
          <div className="flex items-center justify-between"><Dialog.Title className="font-semibold text-gray-900">{label}</Dialog.Title><span className="text-xs text-gray-500">{value.split(/\s+/).filter(Boolean).length} words</span></div>
          <textarea aria-label={`${label}, large`} value={value} onChange={(e) => onChange(e.target.value)} className="min-h-0 flex-1 resize-none rounded-md border border-gray-300 px-3 py-2 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-blue-500" />
          <Dialog.Close className="self-end rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-accent">Done</Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** A name that is only taken over when it's finished, because other settings point at it. */
export function NameInput({ value, onChange, label }: { value: string; onChange: (id: string) => void; label: string }) {
  const [typed, setTyped] = useState<string | null>(null);
  const done = () => { const id = toId(typed ?? ''); if (id && id !== value) onChange(id); setTyped(null); };
  return (
    <input aria-label={label} value={typed ?? (value ? readable(value) : '')} onChange={(e) => setTyped(e.target.value)} onBlur={done}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); done(); } }} className={INPUT_CLASS} />
  );
}

/** The settings as they are written, for what has no field of its own. */
export function Raw({ value, onChange }: { value: Settings; onChange: (next: Settings) => void }) {
  const [text, setText] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const done = () => {
    if (text === null) return;
    try {
      const next = JSON.parse(text);
      if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error();
      onChange(next); setText(null); setBad(false);
    } catch { setBad(true); }
  };
  return (
    <div className="mt-1.5">
      <textarea aria-label="Settings as JSON" rows={8} spellCheck={false} value={text ?? JSON.stringify(value, null, 2)} onChange={(e) => setText(e.target.value)} onBlur={done} className={`${INPUT_CLASS} font-mono !text-xs`} />
      {bad && <p role="alert" className="mt-1 text-xs text-red-700">This isn't valid JSON, so it isn't used yet.</p>}
    </div>
  );
}
