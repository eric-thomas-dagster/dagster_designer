import { saidAsDraft } from '@/lib/draftedChecks';
import { useEffect, useMemo, useState } from 'react';
import {
  ShieldCheck, TestTube2, Zap, Sparkles, AlertTriangle, CheckCircle2, XCircle,
  Search, Loader2, Clock, X, Play, FileText, ChevronDown, Globe, Database,
} from 'lucide-react';
import { pressOutside, useEscape } from '@/hooks/useEscape';
import { projectsApi } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { RefreshButton } from './RefreshButton';
import { PageHeader } from './PageHeader';
import { AiAssistantPanel } from './AiAssistantPanel';
import { AddMonitorDialog } from './AddMonitorDialog';
import { MonitorDetailPage } from './MonitorDetailPage';
import { GenerateMonitorsDialog } from './GenerateMonitorsDialog';
import { WatchDatabaseDialog } from './WatchDatabaseDialog';
import { PublishMonitorSiteDialog } from './PublishMonitorSiteDialog';
import { AutoCoverageModal } from './AssetDetailPage';
import { assetsApi } from '@/services/api';
import { notify } from './Notifications';
import { usePageActions } from '@/hooks/usePageActions';
import { Plain } from './Term';
import { checkWord, classifyStatus, passedOf, statusTextClass } from '@/lib/status';
import { resolveSimpleMode } from '@/lib/simpleMode';
import { groupTitle, shownKinds, stepTitle } from '@/lib/stepTitle';
import { checkKind, checkName } from '@/lib/checkName';
import { useGroupByCodeLocation } from '@/hooks/useGroupByCodeLocation';
import { GroupByLocationToggle } from './GroupByLocationToggle';
import { SortableTh, nextSortState } from './SortableTh';
import { formatRelative } from './ingestionShared';

type MonitorSortColumn = 'label' | 'kind' | 'status' | 'source';

type Monitor = Awaited<ReturnType<typeof projectsApi.listMonitors>>['monitors'][number];
type Status = 'passing' | 'failing' | 'warn' | 'never_run';

