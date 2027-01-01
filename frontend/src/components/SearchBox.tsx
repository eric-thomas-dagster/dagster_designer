import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { Bot, CalendarClock, CornerDownLeft, FolderOpen, Play, Plus, Search, Settings, ShieldCheck, Sparkles, Table2, type LucideIcon } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { isAgentFlow, readable } from '@/lib/agentFlow';
import { openAgent } from '@/lib/agentLink';
import { askAi } from '@/lib/askAi';
import { find, grouped, KIND_NAMES, type Findable, type FoundKind } from '@/lib/findAnything';
import { openMonitor, openRun } from '@/lib/runLink';
import { runName, scheduleName } from '@/lib/runName';
import { navDescription } from '@/lib/simpleMode';
import { UPKEEP } from '@/lib/today';
import { agentsApi, assetsApi, primitivesApi, projectsApi, runsApi } from '@/services/api';

const ICONS: Record<FoundKind, LucideIcon> = { page: CornerDownLeft, agent: Bot, data: Table2, schedule: CalendarClock, check: ShieldCheck, run: Play, project: FolderOpen, do: Settings };

/** One box to find anything: pages, tables and their columns, agents, schedules, checks, runs, other projects. What isn't found can be asked. */
export function SearchBox({ onClose, pages, go, onMap, act }: {
  onClose: () => void;
  pages: Array<{ value: string; label: string; icon: ComponentType<{ className?: string }> }>;
  go: (page: string) => void;
  /** Opens the map with these assets in view. */
  onMap: (assets: string[]) => void;
  /** Runs a menu action. */
  act: (id: string) => void;
}) {
  const project = useProjectStore((s) => s.currentProject), projects = useProjectStore((s) => s.projects), load = useProjectStore((s) => s.loadProject);
  const [typed, setTyped] = useState(''), [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const id = project?.id ?? '', on = { enabled: !!id, staleTime: 30_000 };
  // The same lists the Today page reads, so they are often there already.
  const runs = useQuery({ queryKey: ['home-runs', id], queryFn: () => runsApi.query(id, { limit: 100 }), ...on });
  const checks = useQuery({ queryKey: ['home-checks', id], queryFn: () => projectsApi.listMonitors(id), ...on });
  const columns = useQuery({ queryKey: ['known-schemas', id], queryFn: () => assetsApi.knownSchemas(id), ...on });
  const deployed = useQuery({ queryKey: ['deployed-agents', id], queryFn: () => agentsApi.deployed(id), ...on, enabled: !!project?.is_dagster_plus });
  const parts = useQuery({ queryKey: ['home-schedules', id], queryFn: () => primitivesApi.listAll(id), ...on });

  const all = useMemo<Findable[]>(() => {
    const seen = new Set<string>();
    const lately = (runs.data?.runs ?? []).filter((r) => { const n = runName(r); return !UPKEEP.test(r.job_name ?? '') && !seen.has(n) && !!seen.add(n); });
    return [
      ...pages.map((p): Findable => ({ id: `page:${p.value}`, kind: 'page', name: p.label, about: navDescription(p.value) ?? undefined, go: () => go(p.value) })),
      ...(project?.components ?? []).filter((c) => isAgentFlow(c.component_type)).map((c): Findable => ({
        id: `agent:${c.id}`, kind: 'agent', name: readable(String(c.attributes?.asset_name_prefix || c.label || c.id)), about: c.attributes?.description, go: () => openAgent(c.id) })),
      ...(deployed.data?.agents ?? []).map((a): Findable => ({
        id: `agent:${a.code_location}::${a.name}`, kind: 'agent', name: readable(a.name), about: `in ${a.code_location}`, go: () => openAgent(`${a.code_location}::${a.name}`) })),
      ...(project?.graph?.nodes ?? []).map((n): Findable => ({
        id: `data:${n.id}`, kind: 'data', name: String(n.data?.asset_key || n.data?.label || n.id), about: n.data?.description,
        also: columns.data?.[String(n.data?.asset_key || n.id)]?.columns ?? (n.data?.io_output_columns ?? []).map((c) => c.name), go: () => onMap([String(n.data?.asset_key || n.id)]) })),
      ...(parts.data?.primitives.schedules ?? []).map((s): Findable => ({ id: `schedule:${s.name}`, kind: 'schedule', name: scheduleName(s.name), go: () => go('primitives') })),
      ...(checks.data?.monitors ?? []).map((m): Findable => ({ id: `check:${m.id}`, kind: 'check', name: readable(m.label), about: m.target_asset_keys.length ? `on ${m.target_asset_keys.join(', ')}` : undefined, go: () => (m.target_asset_keys[0] ? openMonitor(m.target_asset_keys[0], m.label) : go('monitors')) })),
      ...lately.map((r): Findable => ({ id: `run:${r.run_id}`, kind: 'run', name: readable(runName(r)), about: r.start_time ? `last ran ${new Date(r.start_time * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : undefined, go: () => openRun(r.run_id) })),
      { id: 'do:add', kind: 'do', name: 'Add data', about: 'Bring in a file, a database or a service', go: () => { go('assets'); setTimeout(() => window.dispatchEvent(new Event('designer:open-add-data')), 120); } },
      { id: 'do:settings', kind: 'do', name: 'Settings', about: 'AI keys, how it looks, and more', go: () => act('app:settings') },
      { id: 'do:new', kind: 'do', name: 'New project', go: () => act('project:new') },
      { id: 'do:open', kind: 'do', name: 'Open a project', go: () => act('project:open') },
      { id: 'do:keys', kind: 'do', name: 'Keyboard shortcuts', go: () => act('help:shortcuts') },
      ...(projects ?? []).filter((p) => p.id !== id).map((p): Findable => ({ id: `project:${p.id}`, kind: 'project', name: p.name, go: () => void load(p.id) })),
    ];
  }, [pages, project, projects, deployed.data, runs.data, checks.data, parts.data, columns.data, go, onMap, act, load, id]);

  const words = typed.trim();
  const groups = useMemo(() => (words ? grouped(find(all, words)) : grouped(all.filter((f) => f.kind === 'agent').slice(0, 4).concat(all.filter((f) => f.kind === 'page').slice(0, 6)))), [all, words]);
  const rows = [...groups.flatMap((g) => g.items), ...(words && project ? [{ id: 'ask', kind: 'do' as const, name: words, go: () => askAi(words) }] : [])];
  const chosen = Math.min(at, rows.length - 1);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [chosen]);
  const take = (i: number) => { const row = rows[i]; if (!row) return; onClose(); row.go(); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (rows.length) setAt((chosen + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length); }
    else if (e.key === 'Enter') { e.preventDefault(); take(chosen); }
  };
  let n = -1;
  const row = (f: Findable & { because?: string }, Icon: ComponentType<{ className?: string }>, name: React.ReactNode, about?: string) => {
    n += 1;
    const i = n;
    return (
      <button key={f.id} id={`found-${i}`} type="button" role="option" aria-selected={i === chosen} tabIndex={-1} onMouseMove={() => setAt(i)} onClick={() => take(i)}
        className={`flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm ${i === chosen ? 'bg-indigo-50 text-indigo-900' : 'text-gray-900'}`}>
        <Icon className="h-4 w-4 flex-shrink-0 text-gray-500" />
        <span className="max-w-[60%] flex-shrink-0 truncate font-medium">{name}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-gray-500">{about}</span>
        {i === chosen && <CornerDownLeft className="h-3.5 w-3.5 flex-shrink-0 text-gray-400" aria-hidden />}
      </button>
    );
  };
  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/30" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-[14vh] z-[71] flex max-h-[66vh] w-[min(40rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl bg-white shadow-2xl">
          <Dialog.Title className="sr-only">Search</Dialog.Title>
          <label className="flex items-center gap-3 border-b border-gray-200 px-4 py-3">
            <Search className="h-5 w-5 text-gray-400" aria-hidden />
            <input autoFocus role="combobox" aria-label="Search" aria-expanded aria-controls="found" aria-activedescendant={rows.length ? `found-${chosen}` : undefined} value={typed} onKeyDown={onKey}
              onChange={(e) => { setTyped(e.target.value); setAt(0); }} placeholder="Find a table, column, agent, page or run, or ask for something" className="min-w-0 flex-1 bg-transparent text-base text-gray-900 placeholder:text-gray-400 focus:outline-none" />
          </label>
          <div ref={list} id="found" role="listbox" aria-label="Found" className="overflow-y-auto p-2">
            {groups.map((g) => (
              <div key={g.kind} role="group" aria-label={KIND_NAMES[g.kind]}>
                <p className="px-3 pb-1 pt-2 text-xs font-medium text-gray-500">{KIND_NAMES[g.kind]}</p>
                {g.items.map((f) => row(f, (g.kind === 'page' && pages.find((p) => `page:${p.value}` === f.id)?.icon) || (f.id === 'do:add' ? Plus : ICONS[g.kind]), f.name, f.because ? `has the column ${f.because}` : f.about))}
              </div>
            ))}
            {words && !groups.length && <p className="px-3 py-3 text-sm text-gray-600">Nothing here is called that.</p>}
            {words && project && <div className={groups.length ? 'mt-1 border-t border-gray-100 pt-1' : ''}>{row(rows[rows.length - 1], Sparkles, 'Ask Dagster AI', `“${words}”`)}</div>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
