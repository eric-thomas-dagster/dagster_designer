import { saidAsDraft } from '@/lib/draftedChecks';
import React, { useState, useMemo, useEffect, lazy, Suspense } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Play, ChevronRight, ChevronDown, Layers as LayersIcon, Database, CheckCircle2, AlertTriangle,
  Book, Filter as FilterIcon, Clock, Zap, Timer, Users as UsersIcon,
  ExternalLink, Copy, Link2, GitBranch, Tag as TagIcon, Pencil, X, Check, Loader2, 
  History, Calendar, ArrowUpRight, ArrowDownRight, Ban, Download, BarChart3, MinusCircle,
} from 'lucide-react';
import { pressOutside, useEscape } from '@/hooks/useEscape';
import { useProjectStore } from '@/hooks/useProject';
import { projectsApi, assetsApi, partitionsApi, primitivesApi, resultsApi, dagsterPlusOrgBaseUrl, type BackfillRequest, type AssetChangeEntry } from '@/services/api';
import { checkWord, classifyStatus, freshnessWord, statusTextClass } from '@/lib/status';
import { readable } from '@/lib/agentFlow';
import { cronToWords } from '@/lib/planSummary';
import { scheduleName, statusWord } from '@/lib/runName';
import { materializeFailure } from '@/lib/materializeError';
import { LiveChange } from './LiveChange';
import { runLive } from '@/lib/liveRun';
import { seeResultAction } from '@/lib/runResult';
import { askWhatGoesIn } from './AgentRun';
import { startRun, useIsRunning } from '@/lib/runningAssets';
import { BackButton } from './BackButton';
import { confirmDialog, notify } from './Notifications';
import { resolveSimpleMode } from '@/lib/simpleMode';
import { columnTypeWord } from '@/lib/columnType';
import { groupTitle, shownKinds, stepAbout, stepTitle } from '@/lib/stepTitle';
import { openRun } from '@/lib/runLink';
import { isTauri } from '@/services/tauri';
import { buildAssetLink } from '@/lib/deepLink';
import { PartitionBackfill } from './PartitionBackfill';
import { StartDgDevButton } from './RunsPanel';
import { InsightMetricCard } from './InsightMetricCard';
import { MetadataEntryList } from './MetadataEntryList';
// Lazy: pulls in recharts (5.2MB package), only relevant for the narrow
// AI/ML model-evaluation view, not something most asset detail pages need.
const ModelMetricsView = lazy(() =>
  import('./ModelMetricsView').then((m) => ({ default: m.ModelMetricsView }))
);
import { hasModelMetrics } from '@/lib/modelMetrics';
import type { GraphNode, ComponentInstance } from '@/types';
import { Term, Plain } from './Term';

const isDbtComponentType = (t: string | undefined | null): boolean => !!t && /\bdbt[_.]|^dbt/i.test(t);

/** Whether a run can build it, or it is a table something else fills. */
const isMadeHere = (data: any): boolean => !data.is_external && !data.is_connection && (data.is_executable ?? data.is_materializable ?? true);

function buildDagsterPlusAssetUrl(project: any, assetKey: string): string {
  const base = dagsterPlusOrgBaseUrl(project);
  const dep = project?.dagster_plus_deployment || '';
  const encoded = encodeURIComponent(assetKey);
  return dep ? `${base}/${dep}/assets/${encoded}` : `${base}/assets/${encoded}`;
}

/**
 * Full-screen asset detail view -- opens on top of the Assets tab when
 * a row in the catalog (or the "View full details" button in the
 * PropertyPanel) is clicked. Mirrors the layout of the Dagster+ native
 * asset page: header with breadcrumbs + status + Materialize action,
 * tab strip, and a two-column Overview panel.
 *
 * Data comes from the already-hydrated project graph node -- no new
 * network calls in this pass. Fields we can't populate cheaply yet
 * (row count on local, freshness detail) show as "N/A" rather than
 * fabricating a value.
 */
interface AssetDetailPageProps {
  /** The page it was opened from. */
  backTo?: string;
  nodeId: string;
  onClose: () => void;
  /** Route to the template builder for creating a fresh schedule /
   *  sensor / job / check that will target this asset. */
  onNewPrimitiveForAsset?: (
    category: 'schedule' | 'job' | 'sensor' | 'asset_check' | 'freshness_policy',
    assetKey: string,
  ) => void;
  /** Jump the detail page to a different node (e.g. clicking an
   *  upstream/downstream asset in the Lineage tab) without closing
   *  the overlay. */
  onNavigate?: (nodeId: string) => void;
  /** Jump to the Runs tab for a specific run id (e.g. clicking a
   *  materialization event in the Events tab). */
  onOpenRun?: (runId: string) => void;
  /** Open directly on a specific tab (e.g. drilling in from the
   *  deployment-level Insights page should land on Insights, not
   *  Overview). Defaults to 'overview'. */
  initialTab?: Tab;
}

export type Tab = 'overview' | 'partitions' | 'events' | 'checks' | 'lineage' | 'insights' | 'change_history' | 'model';

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview',       label: 'Overview' },
  { id: 'model',          label: 'Model' },
  { id: 'partitions',     label: 'Partitions' },
  { id: 'events',         label: 'Run history' },
  { id: 'checks',         label: 'Checks' },
  { id: 'lineage',        label: 'Before and after' },
  { id: 'insights',       label: 'Insights' },
  { id: 'change_history', label: 'Changes' },
];