const KIND_META: Record<Monitor['kind'], { label: string; icon: any; tone: string }> = {
  dbt_test:        { label: 'dbt test',        icon: TestTube2, tone: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
  asset_check:     { label: 'Asset check',     icon: ShieldCheck, tone: 'text-indigo-700 bg-indigo-50 border-indigo-200' },
  enhanced_check:  { label: 'Enhanced check',  icon: Sparkles,   tone: 'text-violet-700 bg-violet-50 border-violet-200' },
};

const bucket = (m: Monitor): Status => {
  // Local vocabulary: pass|success|fail|error|warn. Dagster+ (cloud)
  // returns SUCCEEDED|FAILED|SKIPPED from AssetCheckExecutionResolvedStatus.
  const c = classifyStatus(m.last_status);
  if (c === 'success') return 'passing';
  if (c === 'failure') return 'failing';
  if (c === 'warning') return 'warn';
  return 'never_run';
};

/**
 * Top-level Monitors surface — Monte-Carlo-style unified view of every
 * data-quality check in the project (native asset checks, community
 * enhanced checks, dbt tests). Read-only v1; write endpoints follow.
 *
 * Design notes:
 *  • Failures sort to the top so the eye lands on what needs help
 *  • Alert strip surfaces the current-failure count separately from
 *    the KPI band so it's actionable even when scrolling
 *  • Table row → drawer with full detail + failure sample
 */
interface MonitorsPanelProps {
  onOpenFile?: (path: string) => void;
  onOpenRun?: (runId: string) => void;
  /** Jump straight to a specific check's monitor row -- e.g. clicked from
   * the asset graph's Property Panel instead of browsing/searching here. */
  openMonitorQuery?: { assetKey: string; checkName: string } | null;
  onOpenMonitorQueryConsumed?: () => void;
  /** The reverse direction: a target-asset chip or blast-radius chip inside
   * MonitorDetailPage wants to jump back to that asset in the graph. */
  onOpenAsset?: (assetKey: string) => void;
}

export function MonitorsPanel({ onOpenFile, onOpenRun, openMonitorQuery, onOpenMonitorQueryConsumed, onOpenAsset }: MonitorsPanelProps) {
  const { currentProject, loadProject } = useProjectStore();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<Awaited<ReturnType<typeof projectsApi.listMonitors>> | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | Status>('all');
  const [kindFilter, setKindFilter] = useState<'all' | Monitor['kind']>('all');
  const [assetFilter, setAssetFilter] = useState<string>('all');
  const [locationFilter, setLocationFilter] = useState<string>('all');
  const [groupByLocationPref, setGroupByLocationPref] = useGroupByCodeLocation();
  const [sortColumn, setSortColumn] = useState<MonitorSortColumn | null>(null);
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const toggleSort = (col: MonitorSortColumn) => {
    const next = nextSortState(sortColumn, sortDirection, col);
    setSortColumn(next.column);
    setSortDirection(next.direction);
  };
  const [selected, setSelected] = useState<Monitor | null>(null);
  const [showAddMonitor, setShowAddMonitor] = useState(false);
  const [showGenerate, setShowGenerate] = useState(false);
  const [showWatch, setShowWatch] = useState(false);
  const [showPublishSite, setShowPublishSite] = useState(false);
  const isCloud = !!(currentProject as any)?.is_dagster_plus;

  // On Dagster+ the recent runs of hundreds of checks take a while, so the list doesn't wait for them.
  const [trendsState, setTrendsState] = useState<'ready' | 'loading' | 'failed'>('ready');
  const loadTrends = async (id: string) => {
    const open = () => useProjectStore.getState().currentProject?.id === id;
    setTrendsState('loading');
    try {
      const trends = await projectsApi.monitorTrends(id);
      if (!open()) return;
      setData((d) => d && { ...d, monitors: d.monitors.map((m) => (trends[m.id] ? { ...m, recent_statuses: trends[m.id].statuses, recent_times: trends[m.id].times } : m)) });
      setTrendsState('ready');
    } catch {
      if (open()) setTrendsState('failed');
    }
  };

  const refresh = async () => {
    if (!currentProject) return;
    setLoading(true);
    setError(null);
    try {
      const r = await projectsApi.listMonitors(currentProject.id);
      setData(r);
      if (isCloud) void loadTrends(currentProject.id);
    } catch (e: any) {
      setError(e?.response?.data?.detail || e?.message || String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { refresh(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [currentProject?.id]);

  const monitors = data?.monitors ?? [];

  // Waits for `data` (the async fetch in `refresh`) rather than firing on
  // mount, since the monitor to select isn't known until the list loads.
  useEffect(() => {
    if (!openMonitorQuery || !data) return;
    const { assetKey, checkName } = openMonitorQuery;
    const onAsset = monitors.filter((m) => m.target_asset_keys.includes(assetKey));
    if (!checkName && onAsset.length > 1) {
      setSelected(null);
      setAssetFilter(assetKey);
      onOpenMonitorQueryConsumed?.();
      return;
    }
    const match = monitors.find(
      (m) => m.target_asset_keys.includes(assetKey) && m.label === checkName
    ) ?? monitors.find(
      (m) => m.target_asset_keys.includes(assetKey) && m.label.includes(checkName)
    );
    if (match) {
      setSelected(match);
    } else {
      notify.info(`Couldn't find ${checkName ? `"${checkName}"` : 'a check'} on ${assetKey}. Try refreshing.`);
    }
    onOpenMonitorQueryConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openMonitorQuery?.assetKey, openMonitorQuery?.checkName, data]);

  const stats = data?.stats ?? {};
  const targets = useMemo(() => {
    const all = new Set<string>();
    for (const m of monitors) for (const t of m.target_asset_keys) all.add(t);
    return Array.from(all).sort();
  }, [monitors]);

  // Dagster+ projects with many code locations -- lets users narrow the
  // table to one location, or (when left on "all") see it broken into
  // one section per location instead of one undifferentiated list.
  const locationOptions = useMemo(() => {
    if (!isCloud) return [];
    return Array.from(new Set(monitors.map((m) => m.code_location).filter((l): l is string => !!l))).sort();
  }, [monitors, isCloud]);

  const failing = monitors.filter((m) => bucket(m) === 'failing');
  const filtered = monitors.filter((m) => {
    if (statusFilter !== 'all' && bucket(m) !== statusFilter) return false;
    if (kindFilter !== 'all' && m.kind !== kindFilter) return false;
    if (assetFilter !== 'all' && !m.target_asset_keys.includes(assetFilter)) return false;
    if (locationFilter !== 'all' && m.code_location !== locationFilter) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const hay = `${checkName(m)} ${m.label} ${m.target_asset_keys.join(' ')} ${m.kind} ${m.check_kind ?? ''} ${m.source_project ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  // Undefined (the default) leaves the backend's failing-first ordering
  // alone; clicking a header overrides it until cleared by clicking back
  // to asc on the same column twice, matching every other sortable table.
  const STATUS_SORT_RANK: Record<Status, number> = { failing: 0, warn: 1, passing: 2, never_run: 3 };
  const sorted = useMemo(() => {
    if (!sortColumn) return filtered;
    const dir = sortDirection === 'asc' ? 1 : -1;
    const arr = filtered.slice();
    arr.sort((a, b) => {
      let cmp = 0;
      switch (sortColumn) {
        case 'label': cmp = a.label.localeCompare(b.label); break;
        case 'kind': cmp = KIND_META[a.kind].label.localeCompare(KIND_META[b.kind].label); break;
        case 'status': cmp = STATUS_SORT_RANK[bucket(a)] - STATUS_SORT_RANK[bucket(b)]; break;
        case 'source': cmp = (a.source_project ?? '').localeCompare(b.source_project ?? ''); break;
      }
      return cmp * dir;
    });
    return arr;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, sortColumn, sortDirection]);

  const groupByLocation = isCloud && groupByLocationPref && locationFilter === 'all' && locationOptions.length > 1;
  const rowGroups: Array<{ location: string | null; rows: Monitor[] }> = groupByLocation
    ? locationOptions
        .map((loc) => ({ location: loc, rows: sorted.filter((m) => m.code_location === loc) }))
        .filter((g) => g.rows.length > 0)
    : [{ location: null, rows: sorted }];

  usePageActions('Monitors', 'monitors', [
    { id: 'refresh', label: 'Refresh', accelerator: 'CmdOrCtrl+R', handler: refresh },
    ...(isCloud ? [] : [{ id: 'watch', label: 'Watch a Database…', handler: () => setShowWatch(true) }]),
    { id: 'generate', label: 'Generate with AI…', handler: () => setShowGenerate(true) },
    { id: 'new', label: 'New Monitor…', accelerator: 'CmdOrCtrl+Shift+N', handler: () => setShowAddMonitor(true) },
    ...(isCloud ? [] : [{ id: 'publish-site', label: 'Publish the monitor page…', handler: () => setShowPublishSite(true) }]),
  ]);

  if (!currentProject) {
    return <div className="p-8 text-center text-sm text-gray-500">Open a project first.</div>;
  }

  // Full-page detail — swallows the list when a monitor is selected.
  // Sifflet-style: click a row → dedicated page with tabs, chart,
  // blast radius. Back button returns to the index.
  if (selected) {
    return (
      <MonitorDetailPage
        monitor={selected}
        projectId={currentProject.id}
        isDagsterPlus={!!(currentProject as any)?.is_dagster_plus}
        onBack={() => setSelected(null)}
        onOpenFile={onOpenFile}
        onOpenRun={onOpenRun}
        onOpenAsset={onOpenAsset}
        onDeleted={() => { setSelected(null); refresh(); if (currentProject) void loadProject(currentProject.id); }}
      />
    );
  }

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden bg-gray-50">
      <PageHeader title="Monitors" about="Every check on your data, in one place.">
          <RefreshButton onClick={refresh} busy={loading} />
          {!isCloud && <button
            onClick={() => setShowPublishSite(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50"
            title="Build and host a live monitoring site for these assets"
          >
            <Globe className="w-4 h-4" /> Publish site
          </button>}
          <button
            onClick={() => setShowGenerate(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-white rounded-md bg-gradient-to-br from-indigo-500 to-violet-500 hover:from-indigo-600 hover:to-violet-600"
            title="Ask Claude to propose monitors for an asset"
          >
            <Sparkles className="w-4 h-4" /> Generate with AI
          </button>
          {!isCloud && (
            <button
              onClick={() => setShowWatch(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50 whitespace-nowrap"
              title="Check tables in a database, even ones nothing in this project makes"
            >
              <Database className="w-4 h-4" /> Watch a database
            </button>
          )}
          <button
            onClick={() => setShowAddMonitor(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md"
          >
            <ShieldCheck className="w-4 h-4" /> New monitor
          </button>
      </PageHeader>
      {!isCloud && (
        <AiAssistantPanel
          key={currentProject.id}
          subtitle="How your checks are doing, and what isn't checked yet."
          suggestions={["What's failing this week?", 'Which assets have no monitors?', 'What should I add next?', 'Any monitors trending badly?']}
          fetchInsights={async () => {
            const r = await projectsApi.monitorFleetInsights(currentProject.id);
            return { summary: r.summary, insights: r.insights.map((i) => ({ ...i, refs: [...i.monitor_ids, ...i.asset_keys] })) };
          }}
          ask={(q, h) => projectsApi.askMonitorFleet(currentProject.id, { question: q, history: h })}
          onOpenRef={(ref) => {
            const m = monitors.find((x) => x.id === ref);
            if (m) setSelected(m); else onOpenAsset?.(ref);
          }}
          refLabel={(ref) => (monitors.some((m) => m.id === ref) ? ref.split('.').slice(-2).join('.') : ref)}
        />
      )}

      {loading && !data && (
        <div className="p-8 text-center text-sm text-gray-500 flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading monitors…
        </div>
      )}
      {error && (
        <div className="mx-8 mt-4 p-3 bg-rose-50 border border-rose-200 rounded text-sm text-rose-800">{error}</div>
      )}

      {data && (
        <div className="px-8 py-6 space-y-4 min-w-0">
          {/* KPI band */}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
            <Kpi label="Monitors" value={stats.total ?? 0} icon={ShieldCheck} tone="neutral" hint={stats.dbt_tests ? `${stats.dbt_tests} from dbt` : undefined} />
            <Kpi label="Passed" value={stats.passing ?? 0} icon={CheckCircle2} tone="success" hint={stats.total ? `${Math.round(((stats.passing ?? 0) / stats.total) * 100)}%` : undefined} />
            <Kpi label="Needs a look" value={stats.failing ?? 0} icon={XCircle} tone={(stats.failing ?? 0) > 0 ? 'error' : 'neutral'} />
            <Kpi label="Warning" value={stats.warn ?? 0} icon={AlertTriangle} tone={(stats.warn ?? 0) > 0 ? 'warning' : 'neutral'} />
            <Kpi label="Not run yet" value={stats.never_run ?? 0} icon={Clock} tone="neutral" />
          </div>

          {/* Alerts strip — failures right now */}
          {failing.length > 0 && (
            <div className="px-4 py-2.5 bg-rose-50 border border-rose-200 rounded-md flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-rose-600 flex-shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-rose-900">
                  {failing.length} {failing.length === 1 ? 'monitor needs' : 'monitors need'} a look
                </div>
                <div className="text-xs text-rose-700 truncate">
                  {failing.slice(0, 6).map((f) => `${f.target_asset_keys[0] ? `${stepTitle(f.target_asset_keys[0])}: ` : ''}${f.description && f.description.length < 90 ? f.description : checkName(f)}`).join(' · ')}
                  {failing.length > 6 && ` +${failing.length - 6} more`}
                </div>
              </div>
              <button
                onClick={() => { setStatusFilter('failing'); }}
                className="text-xs font-medium text-rose-700 hover:text-rose-900 flex-shrink-0"
              >
                Show them →
              </button>
            </div>
          )}

          {/* Coverage gaps -- assets with zero monitors. Bulk Auto
              Coverage entry point lives here. */}
          <CoverageGapsSection monitors={monitors} onAdded={refresh} />

          {/* Filter bar */}
          <div className="bg-white border border-gray-200 rounded-lg px-3 py-2 flex items-center gap-2 flex-wrap">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2 top-1/2 -translate-y-1/2" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by name, table, kind…"
                className="w-full pl-7 pr-2 py-1.5 text-xs border border-gray-300 rounded" />
            </div>
            <FilterPill label="Status" value={statusFilter} onChange={(v) => setStatusFilter(v as any)}
              options={[
                { value: 'all', label: 'All statuses' },
                { value: 'failing', label: 'Needs a look' },
                { value: 'warn', label: 'Warning' },
                { value: 'passing', label: 'Passed' },
                { value: 'never_run', label: 'Not run yet' },
              ]}
            />
            <FilterPill label="Kind" value={kindFilter} onChange={(v) => setKindFilter(v as any)}
              options={[
                { value: 'all', label: 'All kinds' },
                { value: 'dbt_test', label: 'dbt tests' },
                { value: 'asset_check', label: 'Part of a step' },
                { value: 'enhanced_check', label: 'Added in Designer' },
              ]}
            />
            <FilterPill label="Asset" value={assetFilter} onChange={setAssetFilter}
              options={[
                { value: 'all', label: 'All tables and files' },
                ...targets.map((t) => ({ value: t, label: stepTitle(t) })),
              ]}
            />
            {locationOptions.length > 1 && (
              <FilterPill label="Location" value={locationFilter} onChange={setLocationFilter}
                options={[
                  { value: 'all', label: 'All code locations' },
                  ...locationOptions.map((l) => ({ value: l, label: l })),
                ]}
              />
            )}
            {locationOptions.length > 1 && (
              <GroupByLocationToggle value={groupByLocationPref} onChange={setGroupByLocationPref} />
            )}
            <span className="text-[11px] text-gray-500 ml-auto">{filtered.length} / {monitors.length}</span>
          </div>

          {/* Table -- allow horizontal scroll if the viewport can't fit
              every column (monitor id / target list can get long) so
              the Trend sparkline never spills off-screen. */}
          <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
            {filtered.length === 0 ? (
              <div className="p-10 text-center">
                <ShieldCheck className="w-8 h-8 text-gray-300 mx-auto mb-3" />
                <p className="text-sm text-gray-700 font-medium">
                  {monitors.length === 0 ? "No monitors defined yet in this project." : "No monitors match the current filters."}
                </p>
                {monitors.length === 0 && (
                  <>
                    <p className="text-xs text-gray-500 mt-1 max-w-md mx-auto mb-4">
                      Get told when data is late, missing or wrong: in a step of this project, or in any database you can connect to.
                    </p>
                    {!isCloud && (
                      <button
                        onClick={() => setShowWatch(true)}
                        className="mr-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50"
                      >
                        <Database className="w-4 h-4" /> Watch a database
                      </button>
                    )}
                    <button
                      onClick={() => setShowAddMonitor(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md"
                    >
                      <ShieldCheck className="w-4 h-4" /> New monitor
                    </button>
                  </>
                )}
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead className="bg-gray-50 border-b border-gray-100">
                  <tr>
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700 w-8"></th>
                    <SortableTh label="Monitor" col="label" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Target</th>
                    <SortableTh label="Kind" col="kind" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                    <SortableTh label="Status" col="status" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Trend</th>
                    <SortableTh label="Source" col="source" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                  </tr>
                </thead>
                <tbody>
                  {rowGroups.map((group) => (
                    <MonitorRowGroup key={group.location ?? '__flat__'} group={group} trendsState={trendsState} onSelect={setSelected} />
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* Drawer */}
      {selected && (
        <MonitorDrawer monitor={selected} onClose={() => setSelected(null)} onOpenFile={onOpenFile} />
      )}

      {/* Add-monitor wizard */}
      {showAddMonitor && <AddMonitorDialog
        open
        onOpenChange={setShowAddMonitor}
        projectId={currentProject.id}
        onSaved={refresh}
      />}

      {showWatch && <WatchDatabaseDialog projectId={currentProject.id} onClose={() => setShowWatch(false)} onSaved={refresh} />}

      <PublishMonitorSiteDialog
        open={showPublishSite}
        onOpenChange={setShowPublishSite}
        projectId={currentProject.id}
      />

      {/* Generate with AI */}
      <GenerateMonitorsDialog
        open={showGenerate}
        onOpenChange={setShowGenerate}
        projectId={currentProject.id}
        onGenerated={refresh}
      />
    </div>
  );
}

function MonitorRowGroup({ group, trendsState, onSelect }: { group: { location: string | null; rows: Monitor[] }; trendsState: 'ready' | 'loading' | 'failed'; onSelect: (m: Monitor) => void }) {
  const { currentProject } = useProjectStore();
  // Technology kinds (snowflake, dbt, python, ...) of each asset in the graph, so a monitor row can show what it watches.
  const kindsByAsset = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const n of currentProject?.graph?.nodes || []) {
      if (n.node_kind !== 'asset') continue;
      const d = n.data as any;
      const kinds = Array.isArray(d.kinds) ? (d.kinds as string[]) : [];
      if (kinds.length) m.set((d.asset_key as string) || n.id, kinds);
    }
    return m;
  }, [currentProject]);
  return (
    <>
      {group.location && (
        <tr className="bg-gray-50">
          <td colSpan={7} className="px-4 py-1.5 text-[11px] font-semibold text-gray-600">
            {group.location} <span className="font-normal text-gray-400">({group.rows.length})</span>
          </td>
        </tr>
      )}
      {group.rows.map((m) => {
                    const Kind = KIND_META[m.kind];
                    const b = bucket(m);
                    return (
                      <tr
                        key={m.id}
                        className="border-b border-gray-50 last:border-0 hover:bg-gray-50/50 cursor-pointer"
                        onClick={() => onSelect(m)}
                      >
                        <td className="px-4 py-2.5">
                          <StatusIcon status={b} />
                        </td>
                        <td className="px-2 py-2.5 max-w-[280px]">
                          <div className="text-xs font-medium text-gray-900 truncate" title={m.label}>{checkName(m)}</div>
                          {m.description && (
                            <div className="text-[11px] text-gray-500 truncate" title={m.description}>{m.description}</div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          {m.target_asset_keys.length === 0 ? (
                            <span className="italic text-gray-400">—</span>
                          ) : (
                            <div className="flex flex-wrap gap-1">
                              {m.target_asset_keys.slice(0, 2).map((t) => (
                                <span key={t} className="px-1.5 py-0.5 text-[10px] rounded bg-gray-100 text-gray-700 truncate max-w-[180px]" title={t}>
                                  {stepTitle(t)}
                                </span>
                              ))}
                              {m.target_asset_keys.length > 2 && (
                                <span className="text-[10px] text-gray-500 self-center">+{m.target_asset_keys.length - 2}</span>
                              )}
                            </div>
                          )}
                          {(() => {
                            const kinds = Array.from(new Set(m.target_asset_keys.flatMap((t) => shownKinds(kindsByAsset.get(t), resolveSimpleMode())))).slice(0, 4);
                            return kinds.length > 0 ? (
                              <div className="mt-1 flex flex-wrap gap-1">
                                {kinds.map((k) => (
                                  <span key={k} className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-[10px] font-mono">{k}</span>
                                ))}
                              </div>
                            ) : null;
                          })()}
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded border whitespace-nowrap ${Kind.tone}`}>
                            <Kind.icon className="w-3 h-3 flex-shrink-0" />
                            {m.check_kind ? checkKind(m.check_kind) : Kind.label}
                          </span>
                        </td>
                        <td className="px-4 py-2.5">
                          <StatusPill monitor={m} />
                        </td>
                        <td className="px-4 py-2.5 w-[170px] max-w-[170px]">
                          <div className="overflow-hidden">
                            {trendsState !== 'ready' && !m.recent_statuses?.length
                              ? <span className="text-[10px] text-gray-400">{trendsState === 'loading' ? 'Loading…' : "Couldn't be loaded"}</span>
                              : <RowSparkline statuses={m.recent_statuses ?? []} times={m.recent_times ?? []} />}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-xs text-gray-600 truncate max-w-[200px]" title={m.source_project ?? ''}>
                          {m.source_project ?? <span className="italic text-gray-400">—</span>}
                          {m.source_location && !resolveSimpleMode() && (
                            <div className="text-[10px] text-gray-400 font-mono truncate">{m.source_location}</div>
                          )}
                        </td>
                      </tr>
                    );
      })}
    </>
  );
}

function Kpi({ label, value, hint, icon: Icon, tone }: { label: string; value: number; hint?: string; icon: any; tone: 'neutral' | 'success' | 'warning' | 'error' }) {
  const toneClasses = {
    neutral: 'text-gray-500 bg-gray-100',
    success: 'text-emerald-600 bg-emerald-50',
    warning: 'text-amber-600 bg-amber-50',
    error:   'text-rose-600 bg-rose-50',
  }[tone];
  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4 flex items-start gap-3">
      <div className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${toneClasses}`}>
        <Icon className="w-5 h-5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-gray-500 uppercase tracking-wider font-medium">{label}</div>
        <div className="flex items-baseline gap-1.5 mt-0.5">
          <div className="text-2xl font-semibold text-gray-900 tabular-nums">{value.toLocaleString()}</div>
          {hint && <div className="text-xs text-gray-500 truncate">{hint}</div>}
        </div>
      </div>
    </div>
  );
}

function StatusIcon({ status }: { status: Status }) {
  if (status === 'passing') return <CheckCircle2 className="w-4 h-4 text-emerald-500" />;
  if (status === 'failing') return <XCircle className="w-4 h-4 text-rose-500" />;
  if (status === 'warn')    return <AlertTriangle className="w-4 h-4 text-amber-500" />;
  return <Clock className="w-4 h-4 text-gray-300" />;
}

function StatusPill({ monitor }: { monitor: Monitor }) {
  const s = monitor.last_status;
  if (!s) return <span className="text-[11px] text-gray-400 italic">Not run yet</span>;
  const b = bucket(monitor);
  const tone = b === 'passing' ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : b === 'failing' ? 'bg-rose-50 text-rose-700 border-rose-200'
    : b === 'warn' ? 'bg-amber-50 text-amber-700 border-amber-200'
    : 'bg-gray-100 text-gray-700 border-gray-200';
  return (
    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded border whitespace-nowrap ${tone}`}>
      <StatusIcon status={b} />
      {checkWord(s)}
      {monitor.last_run_failures != null && monitor.last_run_failures > 0 && (
        <span className="text-[10px] font-medium">· {monitor.last_run_failures.toLocaleString()} {monitor.last_run_failures === 1 ? 'row' : 'rows'}</span>
      )}
    </span>
  );
}

