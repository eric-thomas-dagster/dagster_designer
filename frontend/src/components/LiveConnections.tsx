import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { KeyRound, Loader2, Pencil, Plug, Plus } from 'lucide-react';
import { authoredApi, connectionsApi, type LiveConnection } from '@/services/api';
import { readable } from '@/lib/agentFlow';
import { usedBy } from '@/lib/liveConnections';
import type { ConfigureAuthoringPayload } from './AddComponentModal';
import { RefreshButton } from './RefreshButton';

/** What is wrong, with an address in it as a link. */
const linked = (text: string) => text.split(/(https:\/\/\S+)/).map((t, i) => (i % 2 ? <a key={i} href={t} target="_blank" rel="noreferrer" className="break-all underline">{t.replace('https://github.com/', '')}</a> : t));

function Card({ c, projectId, deployment, onKeys, onEdit }: { c: LiveConnection; projectId: string; deployment?: string | null; onKeys: () => void; onEdit?: (change: ConfigureAuthoringPayload) => void }) {
  const [opening, setOpening] = useState(false);
  const [problem, setProblem] = useState('');
  const edit = async () => {
    setOpening(true);
    setProblem('');
    try {
      const now = await connectionsApi.liveSettings(projectId, c.code_location, c.name);
      const { type, schema } = await authoredApi.libraryType(projectId, now.component);
      onEdit!({
        componentType: type, displayName: c.name, changes: c.name, initialAttributes: now.attributes, location: c.code_location, deployment: deployment ?? null, target: 'cloud_draft',
        schema: { type, name: c.name, module: '', description: c.about, category: 'resource', attributes: {}, schema } as ConfigureAuthoringPayload['schema'],
        availableAssets: [], availableJobs: [], availableSchedules: [], availableSensors: [],
      });
    } catch (e: any) {
      setProblem(e?.response?.data?.detail || 'Its settings could not be read. Try again.');
    } finally {
      setOpening(false);
    }
  };
  return (
    <li className="rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Plug className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-gray-900">{c.service || readable(c.name.replace(/_mcp$/, ''))}</div>
          <div className="truncate text-xs text-gray-500">{c.name}</div>
          {c.about && <p className="mt-1 line-clamp-2 text-xs text-gray-600" title={c.about}>{c.about}</p>}
          <p className="mt-1 text-xs text-gray-600" title={[...c.steps, ...c.pipelines, ...c.automations, ...c.inside].join('\n') || undefined}>{usedBy(c)}</p>
          {c.keys.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="The keys it uses">
              {c.keys.map((k) => (
                <li key={k.name}>
                  <button type="button" onClick={onKeys} title={k.saved === false ? 'Not among the saved keys here. It may be set where the code runs.' : k.saved ? 'One of the saved keys' : 'A key it uses'}
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px] ${k.saved === false ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-gray-200 bg-gray-50 text-gray-700'}`}>
                    <KeyRound className="h-3 w-3" aria-hidden /> {k.name}{k.saved === false && <span className="font-sans">not saved here</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {problem && <p role="alert" className="mt-2 text-xs text-amber-800">{linked(problem)}</p>}
        </div>
        {onEdit && (
          <button type="button" onClick={() => void edit()} disabled={opening} aria-label={`Edit ${c.name}`} title="Edit. The change becomes a pull request." className="shrink-0 rounded p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:opacity-50">
            {opening ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Pencil className="h-4 w-4" aria-hidden />}
          </button>
        )}
      </div>
    </li>
  );
}

/** What a Dagster+ deployment connects to, by the project it belongs to. */
export function LiveConnections({ projectId, deployment, onKeys, onAdd, onEdit }: { projectId: string; deployment?: string | null; onKeys: () => void; onAdd?: () => void; onEdit?: (change: ConfigureAuthoringPayload) => void }) {
  const [only, setOnly] = useState('');
  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ['live-connections', projectId, deployment],
    queryFn: () => connectionsApi.live(projectId),
    staleTime: 60_000,
    retry: false,
  });
  const all = data?.connections ?? [];
  const locations = [...new Set(all.map((c) => c.code_location))];
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-5xl px-8 pb-6 pt-4">
        <div className="flex items-start justify-between gap-4">
          <p className="text-sm text-gray-600">What {deployment ? <strong className="font-medium">{deployment}</strong> : 'this deployment'} connects to. They are set up in each project's code. A new one, or a change, becomes a pull request.</p>
          <div className="flex flex-shrink-0 items-center gap-2">
            {locations.length > 1 && (
              <select aria-label="Code location" value={only} onChange={(e) => setOnly(e.target.value)} className="rounded-md border border-gray-300 bg-white py-1.5 pl-2 pr-6 text-sm text-gray-700">
                <option value="">All code locations</option>
                {locations.map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
            )}
            {onAdd && <button type="button" onClick={onAdd} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-accent"><Plus className="h-4 w-4" aria-hidden /> Add a connection</button>}
            <RefreshButton onClick={() => void refetch()} busy={isFetching} />
          </div>
        </div>
        {isLoading ? <p className="mt-6 text-sm text-gray-500">Loading…</p>
          : error ? <p className="mt-6 text-sm text-gray-600">The connections couldn't be loaded. {(error as any)?.response?.data?.detail} <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p>
          : all.length === 0 ? <p className="mt-6 rounded-lg border border-dashed border-gray-300 p-4 text-sm text-gray-500">Nothing in this deployment uses a connection.</p>
          : locations.filter((l) => !only || l === only).map((l) => {
            const here = all.filter((c) => c.code_location === l);
            const [logins, tools] = [here.filter((c) => !c.for_agents), here.filter((c) => c.for_agents)];
            return (
              <section key={l} aria-label={l} className="mt-6">
                <h3 className="text-sm font-semibold text-gray-900">{l}</h3>
                {logins.length > 0 && <ul className="mt-2 grid gap-3 lg:grid-cols-2">{logins.map((c) => <Card key={c.name} c={c} projectId={projectId} deployment={deployment} onKeys={onKeys} onEdit={onEdit} />)}</ul>}
                {tools.length > 0 && <>
                  <h4 className="mb-1.5 mt-3 text-xs font-medium text-gray-700">Tools for agents</h4>
                  <ul className="grid gap-3 lg:grid-cols-2">{tools.map((c) => <Card key={c.name} c={c} projectId={projectId} deployment={deployment} onKeys={onKeys} onEdit={onEdit} />)}</ul>
                </>}
              </section>
            );
          })}
      </div>
    </div>
  );
}
