import { current } from '@/lib/ingestionCatalog';
import { useCarry } from '@/lib/mapCarry';
import { setMapDrop } from '@/lib/mapEdits';
import { useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { OfflineCatalogNotice } from './OfflineCatalogNotice';
import { useComponentRegistry } from '@/hooks/useComponentRegistry';
import { ArrowLeft, ChevronRight, FileCode, LayoutTemplate, Loader2, Search, Sparkles, X } from 'lucide-react';
import { CreatePythonAssetDialog } from './CreatePythonAssetDialog';
import { AgentPipelineBuilder } from './AgentPipelineBuilder';
import { useProjectStore } from '@/hooks/useProject';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { API_BASE } from '@/services/api';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { requestAddData } from './WelcomeScreen';
import { commonFirst, findComponents, groupOf, groupsOf, isCommon, cardText, plainName, setUpOn } from '@/lib/componentGroups';
import { CardIcon, GroupIcon, type PickableCard } from './ComponentCards';
import { sayNotAdded, installViaCli } from '../lib/installViaCli';
import { findTemplates } from '../lib/templates';
import { addLive } from '../lib/addLive';
import { useLibraryVersion } from '../lib/libraryVersion';
import { LibraryVersionBadge, LibraryVersionBar } from './LibraryVersionBar';

const PAGE = 20;
const BRING_IN = 'Bring in data';

/** With a type it can be added as it is. Without one it is fetched from the library first. */
interface Entry extends PickableCard { type?: string }

interface ComponentPaletteProps {
  onComponentClick: (componentType: string) => void;
  /** Opened for a spot on the map, which what is picked goes to. */
  dropped?: boolean;
}

interface ManifestComponent {
  id: string;
  deprecated?: unknown;
  name: string;
  category: string;
  description: string;
  summary?: string;
  tags?: string[];
  icon?: string;
  produces?: string[] | null;
}

export function ComponentPalette({ onComponentClick, dropped = false }: ComponentPaletteProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [group, setGroup] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [all, setAll] = useState(false);
  const [wide, setWide] = useState(false);
  const [showCreateAssetDialog, setShowCreateAssetDialog] = useState(false);
  const [showAgentBuilder, setShowAgentBuilder] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const { data, isLoading } = useComponentRegistry();
  const { currentProject, loadProject } = useProjectStore();
  const onPlus = !!currentProject?.is_dagster_plus;
  const queryClient = useQueryClient();

  // Fetch installed community components
  const { data: installedComponents } = useQuery({
    queryKey: ['installed-components', currentProject?.id],
    queryFn: async () => {
      if (!currentProject) return { components: [] };
      const response = await fetch(`${API_BASE}/templates/installed/${currentProject.id}`);
      if (!response.ok) return { components: [] };
      return response.json() as Promise<{ components: Array<{ id: string; name: string; description: string; component_type: string; category: string; icon?: string }> }>;
    },
    enabled: !!currentProject,
    // Already explicitly invalidated on every install/delete (this file's
    // own mutations below) -- default staleTime: 0 meant every tab switch
    // (Radix Tabs.Content unmounts inactive panels) forced a redundant
    // refetch of something that hadn't changed.
    staleTime: 60_000,
  });

  // Component types defined by the project's OWN code (a hand-written
  // component, or a subclass of a registry one) -- not Designer's built-in
  // registry, not a community install. Discovered live via the project's
  // own `dg list components --json`, scoped server-side to its module
  // namespace. Clicking one opens the same ComponentConfigModal flow as
  // any other entry here; its schema comes from useComponent's dg-based
  // fallback (see components.py) rather than a manifest.
  const { data: projectCustomComponents } = useQuery({
    queryKey: ['project-custom-components', currentProject?.id],
    queryFn: async () => {
      if (!currentProject) return { components: [] };
      const response = await fetch(`${API_BASE}/components/project/${currentProject.id}/custom`);
      if (!response.ok) return { components: [] };
      return response.json() as Promise<{
        components: Array<{ type: string; name: string; description: string; category: string; icon?: string }>;
      }>;
    },
    enabled: !!currentProject,
    staleTime: 30 * 1000,
    // Self-heals a real timing gap: opening a project fires this alongside
    // a flurry of other dg/asset-introspection calls, and can land before
    // the project's venv/dg is even ready -- that attempt "succeeds" with
    // an empty list (not a thrown error, so React Query's own retry logic
    // never kicks in), and nothing else was wired to ever refetch it after.
    // Confirmed live: the list was empty on open and only appeared minutes
    // later once something else (a window refocus) happened to trigger a
    // refetch. Poll every few seconds while genuinely empty; stop for good
    // the moment it comes back non-empty.
    refetchInterval: (query) => (query.state.data?.components?.length ? false : 4000),
  });

  // Fetch the full community-templates manifest up-front — the palette
  // browses ALL of it (grouped by category), not just search results.
  // ~900 items but it's a single JSON blob and react-query caches it.
  const { data: manifest, isLoading: isLoadingManifest } = useQuery({
    queryKey: ['community-templates-manifest'],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/templates/manifest`);
      if (!res.ok) throw new Error('Failed to load community manifest');
      return res.json() as Promise<{ components: ManifestComponent[] }>;
    },
    staleTime: 15 * 60 * 1000,
  });

  // Uses the official dagster-community-components-cli (via `uvx`). The CLI
  // owns file layout + dependency install; the backend returns the canonical
  // `component_type` it wrote into defs.yaml so we can drop the node.
  const { data: versionStatus } = useLibraryVersion(currentProject?.id);
  const installMutation = useMutation({
    mutationFn: async (componentId: string) => {
      if (!currentProject) throw new Error('No project selected');
      setInstallingId(componentId);
      const componentName = manifest?.components.find((c) => c.id === componentId)?.name;
      const res = await installViaCli(componentId, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // template_only=true: install the template but don't create a
        // demo instance on the graph. The config modal opens right
        // after; if the user cancels, the graph stays clean.
        body: JSON.stringify({ project_id: currentProject.id, config: {}, template_only: true }),
      }, { versionStatus, componentName, openFirst: true });
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) throw new Error(body.detail || 'Install failed');
      return body as { component_type: string };
    },
    onSuccess: async (data) => {
      onComponentClick(data.component_type);
      if (currentProject) {
        void queryClient.invalidateQueries({ queryKey: ['installed-components', currentProject.id] });
        void queryClient.invalidateQueries({ queryKey: ['library-version', currentProject.id] });
      }
    },
    onError: sayNotAdded,
    onSettled: () => setInstallingId(null),
  });

  // The palette is for asset-producing components only. Anything that returns
  // a non-asset primitive (resource, io manager, sensor, schedule, job, asset
  // check, infra utility) is managed in the Resources or Automation tabs, so
  // exclude those categories here. Category names come straight from each
  // source's manifest — we filter by the category field rather than by
  // substring on `type`, which is unreliable for community components.
  const NON_ASSET_CATEGORIES = new Set([
    'resource', 'resources',
    'sensor', 'sensors',
    'schedule', 'schedules',
    'job', 'jobs',
    'io_manager', 'io_managers',
    'check', 'checks', 'asset_check', 'asset_checks',
    'infrastructure',
    // Decorators (@cached_asset, @sensitive_asset, etc.) wrap an *existing*
    // asset function in your own source -- there's no standalone "instance"
    // for a form to create the way there is for dbt/Fivetran/a Python
    // asset, so they don't belong in a "drop this onto the graph" picker.
    'decorator', 'decorators',
    // ingestion/source have their own dedicated, curated flow --
    // AddDataDialog's DATA_CATEGORIES covers exactly these two under a
    // single "connect a data source" UX (with sub-category bins, search
    // tuned for source names, etc.), reachable from the Ingestions tab's
    // "Add data" button. The panel has one row that opens it.
    'ingestion', 'ingestions',
    'source', 'sources',
  ]);
  const isAssetProducing = (category: string | undefined) =>
    !NON_ASSET_CATEGORIES.has((category || '').toLowerCase());

  // One list, whether it is built in, already in the project, or still to be fetched from the library.
  const listing = useMemo<Entry[]>(() => {
    const installed = installedComponents?.components ?? [];
    const have = new Set((installedComponents?.components ?? []).map((c) => c.id));
    const known = new Map((manifest?.components ?? []).map((c) => [c.id, c]));
    // A library step that was copied into the project's own code is still that library step: listed once, in plain words.
    const copyOf = (type: string) => known.get(type.match(/\.components\.([a-z0-9_]+)\.\w+$/)?.[1] ?? '');
    const own = projectCustomComponents?.components ?? [];
    const copies = own.filter((c) => copyOf(c.type) && !have.has(copyOf(c.type)!.id));
    copies.forEach((c) => have.add(copyOf(c.type)!.id));
    const list: Entry[] = [
      ...copies.map((c) => ({ ...copyOf(c.type)!, type: c.type })),
      ...own.filter((c) => !copyOf(c.type)).map((c) => ({ id: c.type, name: plainName(c.name), description: c.description, category: c.category, icon: c.icon, own: true, type: c.type })),
      ...(data?.components ?? []).filter((c) => isAssetProducing(c.category)).map((c) => ({ id: c.type, name: c.name, description: c.description, category: c.category, type: c.type })),
      ...installed.filter((c) => !known.get(c.id)?.deprecated).map((c) => ({ ...c, name: known.get(c.id)?.name ?? c.name, summary: known.get(c.id)?.summary, produces: known.get(c.id)?.produces, type: c.component_type })),
      ...current(manifest?.components).filter((c) => !have.has(c.id)),
    ];
    // What only points at data somewhere else isn't on the "Bring in data" screen.
    return list.map((c) => (c.category === 'external' ? { ...c, category: 'other' } : c));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isAssetProducing only reads a constant list
  }, [projectCustomComponents, data, installedComponents, manifest]);
  const everything = useMemo(() => listing.filter((c) => setUpOn(c) === 'map'), [listing]);
  const searching = searchQuery.trim().length > 0;
  const matches = useMemo(() => (searching ? findComponents(listing, searchQuery) : []), [listing, searchQuery, searching]);
  const close = useMemo(() => matches.filter((c) => setUpOn(c) === 'map'), [matches]);
  // "postgres" is also what Query Database is for, but only its description says so.
  const loose = useMemo(() => (searching ? findComponents(listing, searchQuery, true).filter((c) => setUpOn(c) === 'map') : []), [listing, searchQuery, searching]);
  const found = wide ? loose : close;
  // Connections and triggers aren't steps, so a search says where they are instead of offering them for the map.
  // Where results are saved, and tools for agents, are only on Connections in the advanced view. Library always has them.
  const { simple, advanced } = useSimpleMode();
  const placeOf = (c: Entry) => (setUpOn(c) === 'connections' && !advanced && c.category !== 'resource' ? 'library' : setUpOn(c));
  const templatesHere = !dropped && !onPlus;
  const elsewhere = dropped ? [] : ([['Connections', 'connections', 'resources'], ['Schedules & triggers', 'triggers', 'primitives'], ['Library', 'library', 'library']] as const)
    .map(([title, place, tab]) => ({ title: title as string, tab: tab as string, count: matches.filter((c) => placeOf(c) === place).length }))
    .concat(templatesHere && searching ? [{ title: 'Templates', tab: 'templates', count: findTemplates(searchQuery, null).length }] : []).filter((e) => e.count > 0);
  // A few of each kind, so it shows what is possible.
  const common = useMemo(() => {
    const top = commonFirst(everything).filter(isCommon);
    return top.filter((c) => top.filter((o) => groupOf(o) === groupOf(c)).indexOf(c) < (groupOf(c) === 'Clean and reshape' ? 2 : 1)).slice(0, 5);
  }, [everything]);
  const groups = useMemo(() => groupsOf(everything).filter((g) => g.title !== BRING_IN), [everything]);
  const inGroup = useMemo(() => (group ? commonFirst(everything.filter((c) => groupOf(c) === group)) : []), [everything, group]);
  // The common ones first, on their own. A kind with none shows everything.
  const few = inGroup.filter(isCommon);
  const listed = all || !few.length ? inGroup : few;

  const buildAgent = () => (onPlus ? addLive('agentic_pipeline') : setShowAgentBuilder(true));
  const pick = (entry: Entry) => (entry.id === 'agentic_pipeline' ? buildAgent() : entry.type ? onComponentClick(entry.type) : onPlus ? addLive(entry.id) : installMutation.mutate(entry.id));
  // The map has kept where it was let go by now, so picking it puts it there.
  const { carried, start, wasCarried } = useCarry<Entry>(pick);
  const card = (entry: Entry) => (
    <button key={`${entry.type ? 'has' : 'get'}-${entry.id}`} type="button" disabled={!!installingId} onClick={(e) => { if (wasCarried(e)) return; if (!dropped) setMapDrop(null); pick(entry); }} title={entry.description || entry.name}
      onPointerDown={dropped ? undefined : (e) => start(e, entry)}
      className="flex w-full select-none cursor-grab items-start gap-2.5 rounded-lg border border-gray-200 bg-white p-2 text-left hover:border-violet-300 hover:shadow-sm disabled:cursor-wait disabled:opacity-60">
      <CardIcon card={entry} busy={installingId === entry.id} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1"><span className="truncate text-sm font-medium text-gray-900">{entry.name}</span>{!entry.type && <LibraryVersionBadge status={versionStatus} componentId={entry.id} />}</span>
        <span className="line-clamp-2 text-xs text-gray-500">{cardText(entry)}</span>
      </span>
    </button>
  );
  const row = (title: string, right: ReactNode, onClick: () => void) => (
    <button type="button" onClick={onClick} className="flex w-full items-center gap-2.5 rounded-lg p-1.5 text-left hover:bg-gray-100">
      <GroupIcon group={title} /><span className="flex-1 text-sm font-medium text-gray-800">{title}</span>{right}
    </button>
  );
  const more = (list: Entry[]) => list.length > shown && (
    <button type="button" onClick={() => setShown((n) => n + PAGE)} className="w-full rounded-md border border-gray-200 py-1.5 text-xs text-gray-700 hover:bg-gray-50">Show more ({(list.length - shown).toLocaleString()} left)</button>
  );
  const heading = 'px-1 pb-1 text-xs font-semibold text-gray-500';

  const handleAssetCreated = async () => {
    // Reload the project to pick up the new asset
    if (currentProject) {
      await loadProject(currentProject.id);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {carried && createPortal(
        <div style={{ left: carried.x + 12, top: carried.y + 12 }} className="pointer-events-none fixed z-[56] flex items-center gap-2 rounded-lg border border-violet-500 bg-white px-2.5 py-1.5 text-sm font-medium text-gray-900 shadow-lg">
          <CardIcon card={carried.what} busy={false} />{carried.what.name}
        </div>, document.body)}
      <div className="border-b border-gray-200 p-3">
        <div className="flex items-center gap-2 rounded-md border border-gray-300 px-2.5 focus-within:ring-2 focus-within:ring-blue-500">
          <Search className="h-4 w-4 flex-shrink-0 text-gray-400" aria-hidden />
          <input value={searchQuery} onChange={(e) => { setSearchQuery(e.target.value); setShown(PAGE); setWide(false); }} aria-label="Search what to add" placeholder="What do you want to do?" className="min-w-0 flex-1 py-1.5 text-sm outline-none" />
          {searching && <button type="button" aria-label="Clear the search" onClick={() => setSearchQuery('')}><X className="h-3.5 w-3.5 text-gray-400 hover:text-gray-700" /></button>}
        </div>
        <OfflineCatalogNotice className="mt-2" />
      </div>

      <div key={searching ? '' : group} className="flex-1 space-y-4 overflow-y-auto p-3">
        {(isLoading || isLoadingManifest) && <p className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Getting the list…</p>}
        {searching ? (
          <div className="space-y-1.5">
            {elsewhere.length > 0 && (
              <p className="flex flex-wrap items-center gap-x-1.5 px-1 pb-1 text-xs text-gray-500">
                Also
                {elsewhere.map((e, i) => <span key={e.tab}>{i > 0 && 'and '}<button type="button" onClick={() => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: e.tab }))} className="text-violet-700 hover:underline">{e.count.toLocaleString()} in {e.title}</button></span>)}
              </p>
            )}
            {found.slice(0, shown).map(card)}
            {more(found)}
            {!found.length && !isLoadingManifest && <p className="py-4 text-center text-sm text-gray-500">{matches.length ? 'No step for the map matches' : 'Nothing matches'} “{searchQuery}”.</p>}
            {found.length <= shown && loose.length > found.length && <button type="button" onClick={() => setWide(true)} className="w-full rounded-md border border-gray-200 py-1.5 text-xs text-gray-700 hover:bg-gray-50">Show {loose.length - found.length} {found.length ? 'more ' : ''}that only mention it</button>}
            {row(BRING_IN, <span className="text-xs text-gray-500">Search there too</span>, () => requestAddData(searchQuery))}
          </div>
        ) : group ? (
          <div className="space-y-1.5">
            <button type="button" onClick={() => setGroup(null)} className="sticky -top-3 z-10 -mx-3 -mt-3 flex w-[calc(100%+1.5rem)] items-center gap-2 border-b border-gray-200 bg-white px-3 py-2 text-left text-sm font-medium text-gray-900 hover:bg-gray-50">
              <ArrowLeft className="h-4 w-4 text-gray-500" aria-label="Back to all kinds" />{group}<span className="ml-auto text-xs font-normal text-gray-500">{inGroup.length.toLocaleString()}</span>
            </button>
            {group === 'AI and agents' && (
              <button type="button" onClick={buildAgent} className="flex w-full items-start gap-2.5 rounded-lg border border-violet-300 bg-violet-50 p-2 text-left hover:border-violet-500">
                <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center"><Sparkles className="h-4 w-4 text-violet-600" aria-hidden /></span>
                <span><span className="block text-sm font-medium text-gray-900">Build an agent</span><span className="block text-xs text-gray-600">Draw it, or say what it should do</span></span>
              </button>
            )}
            {listed.slice(0, shown).filter((c) => c.id !== 'agentic_pipeline').map(card)}
            {more(listed)}
            {listed.length < inGroup.length && <button type="button" onClick={() => setAll(true)} className="w-full rounded-md border border-gray-200 py-1.5 text-xs text-gray-700 hover:bg-gray-50">Show all {inGroup.length.toLocaleString()}</button>}
          </div>
        ) : (
          <>
            {common.length > 0 && <section><h4 className={heading}>Common</h4><div className="space-y-1.5">{common.map(card)}</div></section>}
            <section>
              <h4 className={heading}>Everything, by what it does</h4>
              {templatesHere && (
                <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'templates' }))} className="flex w-full items-center gap-2.5 rounded-lg p-1.5 text-left hover:bg-gray-100">
                  <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md bg-blue-50 text-blue-600"><LayoutTemplate className="h-4 w-4" aria-hidden /></span>
                  <span className="min-w-0 flex-1 text-sm font-medium text-gray-800">Start from a template</span>
                  <ChevronRight className="h-4 w-4 text-gray-400" aria-hidden />
                </button>
              )}
              {row(BRING_IN, <ChevronRight className="h-4 w-4 text-gray-400" aria-hidden />, () => requestAddData(''))}
              {groups.map((g) => <div key={g.title}>{row(g.title, <><span className="text-xs text-gray-500">{g.count.toLocaleString()}</span><ChevronRight className="h-4 w-4 text-gray-400" aria-hidden /></>, () => { setGroup(g.title); setShown(PAGE); setAll(false); })}</div>)}
              {!onPlus && <button type="button" onClick={() => setShowCreateAssetDialog(true)} className="flex w-full items-center gap-2.5 rounded-lg p-1.5 text-left hover:bg-gray-100">
                <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md bg-blue-50 text-blue-600"><FileCode className="h-4 w-4" aria-hidden /></span>
                <span className="text-sm font-medium text-gray-800">{simple ? 'Your own Python code' : 'Python asset'}</span>
              </button>}
            </section>
          </>
        )}
      </div>
      {!dropped && <LibraryVersionBar compact className="border-t border-gray-200 px-3 py-2" components={manifest?.components} />}

      {/* Create Python Asset Dialog */}
      {showCreateAssetDialog && currentProject && (
        <CreatePythonAssetDialog
          projectId={currentProject.id}
          onClose={() => setShowCreateAssetDialog(false)}
          onSuccess={handleAssetCreated}
        />
      )}

      {showAgentBuilder && currentProject && (
        <AgentPipelineBuilder onClose={() => setShowAgentBuilder(false)} />
      )}
    </div>
  );
}
