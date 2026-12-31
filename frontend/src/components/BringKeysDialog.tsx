import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2, X } from 'lucide-react';
import { pressOutside, useEscape } from '@/hooks/useEscape';
import { envVarsApi, type KeyToBring } from '@/services/api';

const said = (e: unknown) => (e as any)?.response?.data?.detail || (e as Error)?.message || 'That didn’t work.';
const about = (k: KeyToBring) => [
  k.used && 'Used here',
  !k.can_view ? 'You aren’t allowed to see its value' : k.here === 'same' ? 'Already here' : k.here === 'other' ? 'Here with another value, which gets replaced' : '',
  !k.for_local && 'Not marked for local use on Dagster+',
].filter(Boolean).join(' · ');

/** Copies keys of a Dagster+ deployment to the project on this computer, to build and try things with the same databases, buckets and models. */
export function BringKeysDialog({ projectId, deployments, first, sandbox, onClose, onCopied }: {
  projectId: string; deployments: string[]; first: string; /** They go to a Dagster+ project's sandbox. */ sandbox?: boolean; onClose: () => void; onCopied: (names: string[]) => void;
}) {
  const [deployment, setDeployment] = useState(first);
  /** Until somebody picks: what the project uses and doesn't have yet, else everything it doesn't have, but nothing for a sandbox, where people try one step at a time. */
  const [picked, setPicked] = useState<string[] | null>(null);
  const { data, error, isLoading } = useQuery({ queryKey: ['keys-to-bring', projectId, deployment], queryFn: () => envVarsApi.toBring(projectId, deployment), retry: false, gcTime: 0, staleTime: 0 });
  const can = useMemo(() => (data ?? []).filter((k) => k.can_view && k.here !== 'same'), [data]);
  const missing = can.filter((k) => k.here === 'no');
  const start = sandbox || missing.some((k) => k.used) ? missing.filter((k) => k.used) : missing;
  const names = picked ?? start.map((k) => k.name);
  const copy = useMutation({ mutationFn: () => envVarsApi.bring(projectId, deployment, names), onSuccess: onCopied });
  useEscape(() => { if (!copy.isPending) onClose(); });
  const all = missing.length > 0 && missing.every((k) => names.includes(k.name));
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" {...pressOutside(() => { if (!copy.isPending) onClose(); })}>
      <div role="dialog" aria-modal="true" aria-label="Copy keys from Dagster+" className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-gray-900">Copy keys from Dagster+</h2>
            <p className="mt-0.5 text-sm text-gray-600">Build and try things here with the same databases, buckets and AI models. {sandbox ? `They come from ${deployment}, stay on this computer, and the sandbox restarts to use them.` : "They go in this project’s .env file, which stays out of git."}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {deployments.length > 1 && (
            <label className="mb-3 flex items-center gap-2 text-sm text-gray-700">From
              <select value={deployment} disabled={copy.isPending} onChange={(e) => { setDeployment(e.target.value); setPicked(null); localStorage.setItem('dd-keys-from', e.target.value); }} className="rounded-md border border-gray-300 px-2 py-1.5 text-sm">
                {deployments.map((d) => <option key={d}>{d}</option>)}
              </select>
            </label>
          )}
          {isLoading ? <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Looking at what is there…</p>
            : error ? <p role="alert" className="text-sm text-red-700">{said(error)}</p>
            : !data?.length ? <p className="text-sm text-gray-600">This deployment has no keys for this project.</p> : (
              <>
                {missing.length > 1 && (
                  <label className="mb-1 flex items-center gap-3 border-b border-gray-200 px-1 pb-2 text-sm font-medium text-gray-900">
                    <input type="checkbox" checked={all} onChange={() => setPicked(all ? names.filter((n) => !missing.some((k) => k.name === n)) : [...new Set([...names, ...missing.map((k) => k.name)])])} /> All that aren’t here yet
                  </label>
                )}
                <ul>
                  {[...data].sort((a, b) => Number(b.used) - Number(a.used)).map((k) => (
                    <li key={k.name}>
                      <label className={`flex items-start gap-3 rounded px-1 py-1.5 text-sm ${can.includes(k) ? 'cursor-pointer hover:bg-gray-50' : 'opacity-60'}`}>
                        <input type="checkbox" className="mt-0.5" disabled={!can.includes(k) || copy.isPending} checked={names.includes(k.name)}
                          onChange={() => setPicked(names.includes(k.name) ? names.filter((n) => n !== k.name) : [...names, k.name])} />
                        <span className="min-w-0"><span className="break-all font-mono text-gray-900">{k.name}</span>{about(k) && <span className={`block text-xs ${k.here === 'other' ? 'text-amber-700' : 'text-gray-500'}`}>{about(k)}</span>}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )}
        </div>
        <div className="border-t border-gray-200 px-5 py-4">
          <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">These are the real ones. What you run here with them reads and writes the same databases and buckets, sends real messages, and costs what it costs there.</p>
          {copy.error && <p role="alert" className="mt-2 text-sm text-red-700">{said(copy.error)}</p>}
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" onClick={onClose} disabled={copy.isPending} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">Cancel</button>
            <button type="button" onClick={() => copy.mutate()} disabled={!names.length || copy.isPending} className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-accent disabled:opacity-50">
              {copy.isPending && <Loader2 className="h-4 w-4 animate-spin" />} {names.length ? `Copy ${names.length === 1 ? '1 key' : `${names.length} keys`}` : 'Copy'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
