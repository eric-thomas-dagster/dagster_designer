import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Info, Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { isAgentFlow } from '@/lib/agentFlow';
import { openAgent } from '@/lib/agentLink';
import { focusOnMap } from '@/lib/mapFocus';
import { projectsApi, type PlusFinding } from '@/services/api';
import { notify } from './Notifications';

/** What works on this computer but won't on Dagster+. `way`: some things only matter when it goes through GitHub. */
export function usePlusReady(projectId: string, way: 'github' | 'here', enabled = true) {
  const { data, isError, isFetching, refetch } = useQuery({ queryKey: ['ready-for-plus', projectId], queryFn: () => projectsApi.readyForPlus(projectId), enabled, staleTime: 0 });
  const findings = (data?.findings ?? []).filter((f) => !f.only || f.only === way);
  return { findings, stops: findings.filter((f) => f.sure).length, known: !!data, isError, isFetching, refetch };
}

export function PlusReady({ projectId, way, onLeave }: { projectId: string; way: 'github' | 'here'; /** A step is opened, behind this window. */ onLeave: () => void }) {
  const project = useProjectStore((s) => s.currentProject);
  const cache = useQueryClient();
  const { findings, stops, known, isError, refetch } = usePlusReady(projectId, way);
  const [fixing, setFixing] = useState<string | null>(null);
  const [copied, setCopied] = useState(0);
  const copies = findings.filter((f) => f.fix);

  const fix = async (f: PlusFinding) => {
    setFixing(f.id);
    try {
      const done = await projectsApi.fixForPlus(projectId, f.id);
      notify.success(`${f.step} now uses ${done.now_at} in your project.`);
      await useProjectStore.getState().loadProject(projectId);
    } catch (e) {
      notify.problem(e, { title: "It wasn't changed" });
    } finally {
      await cache.invalidateQueries({ queryKey: ['ready-for-plus', projectId] });
      setFixing(null);
    }
  };
  const fixAll = async () => {
    setFixing('all');
    let done = 0;
    try {
      for (const f of copies) {
        setCopied(done + 1);
        await projectsApi.fixForPlus(projectId, f.id);
        done += 1;
      }
      notify.success(`${done} steps now use a copy in your project.`);
    } catch (e) {
      notify.problem(e, { title: done ? `${done} were changed, then it stopped` : "It wasn't changed" });
    } finally {
      await useProjectStore.getState().loadProject(projectId).catch(() => {});
      await cache.invalidateQueries({ queryKey: ['ready-for-plus', projectId] });
      setFixing(null);
    }
  };
  /** The way to a step: an agent has its own page, others are on the map. */
  const wayTo = (step: string | null): (() => void) | null => {
    const found = step ? project?.components.find((c) => c.id === step) : undefined;
    if (!found) return null;
    if (isAgentFlow(found.component_type)) return () => openAgent(found.id);
    const keys = (project?.graph.nodes ?? []).filter((n) => (n.data as any)?.component_id === step).map((n) => String((n.data as any).asset_key ?? '')).filter(Boolean);
    return keys.length ? () => focusOnMap(keys) : null;
  };

  if (isError) return <p className="text-xs text-gray-600">Couldn’t check whether everything will work there. <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p>;
  if (!known) return <p role="status" className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Checking that everything will work there…</p>;
  if (!findings.length) return <p role="status" className="flex items-center gap-2 text-sm text-gray-800"><CheckCircle2 className="h-4 w-4 flex-shrink-0 text-emerald-600" aria-hidden /> Checked: nothing in it needs this computer.</p>;
  return (
    <section aria-label="Before you publish" className="rounded-md border border-gray-200">
      <h3 className="border-b border-gray-100 px-3 py-2 text-sm font-semibold text-gray-900">
        {stops ? `${stops} thing${stops === 1 ? '' : 's'} won’t work on Dagster+ yet` : 'Good to know before you publish'}
      </h3>
      {copies.length > 1 && (
        <div className="flex items-center gap-3 border-b border-gray-100 px-3 py-2 text-xs text-gray-600">
          <button type="button" disabled={!!fixing} onClick={() => void fixAll()} className="inline-flex flex-shrink-0 items-center gap-1.5 rounded bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
            {fixing === 'all' && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}{fixing === 'all' ? `Copying ${copied} of ${copies.length}…` : `Copy all ${copies.length} into the project`}
          </button>
          <span>Good for files that rarely change.</span>
        </div>
      )}
      <ul className="max-h-64 divide-y divide-gray-100 overflow-y-auto">
        {findings.map((f) => {
          const open = wayTo(f.step);
          return (
            <li key={f.id} className="flex items-start gap-2 px-3 py-2.5">
              {f.sure ? <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600" aria-label="Won’t work" /> : <Info className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-400" aria-label="Good to know" />}
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium text-gray-900">{f.title}</p>
                <p className="mt-0.5 break-words text-xs text-gray-600">{f.text}</p>
                <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                  {f.fix && <button type="button" disabled={!!fixing} onClick={() => void fix(f)} className="inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-2 py-1 font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50">{fixing === f.id && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}{f.fix}</button>}
                  {open ? <button type="button" onClick={() => { onLeave(); open(); }} className="text-primary hover:underline">Open {f.step}</button> : f.step && <span className="text-gray-500">In {f.step}</span>}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
