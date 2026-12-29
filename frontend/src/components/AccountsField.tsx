import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import type { TemplateField } from '@/lib/pipelineTemplates';
import { useAgentTools } from './AgentTools';
import { ConnectionForm } from './ConnectionForm';

/** Several accounts at one service, such as two Google calendars: tick the ones this project is signed in to, or sign in to another. */
export function AccountsField({ field, value, onChange, help }: { field: TemplateField; value: string[]; onChange: (v: string[]) => void; help: string }) {
  const project = useProjectStore((s) => s.currentProject);
  const { data, isError, refetch } = useAgentTools(project);
  const [adding, setAdding] = useState(false);
  const have = (data?.servers ?? []).filter((s) => (s.sign_in?.form ?? s.form) === field.sign_in);
  const names = [...have.map((s) => s.name), ...value.filter((v) => !have.some((s) => s.name === v))];
  const offer = data?.offered.find((o) => o.id === field.sign_in);
  const least = field.at_least ?? 1;
  return (
    <div role="group" aria-label={field.label} className="text-xs text-gray-700">
      <span className="font-medium">{field.label}</span>
      <div className="mt-1.5 space-y-1.5">
        {names.map((n) => (
          <label key={n} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={value.includes(n)} onChange={(e) => onChange(e.target.checked ? [...value, n] : value.filter((v) => v !== n))} /> {n}
          </label>
        ))}
        {data && !names.length && <p className="text-gray-500">You haven’t signed in to any in this project yet.</p>}
        {!data && !isError && <p className="text-gray-500">Looking for the ones you have…</p>}
        {isError && <p>These couldn’t be loaded. <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p>}
      </div>
      {offer && (
        <button type="button" onClick={() => setAdding(true)} className="mt-2 inline-flex items-center gap-1 text-primary hover:underline">
          <Plus className="h-3 w-3" /> {names.length ? 'Sign in to another account' : 'Sign in to an account'}
        </button>
      )}
      {data && !offer && <p className="mt-2 text-gray-500">Signing in needs a newer version of the component library.</p>}
      {value.length > 0 && value.length < least && <p className="mt-1 text-gray-500">Choose {least - value.length} more.</p>}
      {help && <p className="mt-1 text-gray-500">{help}</p>}
      {adding && project && offer && (
        <ConnectionForm projectId={project.id} componentId={offer.id} title={`Sign in to ${offer.name}`} start={field.changes ? { access: 'Also make changes' } : undefined}
          onClose={() => setAdding(false)} onSaved={(name) => { setAdding(false); onChange([...value.filter((v) => v !== name), name]); }} />
      )}
    </div>
  );
}