export function AssetDetailPage({ nodeId, onClose, onNewPrimitiveForAsset, onNavigate, onOpenRun, initialTab, backTo = 'Back' }: AssetDetailPageProps) {
  const { currentProject, loadProject } = useProjectStore();
  const [activeTab, setActiveTab] = useState<Tab>(initialTab || 'overview');

  const node: GraphNode | undefined = useMemo(
    // Lists that aren't drawn from the map know it by its name, which isn't always its id there.
    () => (currentProject?.graph.nodes.find((n) => n.id === nodeId) ?? currentProject?.graph.nodes.find((n) => n.data?.asset_key === nodeId)) as GraphNode | undefined,
    [currentProject, nodeId],
  );
  // `is_partitioned` is only reliable when the graph came from a live
  // GraphQL query -- built from the offline `dg list defs` fallback (the
  // common case whenever no `dg dev` is running), it's just undefined,
  // since a raw `dg list defs --json` dump has no partition field
  // anywhere on an asset entry (confirmed live). Same widened heuristic
  // as IngestionsPanel's partitionByAssetKey: fall back to sniffing
  // conventionally-named partition attributes off the component itself
  // (e.g. SyntheticDataGeneratorComponent's partition_type) so a
  // genuinely-partitioned asset doesn't silently lose its Partitions tab.
  const nodeAttrs = (node?.data as any)?.component_attributes || {};
  const isPartitioned = !!(node?.data as any)?.is_partitioned || 'partition_type' in nodeAttrs || 'partitions_def' in nodeAttrs;
  const assetKeyForModelQuery = (node?.data as any)?.asset_key || nodeId;

  // Whether the Model tab shows at all -- name-based on the latest
  // materialization's metadata keys (accuracy/r2_score/inertia/holdout_*/
  // confusion_matrix/...) rather than a hardcoded component-id whitelist,
  // since the analytics catalog has ~90 components that emit metrics
  // this same way and Designer shouldn't need to know each one by name.
  const { data: modelEventsData } = useQuery({
    queryKey: ['model-tab-check', currentProject?.id, assetKeyForModelQuery],
    queryFn: () => assetsApi.getAssetEvents(currentProject!.id, assetKeyForModelQuery, 1),
    enabled: !!currentProject && !!node,
    staleTime: 15_000,
  });
  // Designer's own record of its runs is there even while Dagster isn't started.
  const { data: ownHistory } = useQuery({
    queryKey: ['ingestion-history', currentProject?.id],
    queryFn: () => assetsApi.ingestionHistory(currentProject!.id, 2000),
    enabled: !!currentProject && !!node && !currentProject.is_dagster_plus,
    staleTime: 15_000,
  });
  const lastBuilt = [
    modelEventsData?.events?.find((e) => e.kind === 'materialization')?.ts,
    ...(ownHistory?.events || []).filter((e) => e.asset_key === assetKeyForModelQuery && e.type === 'materialize' && e.status === 'success').map((e) => e.ts),
  ].filter((t): t is string => !!t).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  const latestModelEntries = modelEventsData?.events?.[0]?.metadata || [];
  const isModelAsset = hasModelMetrics(latestModelEntries);

  // Navigating to a different asset (via Lineage tab clicks, etc.) reuses
  // this same component instance rather than remounting it, so a tab
  // selection can outlive the asset it was chosen for -- e.g. leaving
  // Partitions selected while landing on an asset that isn't partitioned.
  // Bounce back to Overview when that happens.
  useEffect(() => {
    if (activeTab === 'partitions' && !isPartitioned) setActiveTab('overview');
    if (activeTab === 'model' && !isModelAsset) setActiveTab('overview');
  }, [nodeId, isPartitioned, isModelAsset, activeTab]);

  const queryClient = useQueryClient();
  // Shared with the map, so a run started there shows here and can't be started twice.
  const running = useIsRunning(currentProject?.id, assetKeyForModelQuery);
  const run = async () => {
    if (!currentProject || running) return;
    if (isPartitioned) {
      setActiveTab('partitions');
      notify.info('This is built in parts. Pick the one to run below.');
      return;
    }
    const key = assetKeyForModelQuery;
    if ((currentProject as any).is_dagster_plus) {
      await runLive(currentProject, { ...node?.data, asset_key: key }, { done: () => void loadProject(currentProject.id) });
      return;
    }
    const tags = await askWhatGoesIn(currentProject.components, [key]);
    if (tags === null) return;
    const finished = startRun(currentProject.id, key);
    if (!finished) return;
    try {
      const result = await projectsApi.materialize(currentProject.id, [key], undefined, tags);
      if (result.success) {
        notify.success(`Done: ${stepTitle(key)} ran.`, { action: seeResultAction([key]), durationMs: 10000 });
      } else {
        const { excerpt, details } = materializeFailure(result);
        notify.problem(excerpt, { title: `Running ${key} failed`, details });
      }
      await loadProject(currentProject.id);
      queryClient.invalidateQueries({ queryKey: ['model-tab-check', currentProject.id, key] });
      queryClient.invalidateQueries({ queryKey: ['ingestion-history', currentProject.id] });
    } catch (e) {
      notify.problem(e, { title: `Running ${key} failed` });
    } finally {
      finished();
    }
  };

  if (!currentProject) return null;
  if (!node) return (
    <div className="h-full w-full bg-white p-6">
      <BackButton to={backTo} onClick={onClose} />
      <p className="mt-6 text-sm text-gray-700"><span className="break-all font-medium text-gray-900">{nodeId}</span> isn't on this project's map.</p>
      <p className="mt-1 text-sm text-gray-500">{currentProject.graph.lazy ? 'Open its group on the map first.' : 'It may have been renamed or removed.'}</p>
    </div>
  );

  // Cast to `any` here -- our runtime asset-node data carries a lot of
  // fields (is_materializable, columns, tags, is_connection, etc.) that
  // aren't in the strict GraphNodeData interface. Keeping the cast
  // localized rather than widening the shared type.
  const data = node.data as any;
  const isCloud = !!(currentProject as any).is_dagster_plus;
  const assetKey = (data.asset_key as string) || nodeId;
  const named = stepTitle(assetKey, data.source_component);
  const displayName = named === assetKey ? assetKey.split('/').pop() || assetKey : named;
  const madeHere = isMadeHere(data);
  const groupName = (data.group_name as string) || '';

  // Aggregate status from the check list + materialization signals we have.
  const checks: any[] = Array.isArray(data.checks) ? data.checks : [];
  const failingChecks = checks.filter((c) => {
    const s = (c.last_status || '').toLowerCase();
    return s === 'fail' || s === 'error' || s === 'failed';
  });
  const passingChecks = checks.filter((c) => {
    const s = (c.last_status || '').toLowerCase();
    return s === 'pass' || s === 'success' || s === 'succeeded';
  });
  const overallState: 'healthy' | 'degraded' | 'unknown' =
    failingChecks.length > 0 ? 'degraded'
      : passingChecks.length > 0 ? 'healthy'
      : 'unknown';

  return (
    <div className="w-full h-full flex flex-col bg-white">
      {/* Header */}
      <div className="flex-shrink-0 border-b border-gray-200 px-6 py-3 flex items-start justify-between gap-4 bg-white">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <BackButton to={backTo} title="Back to the asset graph / catalog" onClick={onClose} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1 text-xs text-gray-500 mb-1 truncate">
              <span>Catalog</span>
              <ChevronRight className="w-3 h-3 flex-shrink-0" />
              <Term name="asset">{'All '}<Plain text="assets" /></Term>
              {groupName && (
                <>
                  <ChevronRight className="w-3 h-3 flex-shrink-0" />
                  <span className="text-gray-700 font-medium">{groupTitle(groupName)}</span>
                </>
              )}
              <ChevronRight className="w-3 h-3 flex-shrink-0" />
              <span className="text-gray-900 font-semibold truncate">{displayName}</span>
            </div>
            <div className="flex items-center gap-3">
              <h1 className="text-lg font-bold text-gray-900 truncate">{displayName}</h1>
              <StatusPill state={overallState} />
              <button
                onClick={() => { navigator.clipboard.writeText(assetKey); }}
                className="p-1 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded"
                title={`Copy asset key: ${assetKey}`}
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
              {isTauri && currentProject && (
                <button
                  onClick={() => { navigator.clipboard.writeText(buildAssetLink(currentProject.name, assetKey)); notify.success('Link copied. Opening it launches Dagster Designer on this asset.'); }}
                  className="p-1 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded"
                  title="Copy a link that opens this asset in Dagster Designer"
                >
                  <Link2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {madeHere ? (
            <button
              onClick={run}
              disabled={running}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed"
              title={isCloud ? `Runs this step in ${currentProject.dagster_plus_deployment || 'Dagster+'}` : 'Build this again with fresh data'}
            >
              {running ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              <Plain text={running ? 'Materializing' : 'Materialize'} />
            </button>
          ) : (
            <span className="text-xs text-gray-500">Filled outside this project</span>
          )}
          {madeHere && <Term name="materialize" side="bottom" className="text-xs text-gray-500">What is this?</Term>}
          {isCloud && <LiveChange projectId={currentProject.id} deployment={currentProject.dagster_plus_deployment} location={(node?.data as any)?.code_location} name={assetKey} kind="asset" />}
        </div>
      </div>

      {/* Tabs */}
      <div className="flex-shrink-0 border-b border-gray-200 px-6 flex items-center gap-1">
        {TABS.filter((t) => (t.id !== 'partitions' || isPartitioned) && (t.id !== 'model' || isModelAsset) && (isCloud || (t.id !== 'insights' && t.id !== 'change_history'))).map((t) => (
          <button
            key={t.id}
            onClick={() => setActiveTab(t.id)}
            className={`px-3 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors ${
              activeTab === t.id
                ? 'text-blue-600 border-blue-600'
                : 'text-gray-600 border-transparent hover:text-gray-900'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto bg-gray-50">
        {activeTab === 'overview' && <OverviewTab node={node} isCloud={isCloud} lastBuilt={lastBuilt} onNewPrimitiveForAsset={onNewPrimitiveForAsset} onNavigate={onNavigate} />}
        {activeTab === 'model' && (
          <div className="p-6 max-w-[900px] mx-auto">
            <Suspense fallback={<div className="text-sm text-gray-500">Loading metrics…</div>}>
              <ModelMetricsView entries={latestModelEntries} />
            </Suspense>
          </div>
        )}
        {activeTab === 'checks' && <ChecksTab node={node} projectId={currentProject.id} onOpenRun={onOpenRun} />}
        {activeTab === 'lineage' && <LineageTab node={node} currentProject={currentProject} onNavigate={onNavigate} />}
        {activeTab === 'events' && <EventsTab node={node} projectId={currentProject.id} onOpenRun={onOpenRun} />}
        {activeTab === 'partitions' && <PartitionsTab node={node} isCloud={isCloud} projectId={currentProject.id} currentProject={currentProject} onOpenRun={onOpenRun} />}
        {activeTab === 'insights' && <InsightsTab node={node} isCloud={isCloud} projectId={currentProject.id} />}
        {activeTab === 'change_history' && <ChangeHistoryTab node={node} isCloud={isCloud} projectId={currentProject.id} />}
      </div>
    </div>
  );
}

// ---------- Checks tab ----------

export function ChecksTab({ node, projectId, onOpenRun }: { node: GraphNode; projectId: string; onOpenRun?: (runId: string) => void }) {
  const data = node.data as any;
  const checks: any[] = Array.isArray(data.checks) ? data.checks : [];
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  if (checks.length === 0) {
    return (
      <div className="p-12 text-center text-gray-500">
        <CheckCircle2 className="w-8 h-8 mx-auto mb-2 text-gray-300" />
        <p className="text-sm">Nothing checks this yet.</p>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-[1000px] mx-auto space-y-3">
      {checks.map((c, i) => {
        const monitorId = c.key || `${data.asset_key}::${c.name || i}`;
        return (
          <CheckDetailRow
            key={monitorId}
            check={c}
            projectId={projectId}
            monitorId={monitorId}
            isExpanded={expandedKey === monitorId}
            onToggle={() => setExpandedKey(expandedKey === monitorId ? null : monitorId)}
            onOpenRun={onOpenRun}
          />
        );
      })}
    </div>
  );
}

function CheckDetailRow({
  check, projectId, monitorId, isExpanded, onToggle, onOpenRun,
}: {
  check: any;
  projectId: string;
  monitorId: string;
  isExpanded: boolean;
  onToggle: () => void;
  onOpenRun?: (runId: string) => void;
}) {
  const c = classifyStatus(check.last_status);
  const ok = c === 'success';
  const bad = c === 'failure';

  const { data: history, isLoading } = useQuery({
    queryKey: ['monitor-history', projectId, monitorId],
    queryFn: () => projectsApi.getMonitorHistory(projectId, monitorId, 25),
    enabled: isExpanded,
    staleTime: 30_000,
  });

  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
      <button onClick={onToggle} className="w-full flex items-start gap-2.5 p-3 text-left hover:bg-gray-50/50">
        {ok ? <CheckCircle2 className="w-4 h-4 text-emerald-500 mt-0.5 flex-shrink-0" />
          : bad ? <AlertTriangle className="w-4 h-4 text-rose-500 mt-0.5 flex-shrink-0" />
          : <span className="w-4 h-4 mt-0.5 flex-shrink-0 inline-block rounded-full border border-gray-300" />}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-gray-900 truncate">{check.name ? readable(check.name) : 'Check'}</span>
            {check.blocking && (
              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-medium rounded bg-amber-50 border border-amber-200 text-amber-700">
                <Ban className="w-2.5 h-2.5" /> Stops what comes next
              </span>
            )}
          </div>
          {check.description && <p className="text-xs text-gray-500 mt-0.5">{check.description}</p>}
          <div className="flex items-center gap-3 mt-1 text-[11px] text-gray-500">
            <span>{checkWord(check.last_status)}</span>
            {check.last_run_at && <span>· {formatRelative(check.last_run_at)}</span>}
            {Array.isArray(check.job_names) && check.job_names.length > 0 && (
              <span className="font-mono">· {check.job_names.join(', ')}</span>
            )}
          </div>
        </div>
        <ChevronDown className={`w-4 h-4 text-gray-400 mt-0.5 flex-shrink-0 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
      </button>
      {isExpanded && (
        <div className="border-t border-gray-100 px-3 py-2 bg-gray-50/50">
          {isLoading ? (
            <div className="flex items-center gap-2 text-xs text-gray-500 py-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading results…</div>
          ) : !history?.events?.length ? (
            <p className="text-xs text-gray-400 italic py-1">No results yet.</p>
          ) : (
            <>
              {history.numeric_series.length > 1 && (
                <div className="pb-2 mb-2 border-b border-gray-100">
                  <div className="text-[10px] uppercase tracking-wider text-gray-500 font-medium mb-1">
                    {history.numeric_label ? readable(history.numeric_label.split('/').pop()!.replace(/\./g, ' ')) : 'Measured'} over time
                  </div>
                  <CheckMetricChart points={history.numeric_series} />
                </div>
              )}
              <ul className="divide-y divide-gray-100">
                {history.events.slice().reverse().map((e, i) => {
                  const ec = classifyStatus(e.status);
                  return (
                    <li key={i} className="py-1.5 text-xs">
                      <div className="flex items-center gap-2">
                        {ec === 'success' ? <CheckCircle2 className="w-3 h-3 text-emerald-500 flex-shrink-0" />
                          : ec === 'failure' ? <AlertTriangle className="w-3 h-3 text-rose-500 flex-shrink-0" />
                          : ec === 'skipped' ? <MinusCircle className="w-3 h-3 text-gray-400 flex-shrink-0" />
                          : <span className="w-3 h-3 flex-shrink-0 inline-block rounded-full border border-gray-300" />}
                        <span className="text-gray-500 tabular-nums flex-shrink-0">{formatRelative(e.ts)}</span>
                        <span className={`flex-shrink-0 font-medium ${statusTextClass(e.status)}`}>{checkWord(e.status)}</span>
                        {e.value != null && (
                          <span className="text-gray-700 flex-shrink-0">
                            {formatMetricValue(e.value)} {e.value_label ? readable(e.value_label.split('/').pop()!.replace(/\./g, ' ')).toLowerCase() : ''}
                          </span>
                        )}
                        {e.message && <span className="text-gray-600 truncate">{e.message}</span>}
                        {e.run_id && onOpenRun && (
                          <button
                            onClick={() => onOpenRun(e.run_id!)}
                            className="ml-auto flex-shrink-0 text-indigo-600 hover:text-indigo-800 hover:underline"
                            title={`Open run ${e.run_id}`}
                          >
                            See the run
                          </button>
                        )}
                      </div>
                      <MetadataEntryList entries={e.metadata} />
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function formatMetricValue(v: number): string {
  if (Number.isInteger(v)) return v.toLocaleString();
  if (Math.abs(v) < 0.01) return v.toExponential(2);
  return v.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

/** Bare SVG line chart for a check's numeric metadata over time (e.g.
 *  failed row count, execution duration) -- no charting library dep,
 *  small enough to hand-roll. */
function CheckMetricChart({ points }: { points: Array<{ ts: string; value: number }> }) {
  const width = 600;
  const height = 80;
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
          <linearGradient id="check-chart-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="rgb(99, 102, 241)" stopOpacity="0.25" />
            <stop offset="100%" stopColor="rgb(99, 102, 241)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={areaD} fill="url(#check-chart-fill)" />
        <path d={pathD} fill="none" stroke="rgb(99, 102, 241)" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
        {points.map((p, i) => (
          <circle key={i} cx={x(i)} cy={y(p.value)} r={1.5} fill="rgb(99, 102, 241)" />
        ))}
      </svg>
      <div className="flex items-baseline justify-between text-[10px] text-gray-500 mt-1">
        <span>Lowest {formatMetricValue(min)}</span>
        <span className="text-gray-900 font-medium">Latest {formatMetricValue(last.value)}</span>
        <span>Highest {formatMetricValue(max)}</span>
      </div>
    </div>
  );
}

// ---------- Lineage tab ----------

function LineageTab({
  node, currentProject, onNavigate,
}: {
  node: GraphNode;
  currentProject: any;
  onNavigate?: (nodeId: string) => void;
}) {
  const data = node.data as any;
  const myKey = (data.asset_key as string) || '';
  const allNodes: GraphNode[] = currentProject?.graph.nodes || [];

  const byKey = useMemo(() => {
    const m = new Map<string, GraphNode>();
    for (const n of allNodes) {
      const k = (n.data as any)?.asset_key as string | undefined;
      if (k) m.set(k, n);
    }
    return m;
  }, [allNodes]);

  const upstream1: string[] = Array.isArray(data.deps) ? data.deps : [];
  const downstream1: GraphNode[] = allNodes.filter((other) =>
    other.id !== node.id
    && Array.isArray(other.data?.deps)
    && (other.data.deps as string[]).includes(myKey)
  );

  const upstream2 = useMemo(() => {
    const seen = new Set<string>([myKey, ...upstream1]);
    const out: string[] = [];
    for (const k of upstream1) {
      const n = byKey.get(k);
      const deps: string[] = Array.isArray(n?.data?.deps) ? (n!.data.deps as string[]) : [];
      for (const d of deps) {
        if (!seen.has(d)) { seen.add(d); out.push(d); }
      }
    }
    return out;
  }, [upstream1, byKey, myKey]);

  const downstream2 = useMemo(() => {
    const seen = new Set<string>([myKey, ...downstream1.map((n) => (n.data as any).asset_key)]);
    const out: GraphNode[] = [];
    for (const n1 of downstream1) {
      const k1 = (n1.data as any).asset_key as string;
      for (const other of allNodes) {
        if (seen.has((other.data as any)?.asset_key)) continue;
        const deps: string[] = Array.isArray(other.data?.deps) ? (other.data.deps as string[]) : [];
        if (deps.includes(k1)) { seen.add((other.data as any).asset_key); out.push(other); }
      }
    }
    return out;
  }, [downstream1, allNodes, myKey]);

  if (!upstream1.length && !downstream1.length) {
    return (
      <div className="p-12 text-center text-gray-500">
        <GitBranch className="w-8 h-8 mx-auto mb-2 text-gray-300" />
        <p className="text-sm">Nothing feeds this, and nothing else uses it yet.</p>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-[1200px] mx-auto grid grid-cols-1 md:grid-cols-2 gap-6">
      <LineageColumn
        title="Made from"
        icon={<ArrowUpRight className="w-3.5 h-3.5" />}
        directKeys={upstream1}
        extendedKeys={upstream2}
        byKey={byKey}
        onNavigate={onNavigate}
        emptyLabel="Nothing feeds this. It's where the data starts."
      />
      <LineageColumn
        title="Used by"
        icon={<ArrowDownRight className="w-3.5 h-3.5" />}
        directKeys={downstream1.map((n) => (n.data as any).asset_key)}
        extendedKeys={downstream2.map((n) => (n.data as any).asset_key)}
        byKey={byKey}
        onNavigate={onNavigate}
        emptyLabel="Nothing else uses this yet."
      />
    </div>
  );
}

function LineageColumn({
  title, icon, directKeys, extendedKeys, byKey, onNavigate, emptyLabel,
}: {
  title: string;
  icon: React.ReactNode;
  directKeys: string[];
  extendedKeys: string[];
  byKey: Map<string, GraphNode>;
  onNavigate?: (nodeId: string) => void;
  emptyLabel: string;
}) {
  const row = (key: string) => {
    const target = byKey.get(key);
    const clickable = !!(target && onNavigate);
    return (
      <div
        key={key}
        onClick={clickable ? () => onNavigate!(target!.id) : undefined}
        title={key}
        className={`text-xs text-gray-700 truncate px-2 py-1.5 bg-white border border-gray-200 rounded ${
          clickable ? 'cursor-pointer hover:border-blue-300 hover:bg-blue-50/50' : ''
        }`}
      >
        {stepTitle(key, target?.data?.source_component as string | undefined)}
      </div>
    );
  };
  return (
    <Section title={`${title} (${directKeys.length})`} icon={icon}>
      {directKeys.length ? (
        <div className="space-y-1">{directKeys.map(row)}</div>
      ) : (
        <p className="text-xs text-gray-500 italic">{emptyLabel}</p>
      )}
      {extendedKeys.length > 0 && (
        <div className="mt-3 pt-3 border-t border-gray-100">
          <div className="text-[10px] uppercase tracking-wider text-gray-400 font-medium mb-1.5">
            One step further ({extendedKeys.length})
          </div>
          <div className="space-y-1">{extendedKeys.map(row)}</div>
        </div>
      )}
    </Section>
  );
}

// ---------- Events tab ----------

function EventsTab({ node, projectId, onOpenRun }: { node: GraphNode; projectId: string; onOpenRun?: (runId: string) => void }) {
  const data = node.data as any;
  const assetKey = (data.asset_key as string) || node.id;

  const { data: history, isLoading, error } = useQuery({
    queryKey: ['ingestion-history', projectId, assetKey],
    queryFn: () => assetsApi.ingestionHistory(projectId, 2000, assetKey),
    staleTime: 15_000,
  });

  const events = (history?.events || [])
    .filter((e) => e.asset_key === assetKey)
    .slice()
    .reverse();

  if (isLoading) {
    return <div className="p-12 text-center text-gray-500"><Loader2 className="w-5 h-5 mx-auto animate-spin" /></div>;
  }
  if (error) {
    return <div className="p-12 text-center text-rose-600 text-sm">Couldn't load its runs.</div>;
  }
  if (events.length === 0) {
    return (
      <div className="p-12 text-center text-gray-500">
        <History className="w-8 h-8 mx-auto mb-2 text-gray-300" />
        <p className="text-sm">It hasn't run yet. Each run shows here with what it made.</p>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-[900px] mx-auto">
      <ul className="divide-y divide-gray-100 bg-white border border-gray-200 rounded-lg overflow-hidden">
        {events.map((e, i) => {
          const ok = e.status === 'success';
          const bad = e.status === 'failure';
          return (
            <li key={i} className="px-3 py-2.5 text-sm">
              <div className="flex items-center gap-3">
                {ok ? <CheckCircle2 className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                  : bad ? <AlertTriangle className="w-4 h-4 text-rose-500 flex-shrink-0" />
                  : <Loader2 className="w-4 h-4 text-blue-500 flex-shrink-0" />}
                <span className="text-gray-900 font-medium flex-shrink-0">{e.type === 'preview' ? 'Preview' : ok ? 'Worked' : bad ? 'Failed' : 'Running'}</span>
                <span className="text-gray-500 tabular-nums flex-shrink-0">{formatRelative(e.ts)}</span>
                {typeof e.rows === 'number' && <span className="text-gray-500 flex-shrink-0">{e.rows.toLocaleString()} {e.rows === 1 ? 'row' : 'rows'}</span>}
                {typeof e.duration_ms === 'number' && <span className="text-gray-400 flex-shrink-0">{(e.duration_ms / 1000).toFixed(1)}s</span>}
                {e.run_id && onOpenRun && (
                  <button
                    onClick={() => onOpenRun(e.run_id!)}
                    className="ml-auto flex-shrink-0 text-[11px] text-indigo-600 hover:text-indigo-800 hover:underline"
                    title={`Open run ${e.run_id}`}
                  >
                    See the run
                  </button>
                )}
              </div>
              <MetadataEntryList entries={e.metadata} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------- Partitions tab ----------

const PARTITION_WORD: Record<string, string> = { materialized: 'Built', failed: 'Failed', materializing: 'Running', missing: 'Not built yet' };

const PARTITION_STATUS_TONE: Record<string, string> = {
  materialized: 'bg-emerald-500',
  failed: 'bg-rose-500',
  materializing: 'bg-blue-400 animate-pulse',
  missing: 'bg-gray-200',
};

export function PartitionsTab({
  node, isCloud, projectId, currentProject, onOpenRun,
}: {
  node: GraphNode;
  isCloud: boolean;
  projectId: string;
  currentProject: any;
  onOpenRun?: (runId: string) => void;
}) {
  const data = node.data as any;
  const assetKey = (data.asset_key as string) || node.id;
  const [backfillOpen, setBackfillOpen] = useState(false);
  const [selectedPartition, setSelectedPartition] = useState<string | null>(null);

  // Static definition (type/cadence/cron/timezone) -- local only, no
  // Dagster+ GraphQL equivalent surfaced yet.
  const { data: info } = useQuery({
    queryKey: ['partition-info', projectId, assetKey],
    queryFn: () => partitionsApi.getPartitionInfo(projectId, assetKey),
    enabled: !isCloud,
    staleTime: 30_000,
    retry: false,
  });

  // Per-partition materialization status -- the actual matrix. Same
  // endpoint for local (queries the project's own `dagster dev`) and
  // cloud (queries Dagster+), so this one query covers both.
  const { data: status, isLoading, error, refetch } = useQuery({
    queryKey: ['partition-status', projectId, assetKey],
    queryFn: () => partitionsApi.getPartitionStatus(projectId, assetKey),
    staleTime: 15_000,
    retry: false,
  });

  if (isLoading) {
    return <div className="p-12 text-center text-gray-500"><Loader2 className="w-5 h-5 mx-auto animate-spin" /></div>;
  }
  if (error) {
    const notReachable = /couldn't reach local dagster graphql/i.test(
      (error as any)?.response?.data?.detail || (error as any)?.message || String(error),
    );
    return (
      <div className="p-12 text-center text-gray-500">
        <AlertTriangle className="w-8 h-8 mx-auto mb-2 text-gray-300" />
        <p className="text-sm text-rose-600 font-medium">Couldn't load which parts are built.</p>
        <p className="text-xs mt-1 text-gray-400 max-w-md mx-auto">
          {(error as any)?.response?.data?.detail || (error as any)?.message || String(error)}
        </p>
        {!isCloud && notReachable && (
          <div className="mt-4 flex justify-center">
            <StartDgDevButton onStarted={() => refetch()} />
          </div>
        )}
      </div>
    );
  }
  if (!status?.is_partitioned) {
    return (
      <div className="p-12 text-center text-gray-500">
        <Calendar className="w-8 h-8 mx-auto mb-2 text-gray-300" />
        <p className="text-sm">This is built all at once, not in parts.</p>
      </div>
    );
  }

  const def = info?.partitions_def;

  return (
    <div className="p-6 max-w-[900px] mx-auto space-y-4">
      <Section title="Which parts are built" icon={<Calendar className="w-4 h-4 text-gray-500" />}>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <Kpi label="Total" value={status.total} />
          <Kpi label={<Term name="materialize"><Plain text="Materialized" /></Term>} value={status.materialized} />
          <Kpi label="Failed" value={status.failed} />
          <Kpi label="Not built yet" value={status.missing} />
        </div>
        {def && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-3 pt-3 border-t border-gray-100">
            <Kpi label="Split by" value={readable(def.type)} />
            {def.cron_schedule && <Kpi label="A new one" value={cronToWords(def.cron_schedule) ?? def.cron_schedule} />}
            {def.timezone && <Kpi label="Timezone" value={def.timezone} />}
          </div>
        )}
      </Section>
      <Section
        title={`Parts (${status.total.toLocaleString()})`}
        icon={<LayersIcon className="w-4 h-4 text-gray-500" />}
        headerRight={!isCloud ? (
          <button
            onClick={() => setBackfillOpen(true)}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
          >
            <Play className="w-3 h-3" /> Build many at once
          </button>
        ) : (
          <a
            href={buildDagsterPlusAssetUrl(currentProject, assetKey)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
          >
            <ExternalLink className="w-3 h-3" /> Build many in Dagster+
          </a>
        )}
      >
        {!status.supported ? (
          <p className="text-xs text-gray-500 italic">
            This is split two ways at once, and this page can't draw that yet.
          </p>
        ) : status.keys.length === 0 ? (
          <p className="text-xs text-gray-500 italic">No parts yet.</p>
        ) : (
          <>
            {status.truncated && (
              <p className="text-[11px] text-gray-400 italic mb-2">
                Showing the most recent {status.keys.length.toLocaleString()} of {status.total.toLocaleString()}.
              </p>
            )}
            <PartitionHeatmap keys={status.keys} onSelect={setSelectedPartition} />
            <div className="flex items-center gap-4 mt-3 text-[11px] text-gray-500">
              {(['materialized', 'failed', 'materializing', 'missing'] as const).map((s) => (
                <span key={s} className="inline-flex items-center gap-1">
                  <span className={`inline-block w-2.5 h-2.5 rounded-sm ${PARTITION_STATUS_TONE[s]}`} /> {PARTITION_WORD[s]}
                </span>
              ))}
            </div>
          </>
        )}
      </Section>
      {selectedPartition && (
        <PartitionDetailPanel
          projectId={projectId}
          assetKey={assetKey}
          partition={selectedPartition}
          isCloud={isCloud}
          onClose={() => setSelectedPartition(null)}
          onOpenRun={onOpenRun}
        />
      )}
      {backfillOpen && (
        <PartitionBackfill
          open={backfillOpen}
          onOpenChange={setBackfillOpen}
          projectId={projectId}
          assetKey={assetKey}
          onLaunch={async (request: BackfillRequest) => {
            const r = await partitionsApi.launchBackfill(projectId, request);
            // Progress and the real outcome are reported by partitionsApi.launchBackfill itself.
            if (!r.success) notify.error(`Couldn't build them: ${r.message}`);
          }}
        />
      )}
    </div>
  );
}

/** GitHub-contribution-style heatmap -- one small square per partition
 *  key, colored by materialization status, hoverable for the exact key.
 *  Flat wrapping grid rather than a calendar layout since partition
 *  cadence varies (daily/hourly/static) and a generic grid reads fine
 *  for all of them without needing to know the cadence. */
function PartitionHeatmap({
  keys, onSelect,
}: {
  keys: Array<{ key: string; status: string }>;
  onSelect: (key: string) => void;
}) {
  const [hovered, setHovered] = useState<{ key: string; status: string } | null>(null);
  return (
    <div>
      {/* Fixed height whether or not something's hovered -- rendering
          this conditionally used to shift the grid down the instant a
          hover started, moving a DIFFERENT square under the cursor and
          immediately re-triggering enter/leave on it, over and over
          (confirmed live: exactly the "super jumpy, can't read it"
          symptom). Reserving the space always, and only swapping the
          TEXT inside it, keeps the grid perfectly still. */}
      <div className="text-xs text-gray-700 font-mono mb-1.5 h-4">
        {hovered && (
          <>{hovered.key} · {PARTITION_WORD[hovered.status] ?? hovered.status} · click for details</>
        )}
      </div>
      <div className="flex flex-wrap gap-[3px] max-h-64 overflow-y-auto">
        {keys.map((p) => (
          <button
            key={p.key}
            onMouseEnter={() => setHovered(p)}
            onMouseLeave={() => setHovered((h) => (h?.key === p.key ? null : h))}
            onClick={() => onSelect(p.key)}
            className={`inline-block w-3 h-3 rounded-sm cursor-pointer hover:ring-2 hover:ring-offset-1 hover:ring-gray-400 ${PARTITION_STATUS_TONE[p.status] || 'bg-gray-200'}`}
            title={`${p.key} · ${PARTITION_WORD[p.status] ?? p.status}`}
          />
        ))}
      </div>
    </div>
  );
}

/** Click-through detail for one partition -- last run (linkable) + last
 *  materialization timestamp, plus a "materialize this partition"
 *  action. Fetched on demand (see getPartitionDetail) rather than
 *  prefetched for the whole matrix. */
function PartitionDetailPanel({
  projectId, assetKey, partition, isCloud, onClose, onOpenRun,
}: {
  projectId: string;
  assetKey: string;
  partition: string;
  isCloud: boolean;
  onClose: () => void;
  onOpenRun?: (runId: string) => void;
}) {
  const [materializing, setMaterializing] = useState(false);
  const queryClient = useQueryClient();
  const { data: detail, isLoading, error } = useQuery({
    queryKey: ['partition-detail', projectId, assetKey, partition],
    queryFn: () => partitionsApi.getPartitionDetail(projectId, assetKey, partition),
    staleTime: 10_000,
    retry: false,
  });

  const handleMaterialize = async () => {
    if (isCloud && !(await confirmDialog(`"${assetKey}" runs now for ${partition}, for real.`, { title: 'Run it on Dagster+?', confirmLabel: 'Run it' }))) return;
    setMaterializing(true);
    try {
      if (isCloud) {
        const r = await partitionsApi.materializePartitionCloud(projectId, assetKey, partition);
        if (r.success) notify.success(r.message, r.run_id ? { action: { label: 'See the run', onClick: () => openRun(r.run_id!) }, durationMs: 8000 } : undefined);
        else notify.error(r.message);
      } else {
        const r = await projectsApi.materialize(projectId, [assetKey], undefined, undefined, partition);
        if (r.success) notify.success(`Made ${stepTitle(assetKey)} for ${partition}.`);
        else notify.error(r.message || r.stderr || 'The run failed.');
      }
      queryClient.invalidateQueries({ queryKey: ['partition-status', projectId, assetKey] });
      queryClient.invalidateQueries({ queryKey: ['partition-detail', projectId, assetKey, partition] });
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || String(e));
    } finally {
      setMaterializing(false);
    }
  };

  return (
    <Section
      title={partition}
      icon={<Calendar className="w-4 h-4 text-gray-500" />}
      headerRight={
        <button onClick={onClose} className="p-1 text-gray-400 hover:text-gray-700 rounded hover:bg-gray-100">
          <X className="w-3.5 h-3.5" />
        </button>
      }
    >
      {isLoading ? (
        <div className="py-4 text-center"><Loader2 className="w-4 h-4 mx-auto animate-spin text-gray-400" /></div>
      ) : error ? (
        <p className="text-xs text-rose-600">{(error as any)?.response?.data?.detail || (error as any)?.message || 'Failed to load partition detail.'}</p>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-gray-400 font-medium mb-0.5">Last run</div>
              {detail?.last_run_id ? (
                <div className="flex items-center gap-2">
                  <span className={`text-xs font-medium ${statusTextClass(detail.last_run_status)}`}>{detail.last_run_status ? statusWord(detail.last_run_status, true) : 'Unknown'}</span>
                  {onOpenRun && (
                    <button onClick={() => onOpenRun(detail.last_run_id!)} className="text-xs text-indigo-600 hover:text-indigo-800 hover:underline">
                      See the run
                    </button>
                  )}
                </div>
              ) : <span className="text-xs text-gray-400 italic">Not run yet</span>}
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-gray-400 font-medium mb-0.5"><Plain text="Last built" /></div>
              <span className="text-xs text-gray-700">
                {detail?.last_materialized_at ? new Date(detail.last_materialized_at * 1000).toLocaleString() : <span className="text-gray-400 italic">Never</span>}
              </span>
            </div>
          </div>
          <button
            onClick={handleMaterialize}
            disabled={materializing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-50"
          >
            {materializing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {materializing ? <><Plain text="Materializing" />…</> : <><Plain text="Materialize" /> this <Term name="partition">partition</Term>{isCloud ? ' (Dagster+)' : ''}</>}
          </button>
        </div>
      )}
    </Section>
  );
}

// ---------- Insights tab ----------
//
// Live Dagster+ Insights usage/cost/reliability metrics, fetched directly
// via MCP tools (see assets.py's insights-metrics endpoint) -- no LLM in
// the loop. This is pure fetch-and-display data, so routing it through a
// model for "summarization" would just add latency and cost for nothing;
// direct tool calls are the right fit here, same as this app's existing
// direct GraphQL calls for everything else.

function InsightsTab({ node, isCloud, projectId }: { node: GraphNode; isCloud: boolean; projectId: string }) {
  const data = node.data as any;
  const assetKey = (data.asset_key as string) || node.id;
  const [days, setDays] = useState(30);

  const { data: resp, isLoading, error } = useQuery({
    queryKey: ['asset-insights-metrics', projectId, assetKey, days],
    queryFn: () => assetsApi.getInsightsMetrics(projectId, assetKey, days),
    enabled: isCloud,
    staleTime: 60_000,
  });

  if (!isCloud) {
    return (
      <div className="p-12 text-center text-gray-500">
        <BarChart3 className="w-8 h-8 mx-auto mb-2 text-gray-300" />
        <p className="text-sm">Insights (usage, cost, and reliability metrics) is a Dagster+-only feature.</p>
        <p className="text-xs mt-2 text-gray-400">Not available for local projects.</p>
      </div>
    );
  }
  if (isLoading) {
    return <div className="p-12 text-center text-gray-500"><Loader2 className="w-5 h-5 mx-auto animate-spin" /></div>;
  }
  if (error) {
    return <div className="p-12 text-center text-rose-600 text-sm">Failed to load Insights metrics.</div>;
  }
  const metrics = resp?.metrics || [];

  return (
    <div className="p-6 max-w-[1200px] mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs text-gray-500">Live from Dagster+ Insights — usage, cost, and reliability over time.</p>
        <div className="inline-flex rounded border border-gray-200 overflow-hidden flex-shrink-0">
          {[7, 30, 60, 90, 120].map((d) => (
            <button
              key={d}
              onClick={() => setDays(d)}
              className={`px-2.5 py-1 text-xs font-medium ${days === d ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
            >
              {d}d
            </button>
          ))}
        </div>
      </div>
      {metrics.length === 0 ? (
        <div className="p-12 text-center text-gray-500">
          <BarChart3 className="w-8 h-8 mx-auto mb-2 text-gray-300" />
          <p className="text-sm">No Insights data available for this asset in the last {days} days.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {metrics.map((m) => <InsightMetricCard key={m.metric_name} metric={m} />)}
        </div>
      )}
    </div>
  );
}

function StatusPill({ state }: { state: 'healthy' | 'degraded' | 'unknown' }) {
  if (state === 'healthy') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700">
        <CheckCircle2 className="w-3 h-3" />
        Checks passed
      </span>
    );
  }
  if (state === 'degraded') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full bg-rose-50 border border-rose-200 text-rose-700">
        <AlertTriangle className="w-3 h-3" />
        Needs a look
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full bg-gray-100 border border-gray-200 text-gray-600">
      Not checked yet
    </span>
  );
}

function OverviewTab({ node, isCloud, lastBuilt, onNewPrimitiveForAsset, onNavigate }: {
  node: GraphNode;
  isCloud: boolean;
  /** When a run last built it. */
  lastBuilt: string | null;
  onNewPrimitiveForAsset?: (category: 'schedule' | 'job' | 'sensor' | 'asset_check' | 'freshness_policy', assetKey: string) => void;
  onNavigate?: (nodeId: string) => void;
}) {
  const { currentProject, loadProject } = useProjectStore();
  const data = node.data as any;
  const assetKey = (data.asset_key as string) || node.id;
  const checks: any[] = Array.isArray(data.checks) ? data.checks : [];
  const told: Record<string, any> = (data.columns as any) || {};
  const simple = resolveSimpleMode();
  const about = stepAbout(data, simple);
  // Nothing describes them, but what the last run saved has them.
  const { data: saved } = useQuery({
    queryKey: ['saved-columns', currentProject?.id, assetKey, lastBuilt], queryFn: () => resultsApi.saved(currentProject!.id, assetKey, 1).catch(() => null),
    enabled: !isCloud && !!currentProject && !!lastBuilt && !Object.keys(told).length, staleTime: 60_000,
  });
  const columns: Record<string, any> = Object.keys(told).length ? told
    : saved?.table && saved.columns ? Object.fromEntries(saved.columns.map((c) => [c, { data_type: saved.dtypes?.[c] }])) : {};
  const columnNames = Object.keys(columns);
  const described = columnNames.some((c) => columns[c]?.description);
  const schedules: any[] = Array.isArray(data.schedules) ? data.schedules : [];
  const sensors: any[] = Array.isArray(data.sensors) ? data.sensors : [];
  const jobs: any[] = Array.isArray(data.jobs) ? data.jobs : [];

  // Cloud hydration already puts freshness_policy/status/last_materialized
  // directly on the node -- no fetch needed there. Local has no such
  // node-level field (it's only ever surfaced through the primitives
  // list), so this is the one fetch that placeholder actually needed.
  const { data: localFreshness } = useQuery({
    queryKey: ['freshness-primitives', currentProject?.id],
    queryFn: () => primitivesApi.list(currentProject!.id, 'freshness_policy'),
    enabled: !isCloud && !!currentProject,
    staleTime: 30_000,
  });
  const localFreshnessPolicy = localFreshness?.primitives.find((p: any) => p.asset_key === assetKey);
  const freshnessPolicy = isCloud ? data.freshness_policy : localFreshnessPolicy?.policy;
  const freshnessStatus = isCloud ? data.freshness_status : localFreshnessPolicy?.status;
  const freshnessLastMaterialized = isCloud ? data.freshness_last_materialized : null;
  // owners/tags/kinds now consumed by DefinitionSection; keep only
  // what the left column still uses.
  const deps: string[] = Array.isArray(data.deps) ? data.deps : [];

  // Latest check status → recent activity summary for the Status row.
  const passing = checks.filter((c) => {
    const s = (c.last_status || '').toLowerCase();
    return s === 'pass' || s === 'success' || s === 'succeeded';
  }).length;
  const failing = checks.filter((c) => {
    const s = (c.last_status || '').toLowerCase();
    return s === 'fail' || s === 'error' || s === 'failed';
  }).length;
  const latestCheckAt = checks
    .map((c) => c.last_run_at)
    .filter(Boolean)
    .sort()
    .slice(-1)[0];

  const [showFullDescription, setShowFullDescription] = useState(false);
  const [columnSearch, setColumnSearch] = useState('');
  const [coverageOpen, setCoverageOpen] = useState(false);
  const [taggingIngestion, setTaggingIngestion] = useState(false);
  const filteredColumnNames = columnNames.filter((name) =>
    name.toLowerCase().includes(columnSearch.trim().toLowerCase())
  );
  const isTaggedIngestion = !!(currentProject?.manual_ingestion_asset_keys || []).includes(assetKey);

  const handleToggleIngestionTag = async () => {
    if (!currentProject) return;
    setTaggingIngestion(true);
    try {
      if (isTaggedIngestion) {
        await assetsApi.untagAsIngestion(currentProject.id, assetKey);
        notify.success('Taken off Ingestions.');
      } else {
        await assetsApi.tagAsIngestion(currentProject.id, assetKey);
        notify.success('Added to Ingestions.');
      }
      await loadProject(currentProject.id);
    } catch (e: any) {
      notify.error(`Couldn't change that: ${e?.message ?? e}`);
    } finally {
      setTaggingIngestion(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 p-6 max-w-[1600px] mx-auto">
      {/* ------- LEFT COLUMN ------- */}
      <div className="lg:col-span-2 space-y-6">
        {/* Status KPIs */}
        <Section title="Status" icon={<span className="inline-block w-4 h-4 rounded-full border-2 border-gray-300" />}>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <Kpi label="Last built" value={lastBuilt ? formatRelative(lastBuilt) : isMadeHere(data) ? 'Never' : 'Outside this project'} />
            <Kpi label="Checks" value={
              checks.length === 0
                ? 'None yet'
                : passing + failing === 0 ? 'Not run yet' : `${passing} of ${checks.length} passed`
            } tone={failing > 0 ? 'error' : passing > 0 ? 'success' : 'neutral'} />
            <Kpi label="Last checked" value={latestCheckAt ? formatRelative(latestCheckAt) : '—'} />
            <Kpi label="Up to date?" value={freshnessStatus ? freshnessWord(freshnessStatus) : freshnessPolicy ? 'Not known yet' : 'No rule set'} />
          </div>
        </Section>

        {/* Description */}
        <Section title="Description" icon={<Book className="w-4 h-4 text-gray-500" />}>
          {about ? (
            <div>
              <pre className={`text-gray-700 whitespace-pre-wrap ${/\bselect\b[\s\S]*\bfrom\b/i.test(about) ? 'text-xs bg-gray-50 border border-gray-100 rounded p-3 font-mono' : 'text-sm font-sans'} ${!showFullDescription ? 'max-h-40 overflow-hidden relative' : ''}`}>
                {about}
              </pre>
              {about.length > 300 && (
                <button
                  onClick={() => setShowFullDescription(!showFullDescription)}
                  className="mt-2 text-xs font-medium text-blue-600 hover:text-blue-800"
                >
                  {showFullDescription ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>
          ) : (
            <p className="text-sm text-gray-500 italic">{currentProject?.is_dagster_plus ? 'No description.' : 'No description yet. Add one with Edit, under Details.'}</p>
          )}
        </Section>

        {/* Lineage -- upstream + downstream co-located. Users think of
            these together ("what feeds this / what depends on this")
            so splitting them across columns felt disjointed. */}
        {(() => {
          const myKey = (data.asset_key as string) || '';
          const consumers = (currentProject?.graph.nodes || []).filter((other) =>
            other.id !== node.id
            && Array.isArray(other.data?.deps)
            && (other.data.deps as string[]).includes(myKey)
          );
          if (!deps.length && !consumers.length) return null;
          // Upstream deps are asset KEYS, not node ids -- resolve each to
          // its node so a click can navigate there (downstream consumers
          // are already full nodes, no lookup needed).
          const byKey = new Map<string, GraphNode>();
          for (const n of (currentProject?.graph.nodes || [])) {
            const k = (n.data as any)?.asset_key as string | undefined;
            if (k) byKey.set(k, n);
          }
          const rowClass = (clickable: boolean) =>
            `text-xs text-gray-700 truncate px-2 py-1 bg-white border border-gray-200 rounded ${
              clickable ? 'cursor-pointer hover:border-blue-300 hover:bg-blue-50/50' : ''
            }`;
          return (
            <Section title="Before and after" icon={<GitBranch className="w-4 h-4 text-gray-500" />}>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <div className="text-[10px] uppercase tracking-wider text-gray-500 font-medium">
                      Made from ({deps.length})
                    </div>
                  </div>
                  {deps.length ? (
                    <div className="space-y-1">
                      {deps.map((d) => {
                        const target = byKey.get(d);
                        const clickable = !!(target && onNavigate);
                        return (
                          <div
                            key={d}
                            onClick={clickable ? () => onNavigate!(target!.id) : undefined}
                            className={rowClass(clickable)}
                            title={d}
                          >
                            {stepTitle(d, target?.data?.source_component as string | undefined)}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-gray-500 italic">Nothing feeds this. It's where the data starts.</p>
                  )}
                </div>
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <div className="text-[10px] uppercase tracking-wider text-gray-500 font-medium">
                      Used by ({consumers.length})
                    </div>
                  </div>
                  {consumers.length ? (
                    <div className="space-y-1">
                      {consumers.map((c) => {
                        const clickable = !!onNavigate;
                        return (
                          <div
                            key={c.id}
                            onClick={clickable ? () => onNavigate!(c.id) : undefined}
                            className={rowClass(clickable)}
                            title={(c.data.asset_key as string) || c.id}
                          >
                            {stepTitle((c.data.asset_key as string) || c.id, c.data?.source_component as string | undefined)}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-gray-500 italic">Nothing else uses this yet.</p>
                  )}
                </div>
              </div>
            </Section>
          );
        })()}

        {/* Columns */}
        <Section
          title={`Columns${columnNames.length ? ` (${columnNames.length})` : ''}`}
          icon={<LayersIcon className="w-4 h-4 text-gray-500" />}
          headerRight={
            columnNames.length > 0 ? (
              <div className="relative">
                <FilterIcon className="w-3 h-3 text-gray-400 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  value={columnSearch}
                  onChange={(e) => setColumnSearch(e.target.value)}
                  placeholder="Find a column…"
                  className="pl-6 pr-2 py-1 text-xs border border-gray-200 rounded w-48 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>
            ) : null
          }
        >
          {columnNames.length === 0 ? (
            <p className="text-sm text-gray-500 italic">
              {lastBuilt ? "Its columns aren't known here." : 'You see its columns here once it has run.'}
              {!isCloud && isDbtComponentType(data.component_type) && ' For a dbt model, running "dbt docs generate" fills them in.'}
            </p>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-gray-50">
                <tr>
                  <th className="text-left px-3 py-2 text-[10px] font-medium text-gray-600">Column</th>
                  <th className="text-left px-3 py-2 text-[10px] font-medium text-gray-600">Type</th>
                  {described && <th className="text-left px-3 py-2 text-[10px] font-medium text-gray-600">Description</th>}
                </tr>
              </thead>
              <tbody>
                {filteredColumnNames.map((name) => {
                  const col = columns[name] || {};
                  return (
                    <tr key={name} className="border-t border-gray-100 hover:bg-gray-50/50">
                      <td className="px-3 py-2 font-mono text-xs text-gray-900">{name}</td>
                      <td className="px-3 py-2 text-xs text-gray-600">
                        {col.data_type ? (
                          <span title={col.data_type} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-indigo-50 border border-indigo-100 text-indigo-700 text-[10px]">
                            {(simple && columnTypeWord(col.data_type)) || col.data_type}
                          </span>
                        ) : (
                          <span className="text-gray-400 italic">—</span>
                        )}
                      </td>
                      {described && <td className="px-3 py-2 text-xs text-gray-600">
                        {col.description || <span className="text-gray-400 italic">—</span>}
                      </td>}
                    </tr>
                  );
                })}
                {filteredColumnNames.length === 0 && (
                  <tr><td colSpan={3} className="px-3 py-4 text-center text-xs text-gray-500 italic">No column has that in its name.</td></tr>
                )}
              </tbody>
            </table>
          )}
        </Section>

        {/* Checks summary + Auto Coverage button */}
        <Section
          title={`Checks (${checks.length})`}
          icon={<CheckCircle2 className="w-4 h-4 text-gray-500" />}
          headerRight={
            !isCloud ? (
              <button
                onClick={() => setCoverageOpen(true)}
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
                title="See which checks would suit this, like enough rows or no blanks, and pick the ones to add"
              >
                <Zap className="w-3 h-3" />
                Suggest checks
              </button>
            ) : null
          }
        >
          {checks.length === 0 ? (
            <p className="text-sm text-gray-500 italic">
              Nothing checks this yet.
              {!isCloud && ' "Suggest checks" shows some that would suit it.'}
            </p>
          ) : (
            <ul className="divide-y divide-gray-100">
              {checks.map((c, i) => {
                const s = (c.last_status || '').toLowerCase();
                const ok = s === 'pass' || s === 'success' || s === 'succeeded';
                const bad = s === 'fail' || s === 'error' || s === 'failed';
                return (
                  <li key={c.key || c.name || i} className="py-2 px-1 flex items-start gap-2">
                    {ok ? <CheckCircle2 className="w-4 h-4 text-emerald-500 mt-0.5" />
                      : bad ? <AlertTriangle className="w-4 h-4 text-rose-500 mt-0.5" />
                      : <span className="w-4 h-4 mt-0.5 inline-block rounded-full border border-gray-300" />}
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-gray-900 truncate">{c.name ? readable(c.name) : 'Check'}</div>
                      {c.description && (
                        <div className="text-xs text-gray-500 mt-0.5">{c.description}</div>
                      )}
                    </div>
                    <div className="text-xs text-gray-500 flex-shrink-0">
                      {checkWord(c.last_status)}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
        {coverageOpen && (
          <AutoCoverageModal
            assetKey={(data.asset_key as string) || node.id}
            onClose={() => setCoverageOpen(false)}
          />
        )}
      </div>

      {/* ------- RIGHT COLUMN ------- */}
      <div className="lg:col-span-1 space-y-6">
        <DefinitionSection node={node} isCloud={isCloud} />

        <AutomationSection
          node={node}
          isCloud={isCloud}
          jobs={jobs}
          schedules={schedules}
          sensors={sensors}
          onNewPrimitiveForAsset={onNewPrimitiveForAsset}
        />

        <Section title="How fresh it should be" icon={<Timer className="w-4 h-4 text-gray-500" />} compact>
          {!freshnessPolicy ? (
            <p className="text-xs text-gray-500 italic">No rule set. With one, you can be told when this is late.</p>
          ) : (
            <dl className="space-y-2 text-xs">
              {freshnessStatus && (
                <div className="flex items-center justify-between">
                  <dt className="text-gray-500">Right now</dt>
                  <dd className={`font-medium ${
                    freshnessStatus === 'HEALTHY' ? 'text-emerald-600'
                      : freshnessStatus === 'DEGRADED' ? 'text-rose-600'
                      : freshnessStatus === 'WARNING' ? 'text-amber-600'
                      : 'text-gray-600'
                  }`}>
                    {freshnessWord(freshnessStatus)}
                  </dd>
                </div>
              )}
              <div className="flex items-center justify-between">
                <dt className="text-gray-500">Rule</dt>
                <dd className="text-gray-800">{freshnessPolicy.type === 'time_window' ? 'Updated every so often' : 'Updated by a set time'}</dd>
              </div>
              {freshnessPolicy.fail_window_seconds != null && (
                <div className="flex items-center justify-between">
                  <dt className="text-gray-500">Late after</dt>
                  <dd className="text-gray-800">{formatFreshnessDuration(freshnessPolicy.fail_window_seconds)}</dd>
                </div>
              )}
              {freshnessPolicy.warn_window_seconds != null && (
                <div className="flex items-center justify-between">
                  <dt className="text-gray-500">Warns after</dt>
                  <dd className="text-gray-800">{formatFreshnessDuration(freshnessPolicy.warn_window_seconds)}</dd>
                </div>
              )}
              {freshnessPolicy.deadline_cron && (
                <div className="flex items-center justify-between">
                  <dt className="text-gray-500">Due</dt>
                  <dd className="text-gray-800">{cronToWords(freshnessPolicy.deadline_cron) ?? freshnessPolicy.deadline_cron}</dd>
                </div>
              )}
              {freshnessPolicy.timezone && (
                <div className="flex items-center justify-between">
                  <dt className="text-gray-500">Timezone</dt>
                  <dd className="text-gray-800">{freshnessPolicy.timezone}</dd>
                </div>
              )}
              {freshnessLastMaterialized != null && (
                <div className="flex items-center justify-between">
                  <dt className="text-gray-500">Last built</dt>
                  <dd className="text-gray-800">{new Date(Number(freshnessLastMaterialized) * 1000).toLocaleString()}</dd>
                </div>
              )}
            </dl>
          )}
        </Section>

        {/* Ingestions tab tagging -- the automatic heuristic (component
            type / computeKind / description / "no upstream" sniffing)
            has no way to notice e.g. a plain Python asset that calls a
            REST API and writes to Snowflake. This override always
            surfaces the asset on the Ingestions tab regardless. */}
        <Section title="Brings data in" icon={<Download className="w-4 h-4 text-gray-500" />} compact>
          <p className="text-xs text-gray-500 mb-2">
            {isTaggedIngestion
              ? 'You added this to the Ingestions page.'
              : "If this brings data in from somewhere else, you can list it on the Ingestions page."}
          </p>
          <button
            onClick={handleToggleIngestionTag}
            disabled={taggingIngestion}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded border disabled:opacity-50 ${
              isTaggedIngestion
                ? 'text-gray-700 border-gray-200 hover:bg-gray-50'
                : 'text-blue-700 border-blue-200 bg-blue-50 hover:bg-blue-100'
            }`}
          >
            {taggingIngestion ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <TagIcon className="w-3.5 h-3.5" />}
            {isTaggedIngestion ? 'Take it off Ingestions' : 'Add it to Ingestions'}
          </button>
        </Section>

        {/* Open in Dagster+ (cloud only) */}
        {isCloud && (
          <a
            href={buildDagsterPlusUrl(data.asset_key as string)}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center gap-1.5 px-3 py-2 text-sm font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
          >
            <ExternalLink className="w-4 h-4" />
            Open in Dagster+
          </a>
        )}
      </div>
    </div>
  );

  function buildDagsterPlusUrl(assetKey: string): string {
    return buildDagsterPlusAssetUrl(currentProject, assetKey);
  }
}

// ---------- Change history tab ----------
//
// Deploy-over-deploy diffs for this asset's definition (code version,
// dependencies, tags, metadata, partitions def) -- Dagster+ only, and
// plan-gated on Dagster+'s own side, so some orgs simply don't have
// this data. Local has no equivalent (no distinct "deploy" step to
// diff against), so this tab is Dagster+-only.

const CHANGE_TYPE_LABEL: Record<string, string> = {
  NEW: 'New asset',
  CODE_VERSION: 'Code version',
  DEPENDENCIES: 'Dependencies',
  PARTITIONS_DEFINITION: 'Partitions definition',
  TAGS: 'Tags',
  METADATA: 'Metadata',
  REMOVED: 'Removed',
};

function ChangeHistoryTab({ node, isCloud, projectId }: { node: GraphNode; isCloud: boolean; projectId: string }) {
  const data = node.data as any;
  const assetKey = (data.asset_key as string) || node.id;

  const { data: history, isLoading } = useQuery({
    queryKey: ['asset-change-history', projectId, assetKey],
    queryFn: () => assetsApi.getChangeHistory(projectId, assetKey, 50),
    enabled: isCloud,
    staleTime: 60_000,
    retry: false,
  });

  if (!isCloud) {
    return (
      <div className="p-12 text-center text-gray-500">
        <Clock className="w-8 h-8 mx-auto mb-2 text-gray-300" />
        <p className="text-sm">Change history is a Dagster+ feature.</p>
        <p className="text-xs mt-2 text-gray-400 max-w-md mx-auto">
          It's a deploy-over-deploy diff of this asset's definition, tied to Dagster+'s code-location
          deploy history -- local projects don't have a distinct "deploy" step to diff against.
        </p>
      </div>
    );
  }
  if (isLoading) {
    return <div className="p-12 text-center text-gray-500"><Loader2 className="w-5 h-5 mx-auto animate-spin" /></div>;
  }
  if (!history?.available || history.entries.length === 0) {
    return (
      <div className="p-12 text-center text-gray-500">
        <Clock className="w-8 h-8 mx-auto mb-2 text-gray-300" />
        <p className="text-sm">No change history recorded for this asset.</p>
        <p className="text-xs mt-2 text-gray-400 max-w-md mx-auto">
          {history?.available === false
            ? "This org either hasn't redeployed this asset's code location yet, or doesn't have change history enabled."
            : 'Nothing recorded yet.'}
        </p>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-[800px] mx-auto space-y-3">
      {history.entries.map((entry, i) => (
        <ChangeHistoryEntryRow key={i} entry={entry} />
      ))}
    </div>
  );
}

function ChangeHistoryEntryRow({ entry }: { entry: AssetChangeEntry }) {
  const [expanded, setExpanded] = useState(false);
  const hasDetail = !!(
    entry.code_version_old || entry.code_version_new
    || entry.partitions_definition_old || entry.partitions_definition_new
    || entry.dependencies_added.length || entry.dependencies_changed.length || entry.dependencies_removed.length
    || entry.tags_added.length || entry.tags_changed.length || entry.tags_removed.length
    || entry.metadata_added.length || entry.metadata_changed.length || entry.metadata_removed.length
  );
  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
      <button
        onClick={() => hasDetail && setExpanded((v) => !v)}
        className={`w-full flex items-start gap-3 p-3 text-left ${hasDetail ? 'hover:bg-gray-50/50 cursor-pointer' : 'cursor-default'}`}
      >
        <Clock className="w-4 h-4 text-gray-400 mt-0.5 flex-shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-gray-500 tabular-nums">{new Date(entry.timestamp * 1000).toLocaleString()}</span>
            <span className="text-xs font-mono text-gray-400">· {entry.code_location}</span>
            {entry.git_commit_hash && (
              <span className="text-[10px] font-mono px-1.5 py-0.5 bg-gray-50 border border-gray-200 rounded text-gray-600">
                {entry.git_commit_hash.slice(0, 7)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
            {entry.change_types.map((t) => (
              <span key={t} className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-medium rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                {CHANGE_TYPE_LABEL[t] || t}
              </span>
            ))}
          </div>
        </div>
        {hasDetail && (
          <ChevronDown className={`w-4 h-4 text-gray-400 mt-0.5 flex-shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        )}
      </button>
      {expanded && hasDetail && (
        <div className="border-t border-gray-100 px-3 py-2.5 bg-gray-50/50 space-y-2 text-xs">
          {(entry.code_version_old || entry.code_version_new) && (
            <ChangeHistoryDiffRow label="Code version" oldValue={entry.code_version_old} newValue={entry.code_version_new} />
          )}
          {(entry.partitions_definition_old || entry.partitions_definition_new) && (
            <ChangeHistoryDiffRow label="Partitions definition" oldValue={entry.partitions_definition_old} newValue={entry.partitions_definition_new} />
          )}
          <ChangeHistoryKeysRow label="Dependencies" added={entry.dependencies_added} changed={entry.dependencies_changed} removed={entry.dependencies_removed} />
          <ChangeHistoryKeysRow label="Tags" added={entry.tags_added} changed={entry.tags_changed} removed={entry.tags_removed} />
          <ChangeHistoryKeysRow label="Metadata" added={entry.metadata_added} changed={entry.metadata_changed} removed={entry.metadata_removed} />
        </div>
      )}
    </div>
  );
}

function ChangeHistoryDiffRow({ label, oldValue, newValue }: { label: string; oldValue: string | null; newValue: string | null }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-gray-400 font-medium mb-0.5">{label}</div>
      <div className="flex items-center gap-2 font-mono">
        {oldValue && <span className="text-rose-600 line-through">{oldValue}</span>}
        {oldValue && newValue && <span className="text-gray-400">→</span>}
        {newValue && <span className="text-emerald-700">{newValue}</span>}
      </div>
    </div>
  );
}

function ChangeHistoryKeysRow({ label, added, changed, removed }: { label: string; added: string[]; changed: string[]; removed: string[] }) {
  if (added.length === 0 && changed.length === 0 && removed.length === 0) return null;
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-gray-400 font-medium mb-0.5">{label}</div>
      <div className="flex flex-wrap gap-1">
        {added.map((k) => <span key={`a-${k}`} className="font-mono px-1.5 py-0.5 text-[10px] rounded bg-emerald-50 text-emerald-700 border border-emerald-200">+ {k}</span>)}
        {changed.map((k) => <span key={`c-${k}`} className="font-mono px-1.5 py-0.5 text-[10px] rounded bg-amber-50 text-amber-700 border border-amber-200">~ {k}</span>)}
        {removed.map((k) => <span key={`r-${k}`} className="font-mono px-1.5 py-0.5 text-[10px] rounded bg-rose-50 text-rose-700 border border-rose-200">− {k}</span>)}
      </div>
    </div>
  );
}

// ---------- Definition section (editable) ----------

/**
 * Definition card with an Edit mode. Reads from the graph node (seeded
 * from `project.asset_field_overrides` when present) and, on Save,
 * writes a single `asset_field_overrides` entry for this asset key via
 * the shared `post_processing` mechanism -- the same path used by
 * PropertyPanel and by every non-dbt asset. This works identically for
 * dbt and non-dbt assets and needs only a real asset key, not a
 * specific producing component, so no per-model component sprawl and
 * no dead `translation.by_key` writes.
 *
 * Local + non-cloud only. Cloud shows read-only.
 */
function DefinitionSection({ node, isCloud }: { node: GraphNode; isCloud: boolean }) {
  const { currentProject, loadProject } = useProjectStore();
  const data = node.data as any;
  const assetKey = (data.asset_key as string) || node.id;
  const overrides = currentProject?.asset_field_overrides?.[assetKey];

  const allKinds: string[] = overrides?.kinds ?? (Array.isArray(data.kinds) ? data.kinds : []);
  const kinds = shownKinds(allKinds, resolveSimpleMode());
  const owners: string[] = overrides?.owners ?? (Array.isArray(data.owners) ? data.owners : []);
  const tags: string[] = overrides?.tags
    ? Object.entries(overrides.tags).map(([k, v]) => `${k}=${v}`)
    : (Array.isArray(data.tags) ? data.tags : []);
  const description = overrides?.description ?? ((data.description as string) || '');
  const groupName = overrides?.group_name ?? ((data.group_name as string) || '');

  const sourceComponentId: string | undefined = (node as any).source_component || data.source_component;
  const sourceComponent: ComponentInstance | undefined = useMemo(() => {
    if (!currentProject || !sourceComponentId) return undefined;
    const bare = sourceComponentId.startsWith('community_')
      ? sourceComponentId.replace('community_', '')
      : sourceComponentId;
    return (currentProject.components || []).find((c) => c.id === bare || c.id === sourceComponentId);
  }, [currentProject, sourceComponentId]);

  const editable = !isCloud;

  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState({
    description,
    group_name: groupName,
    owners: [...owners],
    tags: [...tags],
    kinds: [...allKinds],
  });

  const openEdit = () => {
    setDraft({
      description,
      group_name: groupName,
      owners: [...owners],
      tags: [...tags],
      kinds: [...allKinds],
    });
    setEditing(true);
  };

  const save = async () => {
    if (!currentProject) return;
    setSaving(true);
    try {
      const tagsDict: Record<string, string> = {};
      for (const t of draft.tags) {
        const [k, ...rest] = t.split('=');
        tagsDict[k] = rest.join('=') || '';
      }

      await projectsApi.setAssetFieldOverrides(currentProject.id, assetKey, {
        description: draft.description || null,
        group_name: draft.group_name || null,
        owners: draft.owners.length ? draft.owners : null,
        tags: Object.keys(tagsDict).length ? tagsDict : null,
        kinds: draft.kinds.length ? draft.kinds : null,
      });

      const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
      const result = await validateProjectOrRollback(currentProject.id, async () => {
        await projectsApi.setAssetFieldOverrides(currentProject.id, assetKey, {
          description: overrides?.description ?? null,
          group_name: overrides?.group_name ?? null,
          owners: overrides?.owners ?? null,
          tags: overrides?.tags ?? null,
          kinds: overrides?.kinds ?? null,
        });
      });
      if (!result.ok) {
        await loadProject(currentProject.id);
        notify.problem(`This change would have broken the project, so it was undone:\n${result.error}`, { title: 'Change undone' });
        return;
      }

      await loadProject(currentProject.id);
      notify.success('Saved.');
      setEditing(false);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || "Couldn't save that.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="inline-block w-4 h-4 rounded-full bg-blue-100 border-2 border-blue-300" />
          <h3 className="text-xs font-semibold text-gray-900">Details</h3>
        </div>
        {!editing && (
          <button
            onClick={openEdit}
            disabled={!editable}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium text-blue-700 hover:bg-blue-50 rounded disabled:opacity-40 disabled:cursor-not-allowed"
            title={
              isCloud ? 'This view only reads from Dagster+'
                : 'Edit the description, group, owners and tags'
            }
          >
            <Pencil className="w-3 h-3" />
            Edit
          </button>
        )}
        {editing && (
          <div className="flex items-center gap-1">
            <button
              onClick={() => setEditing(false)}
              disabled={saving}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium text-gray-700 hover:bg-gray-100 rounded"
            >
              <X className="w-3 h-3" /> Cancel
            </button>
            <button
              onClick={save}
              disabled={saving}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium text-white bg-blue-600 hover:bg-blue-700 rounded disabled:opacity-50"
            >
              {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
              Save
            </button>
          </div>
        )}
      </div>
      <div className="p-3 space-y-2">
        {!editing ? (
          <>
            <DefRow label="Group" value={
              (data.group_name as string) ? <Pill tone="blue" icon={Database}>{groupTitle(data.group_name as string)}</Pill> : '—'
            } />
            {kinds.length > 0 && <DefRow label="Made with" value={<PillList items={kinds} tone="indigo" mono />} />}
            {isCloud && (
              <DefRow label="Deployment" value={
                <Pill tone="gray" mono>{(currentProjectHintFrom(currentProject) as string) || 'Dagster+'}</Pill>
              } />
            )}
            <DefRow label="Owners" value={owners.length ? <PillList items={owners} tone="purple" icon={UsersIcon} /> : '—'} />
            <DefRow label="Tags" value={tags.length ? <PillList items={tags} tone="gray" icon={TagIcon} mono /> : '—'} />
            <DefRow label="Where" value={
              data.is_connection ? <Pill tone="amber">A connection</Pill>
                : !isMadeHere(data) ? <Pill tone="gray">Filled outside this project</Pill>
                : data.is_observable ? <Pill tone="blue">Watched here</Pill>
                : <Pill tone="emerald">Made in this project</Pill>
            } />
            {isCloud && data.connection_source && (
              <DefRow label="Source" value={<Pill tone="amber">{data.connection_source as string}</Pill>} />
            )}
            {sourceComponentId && !isCloud && (
              <DefRow label="Step" value={
                <span className="text-xs text-gray-600 truncate">{sourceComponentId}</span>
              } />
            )}
          </>
        ) : (
          <>
            <EditField
              label="Description"
              hint={isDbtComponentType(sourceComponent?.component_type)
                ? 'A dbt model shows its SQL here until you write a description.'
                : undefined}
            >
              <textarea
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                rows={3}
                className="w-full text-sm border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500"
                placeholder="What is this, in a sentence?"
              />
            </EditField>
            <EditField label="Group">
              <input
                value={draft.group_name}
                onChange={(e) => setDraft({ ...draft, group_name: e.target.value })}
                className="w-full text-sm border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500"
                placeholder="e.g. analytics, marts"
              />
            </EditField>
            <EditField label="Made with" hint="Shown as small labels, like snowflake or excel.">
              <ChipEditor
                items={draft.kinds}
                setItems={(items) => setDraft({ ...draft, kinds: items })}
                placeholder="Type one and press Enter"
                tone="indigo"
                mono
              />
            </EditField>
            <EditField label="Tags" hint="Any words you like, or pairs like team=sales.">
              <ChipEditor
                items={draft.tags}
                setItems={(items) => setDraft({ ...draft, tags: items })}
                placeholder="Add a tag and press Enter"
                tone="gray"
                icon={TagIcon}
                mono
              />
            </EditField>
            <EditField label="Owners" hint="Emails or team names.">
              <ChipEditor
                items={draft.owners}
                setItems={(items) => setDraft({ ...draft, owners: items })}
                placeholder="Add an owner and press Enter"
                tone="purple"
                icon={UsersIcon}
              />
            </EditField>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Automation card with attach + create controls. Users can:
 *   - Attach this asset to an existing schedule / job (via the
 *     primitives/attach-asset endpoint)
 *   - Create a new schedule / sensor / job / asset check / freshness
 *     policy targeting this asset (routes to the template builder via
 *     onNewPrimitiveForAsset)
 * All write actions hidden on Dagster+ (read-only).
 */
export function AutomationSection({ node, isCloud, jobs, schedules, sensors, onNewPrimitiveForAsset, onEditItem }: {
  node: GraphNode;
  isCloud: boolean;
  jobs: any[];
  schedules: any[];
  sensors: any[];
  onNewPrimitiveForAsset?: (category: 'schedule' | 'job' | 'sensor' | 'asset_check' | 'freshness_policy', assetKey: string) => void;
  /** See AutomationList's onEditItem -- only items that carry a real
   *  `component` (a local project's own defs.yaml instance) are editable;
   *  cloud-hydrated schedules/jobs have no local component to open. */
  onEditItem?: (component: ComponentInstance) => void;
}) {
  const { currentProject, loadProject } = useProjectStore();
  const data = node.data as any;
  const assetKey = (data.asset_key as string) || node.id;
  const [attaching, setAttaching] = useState<null | { category: 'schedule' | 'job'; open: boolean }>(null);
  const [available, setAvailable] = useState<{ schedules: any[]; jobs: any[]; sensors: any[] } | null>(null);

  const openAttachMenu = async (category: 'schedule' | 'job') => {
    if (!currentProject) return;
    setAttaching({ category, open: true });
    if (available) return;
    try {
      const r = await import('@/services/api').then(m => m.primitivesApi.listAll(currentProject.id));
      setAvailable({
        schedules: (r.primitives as any).schedules || [],
        jobs: (r.primitives as any).jobs || [],
        sensors: (r.primitives as any).sensors || [],
      });
    } catch (e: any) {
      notify.error(e?.message || "Couldn't load the schedules and pipelines.");
      setAttaching(null);
    }
  };

  const attach = async (category: 'schedule' | 'job', primitiveName: string) => {
    if (!currentProject) return;
    try {
      const res = await fetch(
        `/api/v1/primitives/attach-asset/${currentProject.id}/${category}/${encodeURIComponent(primitiveName)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ asset_key: assetKey }),
        },
      );
      const dataResp = await res.json();
      if (!res.ok) {
        notify.error(dataResp.detail || `Couldn't add it to that ${category === 'job' ? 'pipeline' : 'schedule'}`);
        return;
      }
      if (dataResp.updated) {
        // See PropertyPanel's attachAssetToExisting for why: attaching an
        // asset can still break the whole project (Dagster's all-or-
        // nothing definitions load), so validate and undo via the
        // mirrored detach-asset endpoint if so.
        const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
        const result = await validateProjectOrRollback(currentProject.id, async () => {
          await fetch(
            `/api/v1/primitives/detach-asset/${currentProject.id}/${category}/${encodeURIComponent(primitiveName)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ asset_key: assetKey }),
            },
          );
        });
        if (!result.ok) {
          notify.problem(`Adding "${assetKey}" to ${category} "${primitiveName}" would have broken the project, so it was undone:\n${result.error}`, { title: 'Change undone' });
          setAttaching(null);
          return;
        }
        notify.success(`Added ${stepTitle(assetKey)} to ${scheduleName(primitiveName)}.`);
      } else {
        notify.info(dataResp.message || `Already in ${category}.`);
      }
      await loadProject(currentProject.id);
      setAttaching(null);
    } catch (e: any) {
      notify.error(e?.message || "Couldn't add it.");
    }
  };

  const canWrite = !isCloud && !!onNewPrimitiveForAsset;

  return (
    // No overflow-hidden here (unlike most of these bordered cards) --
    // AutomationAddMenu's dropdown is an absolutely-positioned child, not a
    // portal, so clipping overflow also clipped the dropdown itself
    // whenever it extended past the card's bottom edge. The one child that
    // actually needs rounded corners (the attach-panel footer) rounds
    // itself instead, below.
    <div className="bg-white border border-gray-200 rounded-lg">
      <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-3 py-2">
        <div className="flex items-center gap-2">
          <Zap className="w-4 h-4 text-gray-500" />
          <h3 className="text-xs font-semibold text-gray-900">When it runs</h3>
        </div>
        {canWrite && (
          <AutomationAddMenu
            onNew={(c) => onNewPrimitiveForAsset?.(c, assetKey)}
            onAttach={openAttachMenu}
          />
        )}
      </div>
      <div className="p-3 space-y-3">
        <AutomationList
          label={`Pipelines (${jobs.length})`}
          empty="Not part of a pipeline."
          onAttach={canWrite ? () => openAttachMenu('job') : undefined}
          onNew={canWrite ? () => onNewPrimitiveForAsset?.('job', assetKey) : undefined}
          onEditItem={onEditItem}
          items={jobs.map((j: any) => ({
            key: j.name || String(j),
            primary: readable(typeof j === 'string' ? j : (j.name || 'Pipeline')),
            meta: null,
            component: j?.component,
          }))}
        />
        <AutomationList
          label={`Schedules (${schedules.length})`}
          empty="No schedule runs this."
          onAttach={canWrite ? () => openAttachMenu('schedule') : undefined}
          onNew={canWrite ? () => onNewPrimitiveForAsset?.('schedule', assetKey) : undefined}
          onEditItem={onEditItem}
          items={schedules.map((s: any) => ({
            key: s.name || String(s),
            primary: s.name ? scheduleName(s.name) : 'Schedule',
            meta: s.cron ? <span className="text-[11px] text-gray-500">{cronToWords(s.cron) ?? s.cron}</span> : null,
            component: s?.component,
          }))}
        />
        <AutomationList
          label={`Triggers (${sensors.length})`}
          empty="No trigger starts this."
          // Sensors don't have an attach-existing endpoint (a sensor's
          // asset targeting is defined in code, not YAML). "New" only.
          onNew={canWrite ? () => onNewPrimitiveForAsset?.('sensor', assetKey) : undefined}
          onEditItem={onEditItem}
          items={sensors.map((s: any) => ({
            key: s.name || String(s),
            primary: s.name ? readable(s.name) : 'Trigger',
            component: s?.component,
            meta: null,
          }))}
        />
      </div>

      {/* Attach menu -- lists existing schedules / jobs the user can
          pick to add this asset to. Rendered inside the card border
          with a bright header so it's obvious this is a picker, not a
          pre-selection. */}
      {attaching?.open && available && (() => {
        const items = attaching.category === 'schedule' ? available.schedules : available.jobs;
        const count = (items || []).length;
        return (
          <div className="border-t-2 border-blue-300 bg-blue-50/50 p-3 rounded-b-lg">
            <div className="flex items-center justify-between mb-2">
              <div className="text-[11px] font-semibold text-blue-900">
                Add it to {attaching.category === 'job' ? 'a pipeline' : 'a schedule'}
                <span className="ml-1.5 text-[10px] font-normal text-blue-700">
                  ({count})
                </span>
              </div>
              <button
                onClick={() => setAttaching(null)}
                className="text-[10px] text-blue-700 hover:text-blue-900 font-medium"
              >
                Cancel
              </button>
            </div>
            {count === 0 ? (
              <p className="text-xs text-gray-600 italic">
                There are no {attaching.category === 'schedule' ? 'schedules' : 'pipelines'} yet. Make one with <span className="font-medium">+ New</span> above.
              </p>
            ) : (
              <>
                <div className="space-y-1 max-h-52 overflow-y-auto">
                  {items.map((p: any) => (
                    <button
                      key={p.name}
                      onClick={() => attach(attaching.category, p.name)}
                      className="w-full flex items-center justify-between gap-2 text-left px-2 py-1.5 text-xs bg-white border border-blue-200 rounded hover:bg-white hover:border-blue-500 hover:shadow-sm transition"
                    >
                      <span className="text-gray-800 truncate">{scheduleName(p.name)}</span>
                      {p.cron && <span className="text-[11px] text-gray-500 flex-shrink-0">{cronToWords(p.cron) ?? p.cron}</span>}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        );
      })()}
    </div>
  );
}

function AutomationList({ label, empty, items, onAttach, onNew, onEditItem }: {
  label: string;
  empty: string;
  items: { key: string; primary: string; meta: React.ReactNode; component?: ComponentInstance }[];
  onAttach?: () => void;
  onNew?: () => void;
  /** Opens the listed schedule/job's OWN component editor (the same
   *  ComponentConfigModal PrimitivesManager's "Edit component" uses) --
   *  without this, a schedule/job that already targets the asset showed
   *  up read-only here with no way back to its cron/selection, even
   *  though editing it was always one click away from the Primitives tab. */
  onEditItem?: (component: ComponentInstance) => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[10px] uppercase tracking-wider text-gray-500 font-medium">{label}</div>
        {(onAttach || onNew) && (
          <div className="flex items-center gap-1">
            {onAttach && (
              <button
                onClick={onAttach}
                className="text-[10px] text-blue-700 hover:text-blue-900 font-medium"
                title="Add this to one you already have"
              >
                Add to…
              </button>
            )}
            {onNew && (
              <button
                onClick={onNew}
                className="text-[10px] text-blue-700 hover:text-blue-900 font-medium"
                title="Make a new one that runs this"
              >
                + New
              </button>
            )}
          </div>
        )}
      </div>
      {items.length === 0 ? (
        <p className="text-[11px] text-gray-500 italic">{empty}</p>
      ) : (
        <div className="space-y-0.5">
          {items.map((it) => {
            const canEdit = !!(onEditItem && it.component);
            return (
              <div
                key={it.key}
                onClick={canEdit ? () => onEditItem!(it.component!) : undefined}
                className={`flex items-center gap-2 text-[11px] group ${canEdit ? 'cursor-pointer hover:bg-gray-50 -mx-1 px-1 rounded' : ''}`}
                title={canEdit ? `Edit ${it.primary}` : undefined}
              >
                <span className="text-xs text-gray-700">{it.primary}</span>
                {it.meta}
                {canEdit && (
                  <Pencil className="w-2.5 h-2.5 text-gray-300 group-hover:text-gray-500 ml-auto flex-shrink-0" />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AutomationAddMenu({ onNew, onAttach }: {
  onNew: (c: 'schedule' | 'sensor' | 'job' | 'asset_check' | 'freshness_policy') => void;
  onAttach: (c: 'schedule' | 'job') => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium text-blue-700 hover:bg-blue-50 rounded"
      >
        <span className="text-sm leading-none">+</span> Add
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full mt-1 w-52 bg-white border border-gray-200 rounded shadow-lg z-20 text-xs">
            <div className="px-3 py-1.5 text-[9px] uppercase tracking-wider text-gray-500 font-medium border-b border-gray-100">Make a new one</div>
            {(['schedule', 'sensor', 'job', 'asset_check', 'freshness_policy'] as const).map((c) => (
              <button
                key={c}
                onClick={() => { onNew(c); setOpen(false); }}
                className="w-full text-left px-3 py-1.5 hover:bg-gray-50"
              >
                {{ schedule: 'Schedule', sensor: 'Trigger', job: 'Pipeline', asset_check: 'Check', freshness_policy: 'Late-data rule' }[c]}
              </button>
            ))}
            <div className="px-3 py-1.5 text-[9px] uppercase tracking-wider text-gray-500 font-medium border-t border-b border-gray-100">Use one you have</div>
            {(['schedule', 'job'] as const).map((c) => (
              <button
                key={c}
                onClick={() => { onAttach(c); setOpen(false); }}
                className="w-full text-left px-3 py-1.5 hover:bg-gray-50"
              >
                Add it to a {c === 'job' ? 'pipeline' : 'schedule'}…
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Auto Coverage modal -- fetches heuristic suggestions from the
 * backend, lets the user toggle which ones to apply, then batch-adds
 * them as EnhancedAssetCheck instances via /coverage-apply. High-
 * confidence suggestions (freshness, row-count anomaly, id uniqueness)
 * are pre-checked; per-column null_ratio suggestions require explicit
 * opt-in so we don't over-alert on nullable-by-design columns.
 */
export function AutoCoverageModal({ assetKey, onClose, onAdded }: { assetKey: string; onClose: () => void; onAdded?: () => void }) {
  const { currentProject, loadProject } = useProjectStore();
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<any[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  React.useEffect(() => {
    if (!currentProject) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    assetsApi.coverageSuggest(currentProject.id, assetKey).then((r) => {
      if (cancelled) return;
      setSuggestions(r.suggestions || []);
      setNote(r.note ?? null);
      // Pre-select high-confidence suggestions.
      const hi = new Set<string>();
      for (const s of r.suggestions || []) {
        if (s.confidence === 'high') hi.add(s.name);
      }
      setSelected(hi);
      setLoading(false);
    }).catch((e) => {
      if (cancelled) return;
      setError(e?.response?.data?.detail || e?.message || 'Failed to load suggestions.');
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [currentProject?.id, assetKey]);

  const close = () => { if (!applying) onClose(); };
  useEscape(close);
  const toggle = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  };
  const toggleAll = (want: boolean) => {
    setSelected(want ? new Set(suggestions.map((s: any) => s.name)) : new Set());
  };

  const apply = async () => {
    if (!currentProject || selected.size === 0) return;
    setApplying(true);
    try {
      const picked = suggestions.filter((s: any) => selected.has(s.name));
      const r = await assetsApi.coverageApply(currentProject.id, assetKey, picked);
      if (saidAsDraft(r)) { onClose(); return; }
      const failedNames = new Set((r.failed || []).map((f: any) => f.name));
      const appliedNames = picked.map((p: any) => p.name).filter((n: string) => !failedNames.has(n));

      if (appliedNames.length > 0) {
        // Each applied check writes a defs.yaml like any other monitor
        // component -- a bad config can break the whole project's load.
        // One validate call for the batch (not per-check), rolling back
        // every check this call just applied if so.
        const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
        const result = await validateProjectOrRollback(currentProject.id, async () => {
          for (const name of appliedNames) {
            try {
              await projectsApi.deleteMonitor(currentProject.id, { kind: 'enhanced_check', monitor_id: name });
            } catch (e) {
              console.error('Rollback: failed to delete monitor', name, e);
            }
          }
        });
        if (!result.ok) {
          await loadProject(currentProject.id);
          notify.problem(`These checks would have broken the project, so they were undone:\n${result.error}`, { title: 'Change undone' });
          return;
        }
      }

      if (r.applied > 0) {
        notify.success(`Added ${r.applied} check${r.applied === 1 ? '' : 's'} to ${assetKey}.`);
      }
      if (r.failed && r.failed.length > 0) {
        notify.error(`${r.failed.length} check${r.failed.length === 1 ? '' : 's'} couldn't be added:\n${r.failed.map((f: any) => f.error || f.name).join('\n')}`);
      }
      // The list of checks comes from the saved map, which doesn't know new files until the project is read again.
      if (r.applied > 0) await projectsApi.regenerateAssets(currentProject.id, false).catch(() => {});
      await loadProject(currentProject.id);
      onAdded?.();
      onClose();
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || "Couldn't add them.");
    } finally {
      setApplying(false);
    }
  };

  const groups: Record<string, any[]> = {};
  for (const s of suggestions) {
    (groups[s.check_kind] ||= []).push(s);
  }
  const KIND_LABEL: Record<string, string> = {
    freshness: 'Kept up to date',
    row_count: 'The number of rows',
    uniqueness: 'No repeats',
    not_null: 'No blanks',
    null_ratio: 'No blanks',
    accepted_range: 'Numbers that make sense',
    accepted_values: 'Only known values',
  };
  const KIND_ORDER = ['freshness', 'row_count', 'uniqueness', 'not_null', 'null_ratio', 'accepted_range', 'accepted_values'];

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-6" {...pressOutside(close)}>
      <div
        className="bg-white rounded-lg shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
              <Zap className="w-4 h-4 text-blue-600" />
              Suggested checks
            </h2>
            <p className="text-xs text-gray-500 mt-0.5">
              Checks that would suit <b className="font-medium">{stepTitle(assetKey)}</b>
            </p>
          </div>
          <button onClick={onClose} className="p-1 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {loading && (
            <div className="text-center py-8 text-gray-500">
              <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2" />
              <p className="text-sm">Looking at its data…</p>
            </div>
          )}
          {error && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded text-sm text-rose-800">
              {error}
            </div>
          )}
          {!loading && !error && suggestions.length === 0 && (
            <div className="text-center py-8 text-gray-500">
              <p className="text-sm">Nothing to add. It's already well checked.</p>
            </div>
          )}
          {!loading && !error && suggestions.length > 0 && (
            <>
              {note && <p className="mb-3 rounded-md bg-gray-50 px-3 py-2 text-xs text-gray-700">{note}</p>}
              <div className="flex items-center justify-between mb-3 text-xs">
                <span className="text-gray-600">
                  {selected.size} of {suggestions.length} selected
                </span>
                <div className="flex items-center gap-2">
                  <button onClick={() => toggleAll(true)} className="text-blue-700 hover:text-blue-900 font-medium">Select all</button>
                  <span className="text-gray-300">|</span>
                  <button onClick={() => toggleAll(false)} className="text-blue-700 hover:text-blue-900 font-medium">Select none</button>
                </div>
              </div>
              {KIND_ORDER.filter((k) => groups[k]?.length).map((kind) => (
                <div key={kind} className="mb-5">
                  <div className="text-[10px] uppercase tracking-wider text-gray-500 font-medium mb-2">
                    {KIND_LABEL[kind] || kind} ({groups[kind].length})
                  </div>
                  <div className="space-y-1.5">
                    {groups[kind].map((s: any) => (
                      <label
                        key={s.name}
                        className={`flex items-start gap-2 p-2 rounded border cursor-pointer transition ${
                          selected.has(s.name)
                            ? 'bg-blue-50/60 border-blue-300'
                            : 'bg-white border-gray-200 hover:border-gray-300'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={selected.has(s.name)}
                          onChange={() => toggle(s.name)}
                          className="mt-0.5"
                        />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-medium text-gray-900">{s.description}</span>
                            {s.confidence === 'high' && (
                              <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200">
                                recommended
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-gray-500 mt-0.5">{s.rationale}</div>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>

        <div className="px-5 py-3 border-t border-gray-200 flex items-center justify-between">
          <p className="text-[11px] text-gray-500">You can change or delete them later on the Monitors page.</p>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded">Cancel</button>
            <button
              onClick={apply}
              disabled={applying || loading || selected.size === 0}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
            >
              {applying ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
              {applying ? 'Adding…' : (selected.size === 1 ? 'Add 1 check' : `Add ${selected.size} checks`)}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function currentProjectHintFrom(cp: any): string | null {
  if (!cp?.is_dagster_plus) return null;
  return `${cp.dagster_plus_org}${cp.dagster_plus_deployment ? '/' + cp.dagster_plus_deployment : ''}`;
}

function EditField({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <label className="block text-[10px] uppercase tracking-wider text-gray-500 font-medium">{label}</label>
      {children}
      {hint && <div className="text-[10px] text-gray-400 italic">{hint}</div>}
    </div>
  );
}

function ChipEditor({ items, setItems, placeholder, tone, icon, mono }: {
  items: string[];
  setItems: (next: string[]) => void;
  placeholder: string;
  tone: PillTone;
  icon?: React.ComponentType<{ className?: string }>;
  mono?: boolean;
}) {
  const [input, setInput] = useState('');
  const add = () => {
    const v = input.trim();
    if (!v) return;
    if (items.includes(v)) { setInput(''); return; }
    setItems([...items, v]);
    setInput('');
  };
  const remove = (v: string) => setItems(items.filter((x) => x !== v));
  return (
    <div className="space-y-1">
      {items.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {items.map((it) => (
            <span
              key={it}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded border ${mono ? 'font-mono' : 'font-medium'} ${PILL_TONE[tone]}`}
            >
              {icon && React.createElement(icon, { className: 'w-3 h-3 flex-shrink-0' })}
              <span>{it}</span>
              <button
                onClick={() => remove(it)}
                className="ml-0.5 opacity-60 hover:opacity-100"
                title="Remove"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } }}
        onBlur={add}
        placeholder={placeholder}
        className="w-full text-xs border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500"
      />
    </div>
  );
}

// ---------- Small helper components ----------

function Section({ title, icon, headerRight, compact, children }: {
  title: string;
  icon?: React.ReactNode;
  headerRight?: React.ReactNode;
  compact?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
      <div className={`flex items-center justify-between gap-2 border-b border-gray-100 ${compact ? 'px-3 py-2' : 'px-4 py-3'}`}>
        <div className="flex items-center gap-2">
          {icon}
          <h3 className={`font-semibold text-gray-900 ${compact ? 'text-xs' : 'text-sm'}`}>{title}</h3>
        </div>
        {headerRight}
      </div>
      <div className={compact ? 'p-3 space-y-2' : 'p-4'}>
        {children}
      </div>
    </div>
  );
}

function Kpi({ label, value, tone }: { label: React.ReactNode; value: string | number; tone?: 'success' | 'error' | 'neutral' | 'warning' }) {
  const toneStyle = tone === 'success' ? 'text-emerald-700'
    : tone === 'error' ? 'text-rose-700'
    : tone === 'warning' ? 'text-amber-700'
    : 'text-gray-900';
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-gray-500 font-medium">{label}</div>
      <div className={`text-sm font-semibold mt-1 ${toneStyle}`}>{value}</div>
    </div>
  );
}

function DefRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 py-1">
      <div className="text-[10px] uppercase tracking-wider text-gray-500 font-medium flex-shrink-0 pt-0.5 w-24">{label}</div>
      <div className="flex-1 min-w-0 text-right text-sm text-gray-800">{value}</div>
    </div>
  );
}

// Consistent pill styling across the definition section. Same height,
// same font size, same padding -- only the tone (background/border
// color) and optional leading icon differ. Kinds, group, tags, and
// owners now all render as Pills so they line up visually.
type PillTone = 'blue' | 'indigo' | 'purple' | 'gray' | 'amber' | 'emerald';
const PILL_TONE: Record<PillTone, string> = {
  blue:    'bg-blue-50 border-blue-200 text-blue-700',
  indigo:  'bg-indigo-50 border-indigo-200 text-indigo-700',
  purple:  'bg-purple-50 border-purple-200 text-purple-700',
  gray:    'bg-gray-100 border-gray-200 text-gray-700',
  amber:   'bg-amber-50 border-amber-200 text-amber-700',
  emerald: 'bg-emerald-50 border-emerald-200 text-emerald-700',
};

function Pill({ tone, icon: Icon, mono, children }: {
  tone: PillTone;
  icon?: React.ComponentType<{ className?: string }>;
  mono?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded border ${mono ? 'font-mono' : 'font-medium'} ${PILL_TONE[tone]}`}>
      {Icon && <Icon className="w-3 h-3 flex-shrink-0" />}
      <span className="truncate">{children}</span>
    </span>
  );
}

function PillList({ items, tone, icon, mono }: {
  items: string[];
  tone: PillTone;
  icon?: React.ComponentType<{ className?: string }>;
  mono?: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-1 justify-end">
      {items.map((it) => (
        <Pill key={it} tone={tone} icon={icon} mono={mono}>{it}</Pill>
      ))}
    </div>
  );
}

function formatRelative(iso: string): string {
  try {
    const then = new Date(iso).getTime();
    if (isNaN(then)) return iso;
    const diff = Date.now() - then;
    if (diff < 60_000) return 'just now';
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h ago`;
    if (diff < 30 * 86400_000) return `${Math.floor(diff / 86400_000)}d ago`;
    return new Date(iso).toLocaleDateString();
  } catch {
    return iso;
  }
}


function formatFreshnessDuration(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d${hours > 0 ? ` ${hours}h` : ''}`;
  if (hours > 0) return `${hours}h${minutes > 0 ? ` ${minutes}m` : ''}`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.round(seconds)}s`;
}