function FilterPill<T extends string>({ label, value, onChange, options }: {
  label: string; value: T; onChange: (v: T) => void;
  options: Array<{ value: T; label: string }>;
}) {
  return (
    <div className="relative">
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className="pl-2 pr-6 py-1 text-xs border border-gray-300 rounded bg-white appearance-none"
        aria-label={label}
      >
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <ChevronDown className="w-3 h-3 text-gray-400 absolute right-1 top-1/2 -translate-y-1/2 pointer-events-none" />
    </div>
  );
}

function MonitorDrawer({ monitor, onClose, onOpenFile }: { monitor: Monitor; onClose: () => void; onOpenFile?: (path: string) => void }) {
  const { currentProject } = useProjectStore();
  const b = bucket(monitor);
  const Kind = KIND_META[monitor.kind];
  const [history, setHistory] = useState<Awaited<ReturnType<typeof projectsApi.getMonitorHistory>> | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [selectedMetric, setSelectedMetric] = useState<string | null>(null);
  useEscape(onClose);

  useEffect(() => {
    if (!currentProject) return;
    let cancelled = false;
    setHistoryLoading(true);
    projectsApi.getMonitorHistory(currentProject.id, monitor.id, 200)
      .then((r) => { if (!cancelled) { setHistory(r); setHistoryLoading(false); } })
      .catch(() => { if (!cancelled) setHistoryLoading(false); });
    return () => { cancelled = true; };
  }, [currentProject?.id, monitor.id]);
  return (
    <div className="fixed inset-0 z-50 flex" onClick={onClose}>
      <div className="flex-1 bg-black/30" />
      <div
        className="w-[440px] max-w-full bg-white h-full shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-gray-200 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <Kind.icon className="w-4 h-4 text-gray-500 flex-shrink-0" />
              <h3 className="text-sm font-semibold text-gray-900 truncate">{monitor.label}</h3>
            </div>
            <p className="text-[11px] text-gray-500 font-mono truncate mt-0.5" title={monitor.id}>{monitor.id}</p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded" aria-label="Close">
            <X className="w-4 h-4 text-gray-500" />
          </button>
        </div>
        <div className="p-4 space-y-4 overflow-y-auto flex-1">
          <div className="grid grid-cols-2 gap-2 text-xs">
            <Fact label="Kind" value={Kind.label} />
            <Fact label="Check" value={monitor.check_kind ? checkKind(monitor.check_kind) : '—'} />
            <Fact label="Severity" value={monitor.severity} />
            <Fact label="Source" value={monitor.source_project ?? '—'} mono />
          </div>

          {/* History + numeric metric chart */}
          <section>
            <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 flex items-center justify-between">
              <span>History{history && history.events.length > 0 ? ` (${history.events.length})` : ''}</span>
              {historyLoading && <Loader2 className="w-3 h-3 animate-spin text-gray-400" />}
            </h4>
            {!historyLoading && history && history.events.length === 0 && (
              <p className="text-[11px] text-gray-500 italic">
                No history yet. dbt tests snapshot on each run + on every visit to this page.
                Native asset check history lands in the next step (Dagster event-log integration).
              </p>
            )}
            {(() => {
              if (!history) return null;
              // Prefer the enriched multi-metric list. If empty, fall
              // back to the legacy single series so pre-multi backends
              // still render something.
              const metrics = history.numeric_metrics && history.numeric_metrics.length > 0
                ? history.numeric_metrics
                : (history.numeric_series.length > 1 && history.numeric_label
                    ? [{ label: history.numeric_label, points: history.numeric_series, is_default: true }]
                    : []);
              if (metrics.length === 0) return null;
              const activeLabel = selectedMetric ?? metrics.find((m) => m.is_default)?.label ?? metrics[0].label;
              const active = metrics.find((m) => m.label === activeLabel) ?? metrics[0];
              if (active.points.length < 2) return null;
              return (
                <div className="mt-2 mb-3 p-2 border border-gray-200 rounded bg-white">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-[10px] text-gray-500 flex-1 truncate">
                      {active.label} · last {active.points.length} runs
                    </span>
                    {metrics.length > 1 && (
                      <select
                        value={active.label}
                        onChange={(e) => setSelectedMetric(e.target.value)}
                        className="text-[10px] border border-gray-300 rounded px-1 py-0.5 bg-white"
                        title="Switch metric"
                      >
                        {metrics.map((m) => (
                          <option key={m.label} value={m.label}>{m.label}</option>
                        ))}
                      </select>
                    )}
                  </div>
                  <TimeSeriesChart points={active.points} />
                </div>
              );
            })()}
            {history && history.events.length > 0 && (
              <div className="mt-2 border border-gray-100 rounded overflow-hidden">
                <PassFailStrip events={history.events} />
                <ul className="divide-y divide-gray-50 max-h-72 overflow-y-auto">
                  {history.events.slice().reverse().slice(0, 40).map((e, i) => (
                    <li key={i} className="px-2 py-1.5 flex items-center gap-2 text-[11px]">
                      <HistoryRowIcon status={e.status} />
                      <span className={`font-mono ${statusTextClass(e.status)}`}>{e.status}</span>
                      {e.failures != null && e.failures > 0 && (
                        <span className="text-rose-700 font-medium">{e.failures} failed</span>
                      )}
                      {e.value != null && (
                        <span className="text-gray-600 font-mono">{formatValue(e.value)} {e.value_label ?? ''}</span>
                      )}
                      <span className="ml-auto text-gray-400 tabular-nums">
                        {new Date(e.ts).toLocaleString()}
                        {e.duration_ms != null && ` · ${(e.duration_ms / 1000).toFixed(1)}s`}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section>
            <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Last run</h4>
            <div className="p-3 border border-gray-200 rounded">
              <div className="flex items-center gap-2 mb-1">
                <StatusIcon status={b} />
                <span className="text-sm font-medium text-gray-900">{checkWord(monitor.last_status)}</span>
                {monitor.duration_ms != null && (
                  <span className="text-[11px] text-gray-500 ml-auto">{(monitor.duration_ms / 1000).toFixed(1)}s</span>
                )}
              </div>
              {monitor.last_run_at && <div className="text-[11px] text-gray-500 mb-1">{new Date(monitor.last_run_at).toLocaleString()}</div>}
              {monitor.last_run_failures != null && monitor.last_run_failures > 0 && (
                <div className="text-[11px] text-rose-700 font-medium mb-1">{monitor.last_run_failures} row{monitor.last_run_failures === 1 ? '' : 's'} failed</div>
              )}
              {monitor.last_run_message && (
                <pre className="text-[11px] font-mono bg-gray-50 border border-gray-100 rounded p-2 mt-1 whitespace-pre-wrap overflow-x-auto">
                  {monitor.last_run_message}
                </pre>
              )}
              {!monitor.last_status && (
                <p className="text-[11px] text-gray-500 italic">Run this monitor to populate its status.</p>
              )}
            </div>
          </section>

          {monitor.target_asset_keys.length > 0 && (
            <section>
              <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Watches</h4>
              <div className="flex flex-wrap gap-1">
                {monitor.target_asset_keys.map((t) => (
                  <span key={t} className="px-1.5 py-0.5 text-[10px] rounded bg-blue-50 border border-blue-200 text-blue-700 font-mono">
                    {t}
                  </span>
                ))}
              </div>
            </section>
          )}

          {monitor.description && (
            <section>
              <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Description</h4>
              <p className="text-xs text-gray-700 whitespace-pre-wrap">{monitor.description}</p>
            </section>
          )}

          {monitor.tags.length > 0 && (
            <section>
              <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Tags</h4>
              <div className="flex flex-wrap gap-1">
                {monitor.tags.map((t) => (
                  <span key={t} className="px-1.5 py-0.5 text-[10px] rounded bg-gray-100 text-gray-700 font-mono">#{t}</span>
                ))}
              </div>
            </section>
          )}

          {monitor.source_location && (
            <section>
              <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Defined in</h4>
              <button
                onClick={() => onOpenFile?.(monitor.source_location!)}
                className="text-xs font-mono text-blue-600 hover:text-blue-800 hover:underline break-all inline-flex items-center gap-1"
              >
                <FileText className="w-3 h-3" />
                {monitor.source_location}
              </button>
            </section>
          )}

          <section className="pt-2 border-t border-gray-100">
            <p className="text-[11px] text-gray-500 italic">
              Run / edit / schedule support lands next — for now this is a read-only unified view of every check in the project.
            </p>
          </section>
        </div>

        <div className="px-4 py-3 border-t border-gray-200 flex items-center gap-2 flex-shrink-0">
          <button
            disabled
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-primary text-primary-foreground rounded disabled:opacity-40"
            title="Run-now support coming in the next step"
          >
            <Play className="w-3 h-3" />
            Run now
          </button>
          {monitor.source_location && (
            <button
              onClick={() => onOpenFile?.(monitor.source_location!)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
            >
              <FileText className="w-3 h-3" /> Open source
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Bare SVG line chart for numeric monitor metrics. No dep on
 * recharts / d3 — small enough to hand-roll cleanly, and matches
 * the aesthetic of the sparklines we use elsewhere.
 */
function TimeSeriesChart({ points }: { points: Array<{ ts: string; value: number }> }) {
  const width = 380;
  const height = 90;
  const paddingX = 6;
  const paddingY = 8;
  const values = points.map((p) => p.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const stepX = (width - 2 * paddingX) / Math.max(1, points.length - 1);
  const y = (v: number) => paddingY + (1 - (v - min) / range) * (height - 2 * paddingY);
  const x = (i: number) => paddingX + i * stepX;
  const pathD = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${x(i)} ${y(p.value)}`).join(' ');
  const areaD = `${pathD} L ${x(points.length - 1)} ${height - paddingY} L ${x(0)} ${height - paddingY} Z`;
  const last = points[points.length - 1];
  return (
    <div>
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-auto">
        <defs>
          <linearGradient id="mon-chart-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="rgb(99, 102, 241)" stopOpacity="0.25" />
            <stop offset="100%" stopColor="rgb(99, 102, 241)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={areaD} fill="url(#mon-chart-fill)" />
        <path d={pathD} fill="none" stroke="rgb(99, 102, 241)" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
        {points.map((p, i) => (
          <circle key={i} cx={x(i)} cy={y(p.value)} r={1.5} fill="rgb(99, 102, 241)" />
        ))}
      </svg>
      <div className="flex items-baseline justify-between text-[10px] text-gray-500 mt-1">
        <span>min {formatValue(min)}</span>
        <span className="text-gray-900 font-medium">latest {formatValue(last.value)}</span>
        <span>max {formatValue(max)}</span>
      </div>
    </div>
  );
}

/**
 * Compact pass/fail history strip — one tiny colored square per run,
 * left-to-right in chronological order. Gives users the "did this
 * check ever fail" answer at a glance.
 */
function PassFailStrip({ events }: { events: Array<{ status: string }> }) {
  const slots = events.slice(-60); // cap so it fits
  return (
    <div className="flex items-center gap-0.5 px-2 py-1.5 bg-gray-50 border-b border-gray-100">
      {slots.map((e, i) => {
        const c = classifyStatus(e.status);
        const tone = c === 'success' ? 'bg-emerald-500'
          : c === 'failure' ? 'bg-rose-500'
          : c === 'warning' ? 'bg-amber-500'
          : c === 'skipped' ? 'bg-slate-400'
          : 'bg-gray-300';
        return (
          <span
            key={i}
            className={`inline-block ${tone} rounded-sm`}
            style={{ width: 6, height: 12 }}
            title={e.status}
          />
        );
      })}
      {slots.length === 0 && (
        <span className="text-[10px] text-gray-400 italic">no runs yet</span>
      )}
    </div>
  );
}

/**
 * Tiny per-row sparkline — 20 squares of pass/fail from the recent
 * history. Right-most is the newest. Empty state renders muted dashes
 * so the column doesn't collapse.
 */
const SPARK_SLOTS = 20;

function RowSparkline({ statuses, times = [] }: { statuses: string[]; times?: string[] }) {
  const recent = statuses.slice(-SPARK_SLOTS);
  if (recent.length === 0) {
    return <span className="text-[10px] text-gray-300 italic">Not run yet</span>;
  }
  const when = times.length === statuses.length ? times.slice(-SPARK_SLOTS) : [];
  const classes = recent.map(classifyStatus);
  const empty = SPARK_SLOTS - recent.length;
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-end gap-[1.5px]" style={{ height: 14 }}>
        {Array.from({ length: empty }).map((_, i) => (
          <span key={`e${i}`} className="inline-block rounded-sm bg-gray-100" style={{ width: 3, height: 4 }} />
        ))}
        {recent.map((s, i) => {
          const c = classes[i];
          const tone = c === 'success' ? 'bg-emerald-500'
            : c === 'failure' ? 'bg-rose-500'
            : c === 'warning' ? 'bg-amber-500'
            : c === 'skipped' ? 'bg-slate-400'
            : 'bg-gray-300';
          // Problems stand out: failures and warnings are the tall bars.
          const height = c === 'failure' ? 14 : c === 'warning' ? 11 : 8;
          const at = when[i] ? new Date(when[i]).toLocaleString() : null;
          return (
            <span
              key={i}
              className={`inline-block ${tone} rounded-sm`}
              style={{ width: 3, height }}
              title={`${at ? `${at} — ` : ''}${checkWord(s)}`}
            />
          );
        })}
      </div>
      <span className="text-[10px] text-gray-500 whitespace-nowrap">
        {passedOf(classes)}{when.length > 0 && ` · ${formatRelative(when[when.length - 1])}`}
      </span>
    </div>
  );
}

function HistoryRowIcon({ status }: { status: string }) {
  const c = classifyStatus(status);
  if (c === 'success') return <CheckCircle2 className="w-3 h-3 text-emerald-500 flex-shrink-0" />;
  if (c === 'failure') return <XCircle className="w-3 h-3 text-rose-500 flex-shrink-0" />;
  if (c === 'warning') return <AlertTriangle className="w-3 h-3 text-amber-500 flex-shrink-0" />;
  if (c === 'skipped') return <Clock className="w-3 h-3 text-slate-400 flex-shrink-0" />;
  return <Clock className="w-3 h-3 text-gray-300 flex-shrink-0" />;
}

function formatValue(v: number): string {
  if (Number.isInteger(v)) return v.toLocaleString();
  if (Math.abs(v) < 0.01) return v.toExponential(2);
  return v.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

function Fact({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[10px] uppercase tracking-wider text-gray-500">{label}</span>
      <span className={`text-gray-800 ${mono ? 'font-mono' : ''} break-all`}>{value}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Coverage gaps section — assets in the project with zero monitors, plus
// a bulk Auto Coverage flow. Users can multi-select assets and get a
// per-asset review of suggested checks before applying.
// ---------------------------------------------------------------------------

interface UncoveredAsset {
  asset_key: string;
  group_name: string | null;
  kinds: string[];
  has_schedule: boolean;
}

function CoverageGapsSection({ monitors, onAdded }: { monitors: Monitor[]; onAdded: () => void }) {
  const { currentProject } = useProjectStore();
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [singleAssetKey, setSingleAssetKey] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);

  // Every asset key that already has a monitor attached (as target).
  const coveredKeys = useMemo(() => {
    const s = new Set<string>();
    for (const m of monitors) for (const k of m.target_asset_keys || []) s.add(k);
    return s;
  }, [monitors]);

  // Uncovered = assets in the graph that neither have a monitor nor
  // are external/connection stubs. Rank by "importance heuristic":
  // has downstream consumers first, then has a schedule, then rest.
  const uncovered = useMemo<UncoveredAsset[]>(() => {
    if (!currentProject) return [];
    const nodes = currentProject.graph?.nodes || [];
    const list: UncoveredAsset[] = [];
    for (const n of nodes) {
      if (n.node_kind !== 'asset') continue;
      const d = n.data as any;
      if (d.is_external || d.is_connection) continue;
      const key = (d.asset_key as string) || n.id;
      if (coveredKeys.has(key)) continue;
      list.push({
        asset_key: key,
        group_name: d.group_name || null,
        kinds: Array.isArray(d.kinds) ? d.kinds : [],
        has_schedule: Array.isArray(d.schedules) && d.schedules.length > 0,
      });
    }
    // Rank: schedule first, then alphabetical for determinism.
    list.sort((a, b) => {
      if (a.has_schedule !== b.has_schedule) return a.has_schedule ? -1 : 1;
      return a.asset_key.localeCompare(b.asset_key);
    });
    return list;
  }, [currentProject, coveredKeys]);

  if (uncovered.length === 0) {
    // Nothing to praise in a project without any data yet.
    if (!coveredKeys.size) return null;
    return (
      <div className="px-4 py-2.5 bg-emerald-50 border border-emerald-200 rounded-md flex items-center gap-3">
        <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0" />
        <div className="text-sm font-medium text-emerald-900">
          Everything in this project has at least one monitor.
        </div>
      </div>
    );
  }

  const few = coveredKeys.size ? 3 : 8; // the checks there are come first
  const visibleUncovered = expanded ? uncovered : uncovered.slice(0, few);
  const allSelected = visibleUncovered.length > 0 && visibleUncovered.every((u) => selected.has(u.asset_key));

  const toggle = (k: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(k)) next.delete(k); else next.add(k);
    return next;
  });
  const toggleAllVisible = () => {
    if (allSelected) {
      setSelected((prev) => {
        const next = new Set(prev);
        for (const u of visibleUncovered) next.delete(u.asset_key);
        return next;
      });
    } else {
      setSelected((prev) => {
        const next = new Set(prev);
        for (const u of visibleUncovered) next.add(u.asset_key);
        return next;
      });
    }
  };

  return (
    <div className="bg-white border border-amber-200 rounded-lg overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-amber-100 px-4 py-2.5 bg-amber-50/50">
        <div className="flex items-center gap-2 min-w-0">
          <Zap className="w-4 h-4 text-amber-600" />
          <div className="text-sm font-semibold text-amber-900">
            Not checked yet
            <span className="ml-1.5 text-xs font-normal text-amber-700">
              ({uncovered.length} <Plain text={uncovered.length === 1 ? 'asset' : 'assets'} />)
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {selected.size > 0 && (
            <button
              onClick={() => setBulkOpen(true)}
              className="inline-flex items-center gap-1 px-3 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded"
              title="See which checks would suit these, and pick the ones to add"
            >
              <Zap className="w-3 h-3" />
              Suggest checks for {selected.size}
            </button>
          )}
          <button
            onClick={() => setExpanded(!expanded)}
            className="text-xs font-medium text-amber-700 hover:text-amber-900"
          >
            {expanded ? 'Show fewer' : uncovered.length > few ? `Show all ${uncovered.length}` : ''}
          </button>
        </div>
      </div>

      <table className="w-full text-sm">
        <thead className="bg-white border-b border-gray-100">
          <tr>
            <th className="w-8 px-3 py-1.5">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={toggleAllVisible}
                title="Toggle all visible"
                className="w-3.5 h-3.5"
              />
            </th>
            <th className="text-left px-3 py-1.5 text-[10px] font-medium text-gray-600"><Plain text="Asset" /></th>
            <th className="text-left px-3 py-1.5 text-[10px] font-medium text-gray-600">Group</th>
            <th className="text-left px-3 py-1.5 text-[10px] font-medium text-gray-600">Made with</th>
            <th className="text-left px-3 py-1.5 text-[10px] font-medium text-gray-600">Schedule</th>
            <th className="w-32 px-3 py-1.5"></th>
          </tr>
        </thead>
        <tbody>
          {visibleUncovered.map((u) => (
            <tr key={u.asset_key} className="border-b border-gray-50 last:border-0 hover:bg-amber-50/30">
              <td className="px-3 py-1.5">
                <input
                  type="checkbox"
                  checked={selected.has(u.asset_key)}
                  onChange={() => toggle(u.asset_key)}
                  className="w-3.5 h-3.5"
                />
              </td>
              <td className="px-3 py-1.5 text-xs text-gray-900 truncate" title={u.asset_key}>{stepTitle(u.asset_key)}</td>
              <td className="px-3 py-1.5 text-xs text-gray-700">{groupTitle(u.group_name || '') || '—'}</td>
              <td className="px-3 py-1.5 text-xs">
                <div className="flex flex-wrap gap-1">
                  {shownKinds(u.kinds, resolveSimpleMode()).slice(0, 3).map((k) => (
                    <span key={k} className="px-1.5 py-0.5 rounded bg-indigo-50 border border-indigo-200 text-indigo-700 text-[10px] font-mono">{k}</span>
                  ))}
                </div>
              </td>
              <td className="px-3 py-1.5 text-[10px]">
                {u.has_schedule && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 border border-blue-200 text-blue-700">
                    <Clock className="w-2.5 h-2.5" />has schedule
                  </span>
                )}
              </td>
              <td className="px-3 py-1.5 text-right">
                <button
                  onClick={() => setSingleAssetKey(u.asset_key)}
                  className="inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[10px] font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
                >
                  <Zap className="w-3 h-3" /> Suggest checks
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {singleAssetKey && (
        <AutoCoverageModal
          assetKey={singleAssetKey}
          onClose={() => setSingleAssetKey(null)}
          onAdded={onAdded}
        />
      )}
      {bulkOpen && (
        <BulkAutoCoverageModal
          assetKeys={Array.from(selected)}
          onAdded={onAdded}
          onClose={() => {
            setBulkOpen(false);
            setSelected(new Set());
          }}
        />
      )}
    </div>
  );
}

/**
 * Bulk Auto Coverage flow -- fetches per-asset suggestions in one call,
 * lets the user opt-in per suggestion (grouped by asset), then applies
 * the whole batch through /coverage-apply-bulk. Same modal shape as the
 * single-asset version but with a per-asset accordion.
 */
function BulkAutoCoverageModal({ assetKeys, onClose, onAdded }: { assetKeys: string[]; onClose: () => void; onAdded: () => void }) {
  const { currentProject, loadProject } = useProjectStore();
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [perAsset, setPerAsset] = useState<Array<{ asset_key: string; suggestions: any[] }>>([]);
  const [selected, setSelected] = useState<Record<string, Set<string>>>({}); // asset_key -> set of suggestion names
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!currentProject || assetKeys.length === 0) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    assetsApi.coverageSuggestBulk(currentProject.id, assetKeys).then((r) => {
      if (cancelled) return;
      setPerAsset(r.per_asset || []);
      // Pre-select high-confidence per asset.
      const init: Record<string, Set<string>> = {};
      for (const a of r.per_asset || []) {
        init[a.asset_key] = new Set(a.suggestions.filter((s: any) => s.confidence === 'high').map((s: any) => s.name));
      }
      setSelected(init);
      setLoading(false);
    }).catch((e) => {
      if (cancelled) return;
      setError(e?.response?.data?.detail || e?.message || 'Failed to load suggestions.');
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [currentProject?.id, assetKeys.join('|')]);

  const close = () => { if (!applying) onClose(); };
  useEscape(close);
  const totalSelected = Object.values(selected).reduce((n, s) => n + s.size, 0);
  const totalSuggestions = perAsset.reduce((n, a) => n + a.suggestions.length, 0);

  const toggle = (assetKey: string, name: string) => {
    setSelected((prev) => {
      const cur = new Set(prev[assetKey] || []);
      if (cur.has(name)) cur.delete(name); else cur.add(name);
      return { ...prev, [assetKey]: cur };
    });
  };
  const toggleAllForAsset = (assetKey: string) => {
    const a = perAsset.find((x) => x.asset_key === assetKey);
    if (!a) return;
    const cur = selected[assetKey] || new Set();
    if (cur.size === a.suggestions.length) {
      setSelected({ ...selected, [assetKey]: new Set() });
    } else {
      setSelected({ ...selected, [assetKey]: new Set(a.suggestions.map((s: any) => s.name)) });
    }
  };
  const selectAllHighConfidence = () => {
    const next: Record<string, Set<string>> = {};
    for (const a of perAsset) {
      next[a.asset_key] = new Set(a.suggestions.filter((s: any) => s.confidence === 'high').map((s: any) => s.name));
    }
    setSelected(next);
  };
  const selectNone = () => {
    const next: Record<string, Set<string>> = {};
    for (const a of perAsset) next[a.asset_key] = new Set();
    setSelected(next);
  };

  const apply = async () => {
    if (!currentProject || totalSelected === 0) return;
    setApplying(true);
    try {
      const payload = perAsset
        .map((a) => ({
          asset_key: a.asset_key,
          suggestions: a.suggestions.filter((s: any) => (selected[a.asset_key] || new Set()).has(s.name)),
        }))
        .filter((p) => p.suggestions.length > 0);
      const r = await assetsApi.coverageApplyBulk(currentProject.id, payload);
      if (saidAsDraft(r)) { onClose(); return; }
      if (r.applied > 0) notify.success(`Added ${r.applied} check${r.applied === 1 ? '' : 's'} to ${payload.length} ${payload.length === 1 ? 'table or file' : 'tables and files'}.`);
      if (r.failed && r.failed.length > 0) {
        notify.error(`${r.failed.length} check${r.failed.length === 1 ? '' : 's'} couldn't be added.`);
      }
      if (r.applied > 0) await projectsApi.regenerateAssets(currentProject.id, false).catch(() => {});
      await loadProject(currentProject.id);
      onAdded();
      onClose();
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Apply failed.');
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-6" {...pressOutside(close)}>
      <div className="bg-white rounded-lg shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
              <Zap className="w-4 h-4 text-blue-600" />
              Checks for {assetKeys.length === 1 ? stepTitle(assetKeys[0]) : `${assetKeys.length} tables and files`}
            </h2>
            <p className="text-xs text-gray-500 mt-0.5">Pick the ones to add. The recommended ones are ticked already.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400 hover:text-gray-700 rounded"><X className="w-5 h-5" /></button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {loading && (
            <div className="text-center py-8 text-gray-500">
              <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2" />
              <p className="text-sm">Looking at {assetKeys.length === 1 ? 'it' : `${assetKeys.length} tables and files`}…</p>
            </div>
          )}
          {error && <div className="p-3 bg-rose-50 border border-rose-200 rounded text-sm text-rose-800">{error}</div>}
          {!loading && !error && perAsset.length === 0 && (
            <div className="text-center py-8 text-gray-500 text-sm">Nothing to suggest for these.</div>
          )}
          {!loading && !error && perAsset.length > 0 && (
            <>
              <div className="flex items-center justify-between mb-3 text-xs">
                <span className="text-gray-600">{totalSelected} of {totalSuggestions} suggestions selected</span>
                <div className="flex items-center gap-2">
                  <button onClick={selectAllHighConfidence} className="text-blue-700 hover:text-blue-900 font-medium">Recommended only</button>
                  <span className="text-gray-300">|</span>
                  <button onClick={selectNone} className="text-blue-700 hover:text-blue-900 font-medium">None</button>
                </div>
              </div>
              {perAsset.map((a) => {
                const assetSelected = selected[a.asset_key] || new Set();
                if (a.suggestions.length === 0) return null;
                return (
                  <div key={a.asset_key} className="mb-4 border border-gray-200 rounded-lg overflow-hidden">
                    <div className="px-3 py-2 bg-gray-50 border-b border-gray-100 flex items-center justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <div className="text-xs font-medium text-gray-900 truncate" title={a.asset_key}>{stepTitle(a.asset_key)}</div>
                        <div className="text-[10px] text-gray-500 mt-0.5">
                          {assetSelected.size} of {a.suggestions.length} selected
                        </div>
                      </div>
                      <button onClick={() => toggleAllForAsset(a.asset_key)} className="text-[10px] text-blue-700 hover:text-blue-900 font-medium">
                        {assetSelected.size === a.suggestions.length ? 'Uncheck all' : 'Check all'}
                      </button>
                    </div>
                    <div className="p-2 space-y-1">
                      {a.suggestions.map((s: any) => (
                        <label
                          key={s.name}
                          className={`flex items-start gap-2 p-2 rounded border text-xs cursor-pointer transition ${
                            assetSelected.has(s.name) ? 'bg-blue-50/60 border-blue-300' : 'bg-white border-gray-200 hover:border-gray-300'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={assetSelected.has(s.name)}
                            onChange={() => toggle(a.asset_key, s.name)}
                            className="mt-0.5"
                          />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-medium text-gray-900">{s.description}</span>
                              {s.confidence === 'high' && (
                                <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200">
                                  recommended
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-gray-500 mt-0.5">{s.rationale}</div>
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>
                );
              })}
            </>
          )}
        </div>

        <div className="px-5 py-3 border-t border-gray-200 flex items-center justify-between">
          <p className="text-[11px] text-gray-500">Suggested from what each gave last. One that never ran only gets a few.</p>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded">Cancel</button>
            <button
              onClick={apply}
              disabled={applying || loading || totalSelected === 0}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
            >
              {applying ? <Loader2 className="w-4 h-4 animate-spin" /> : <Zap className="w-4 h-4" />}
              {applying ? 'Adding…' : (totalSelected === 1 ? 'Add 1 check' : `Add ${totalSelected || ''} checks`)}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
