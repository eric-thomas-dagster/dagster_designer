import { useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { useLibraryVersion, useUpgradeLibrary } from '@/lib/libraryVersion';
import { useAgentTools } from './AgentTools';
import { ConnectionForm } from './ConnectionForm';

/** Several accounts at one service, such as two Google calendars: tick the ones this project is signed in to, or sign in to another. */
export function AccountsField({ label, signIn, service, atLeast = 1, changes, value, onChange, help }: {
  label?: string;
  /** Which sign-in they are, by its form or by the name of its service. */
  signIn?: string;
  service?: string;
  atLeast?: number;
  /** Only looking is not enough. */
  changes?: boolean;
  value: string[];
  onChange: (v: string[]) => void;
  help?: string;
}) {
  const project = useProjectStore((s) => s.currentProject);
  const { data, isError, refetch } = useAgentTools(project);
  const { data: version } = useLibraryVersion(project?.id);
  const update = useUpgradeLibrary(project?.id);
  const [adding, setAdding] = useState(false);
  const [allowing, setAllowing] = useState<{ step: string; name: string } | null>(null);
  const offer = data?.offered.find((o) => o.id === signIn || (!signIn && o.name === service));
  const have = (data?.servers ?? []).filter((s) => offer && (s.sign_in?.form ?? s.form) === offer.id);
  const lookOnly = (n: string) => (changes ? have.find((s) => s.name === n && s.sign_in?.may_change === false) : undefined);
  const names = [...have.map((s) => s.name), ...value.filter((v) => !have.some((s) => s.name === v))];
  return (
    <div role="group" aria-label={label} className="text-xs text-gray-700">
      {label && <span className="font-medium">{label}</span>}
      <div className="mt-1.5 space-y-1.5">
        {names.map((n) => (
          <div key={n} className="flex flex-wrap items-center gap-x-2 text-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={value.includes(n)} disabled={!!lookOnly(n) && !value.includes(n)} onChange={(e) => onChange(e.target.checked ? [...value, n] : value.filter((v) => v !== n))} /> {n}
            </label>
            {lookOnly(n) && (
              <span className="text-xs text-amber-700">It may only look. <button type="button" onClick={() => setAllowing({ step: lookOnly(n)!.step, name: n })} className="text-primary underline">Allow changes</button></span>
            )}
          </div>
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
      {data && !offer && (
        <p className="mt-2 text-gray-500">
          Signing in needs a newer version of the component library.{' '}
          {update.isPending ? <span role="status" className="inline-flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" /> Updating it. This takes about a minute…</span>
            : version?.upgrade_available && <button type="button" onClick={() => update.mutate(undefined, { onSuccess: () => void refetch() })} className="text-primary underline">Update it</button>}
          {update.isError && <span role="alert" className="mt-1 block text-red-600">It couldn’t be updated: {(update.error as Error).message}</span>}
        </p>
      )}
      {value.length > 0 && value.length < atLeast && <p className="mt-1 text-gray-500">Choose {atLeast - value.length} more.</p>}
      {help && <p className="mt-1 text-gray-500">{help}</p>}
      {allowing && project && offer && (
        <ConnectionForm projectId={project.id} componentId={offer.id} step={allowing.step} title={`Sign in to ${offer.name} again`} start={{ access: 'Also make changes' }}
          onClose={() => setAllowing(null)} onSaved={(name) => { setAllowing(null); void refetch(); onChange([...value.filter((v) => v !== name), name]); }} />
      )}
      {adding && project && offer && (
        <ConnectionForm projectId={project.id} componentId={offer.id} title={`Sign in to ${offer.name}`} start={changes ? { access: 'Also make changes' } : undefined}
          onClose={() => setAdding(false)} onSaved={(name) => { setAdding(false); onChange([...value.filter((v) => v !== name), name]); }} />
      )}
    </div>
  );
}
