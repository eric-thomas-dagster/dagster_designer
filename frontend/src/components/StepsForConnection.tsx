import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, X } from 'lucide-react';
import { connectionsApi, type Connection, type StepForConnection } from '@/services/api';
import { installViaCli } from '@/lib/installViaCli';
import { rememberDisplayName } from '@/lib/componentDisplayNames';

/** The library's steps that can use a connection. Picking one opens its form with the connection already filled in. */
export function StepsForConnection({ projectId, connection, onClose, onPicked }: {
  projectId: string;
  connection: Connection;
  onClose: () => void;
  onPicked: (componentType: string, category: string, attributes: Record<string, unknown>) => void;
}) {
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { data, error, refetch } = useQuery({
    queryKey: ['steps-for-connection', projectId, connection.step],
    queryFn: () => connectionsApi.steps(projectId, connection.step),
    staleTime: 10 * 60_000,
  });
  const wanted = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (data?.steps ?? []).filter((s) => wanted.every((w) => `${s.name} ${s.summary}`.toLowerCase().includes(w))).sort((a, b) => a.name.localeCompare(b.name));

  const add = async (step: StepForConnection) => {
    setAdding(step.id);
    setProblem(null);
    try {
      const res = await installViaCli(step.id, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: projectId, config: {}, template_only: true }),
      }, { openFirst: true, componentName: step.name });
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'This step could not be added.');
      void client.invalidateQueries({ queryKey: ['installed-components', projectId] });
      rememberDisplayName(body.component_type, step.name);
      onPicked(body.component_type, step.category, { [step.field]: connection.connection });
    } catch (e: any) {
      setProblem(e?.message || 'This step could not be added.');
      setAdding(null);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onKeyDown={(e) => { if (e.key === 'Escape' && !adding) { e.stopPropagation(); onClose(); } }}>
      <div role="dialog" aria-modal="true" aria-label={`Steps that can use ${connection.connection}`} className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900">Steps that can use {connection.connection}</h2>
          <button type="button" onClick={onClose} disabled={!!adding} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-50"><X className="h-4 w-4" /></button>
        </div>
        <div className="overflow-y-auto px-5 py-4">
          <input autoFocus type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search" aria-label="Search steps" className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm" />
          {problem && <p role="alert" className="mt-3 text-sm text-red-700">{problem}</p>}
          {error ? (
            <p className="mt-3 text-sm text-gray-600">The steps couldn't be loaded. <button type="button" onClick={() => refetch()} className="text-primary underline">Try again</button></p>
          ) : !data ? (
            <p className="mt-3 flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
          ) : shown.length === 0 ? (
            <p className="mt-3 text-sm text-gray-500">{data.steps.length ? 'Nothing matches that.' : 'No step in the library uses this kind of connection by itself.'}</p>
          ) : (
            <ul className="mt-3 divide-y divide-gray-100">
              {shown.map((s) => (
                <li key={s.id}>
                  <button type="button" disabled={!!adding} onClick={() => add(s)} className="flex w-full items-start gap-3 rounded px-2 py-2.5 text-left hover:bg-gray-50 disabled:opacity-60">
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-gray-900">{s.name}</span>
                      <span className="line-clamp-2 text-xs text-gray-600">{s.summary}</span>
                    </span>
                    {adding === s.id && <span role="status" className="flex shrink-0 items-center gap-1.5 text-xs text-gray-600"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Getting it ready…</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
