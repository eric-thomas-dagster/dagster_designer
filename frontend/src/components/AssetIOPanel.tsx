import { keptOrTable, stillGood, NOT_ROWS, NOTHING_KEPT, orLastRun, recordedRows } from '@/lib/lastRunRows';
import { CellValue } from './CellValue';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { X, FileText, CheckCircle2, Wand2, Maximize2, ChevronRight, Table as TableIcon, Play, Loader2, AlertCircle, BarChart3 } from 'lucide-react';
import { LiveRows } from './LiveRows';
import { SiteView } from './SiteView';
import { assetsApi, projectsApi, partitionsApi, resultsApi, type AssetDataPreview } from '@/services/api';
import { notify } from './Notifications';
import { ColumnHeaderSummary, ColumnProfileStrip, ColumnStatsToggle, useColumnStatsExpanded } from './ColumnProfileStrip';
import { ColumnProfilePanel } from './ColumnProfilePanel';
import { extractMaterializeErrorMessage } from '@/lib/materializeError';
import { startRun } from '@/lib/runningAssets';
import { ASSETS_RAN_EVENT, fileNameOf, openRunResult } from '@/lib/runResult';
import { friendlyError } from '@/lib/friendlyError';
import { useDockHeight } from '@/hooks/useDockHeight';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { useProjectStore } from '@/hooks/useProject';
import { stepTitle, useStepTitle } from '@/lib/stepTitle';
import { isAgentFlow } from '@/lib/agentFlow';
import { drawsAGraph, pictureFrom } from '@/lib/graphPicture';
import { AskedHere } from './AgentApprovals';
import { AgentAnswerView, ReturnedValue } from './AgentAnswerView';
import { GraphPictureView } from './GraphPictureView';
import { mediaIn } from '@/lib/mediaFiles';
import { MediaStrip } from './MediaStrip';
import { isKnowledgeBase } from '@/lib/knowledgePreview';
import { KnowledgeBaseView } from './KnowledgeBaseView';

interface AssetIOPanelProps {
  projectId: string;
  selectedAssetKey: string | null;
  /** Upstream asset keys derived from the graph edges terminating at the selected node. */
  upstreamKeys: string[];
  /** Open the full-screen DataPreviewModal on a specific asset in view /
   *  transform / profile mode. */
  onOpenPreview: (assetKey: string, mode: 'view' | 'transform' | 'profile') => void;
  /** Open the run dialog for a partitioned asset -- Run handles this itself
   *  for unpartitioned assets, but a partitioned one needs a partition
   *  picked, which only the run dialog offers. */
  onOpenRunDialog: (assetKey: string) => void;
  /** User closed / dismissed the panel. */
  onClose: () => void;
}

/**
 * Docked bottom panel that shows compact previews of the selected asset's
 * input(s) and output — inspired by Lakeflow Designer. Auto-loads via the
 * backend preview cache so clicking around is snappy. Buttons in the header
 * hand off to the full DataPreviewModal for transform-authoring or a
 * larger-row view.
 */
export function AssetIOPanel({
  projectId,
  selectedAssetKey,
  upstreamKeys,
  onOpenPreview,
  onOpenRunDialog,
  onClose,
}: AssetIOPanelProps) {
  const [activeSide, setActiveSide] = useState<'input' | 'output'>('output');
  const [activeInput, setActiveInput] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<'table' | 'profile'>('table');
  const nodes = useProjectStore((s) => s.currentProject?.graph.nodes);
  const nameOf = (key: string) => stepTitle(key, nodes?.find((n) => (n.data?.asset_key || n.id) === key)?.data?.source_component as string | undefined);
  const [sampleLimit, setSampleLimit] = useState<number>(100);
  const { height, onMouseDown } = useDockHeight();

  // When selection changes, default to Output tab and reset input focus.
  useEffect(() => {
    setActiveSide('output');
    setActiveInput(upstreamKeys[0] ?? null);
  }, [selectedAssetKey, upstreamKeys.join('|')]);

  // On Dagster+ a step's rows can't be read, so there is only something to show when its last run kept a sample.
  const deployed = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  const cache = useQueryClient();
  const { data: kept } = useQuery({
    queryKey: ['asset-preview', projectId, selectedAssetKey, sampleLimit], queryFn: async () => stillGood(cache.getQueryData(['asset-preview', projectId, selectedAssetKey, sampleLimit]), await keptSample(projectId, selectedAssetKey!)), enabled: deployed && !!selectedAssetKey, staleTime: 30_000,
  });

  if (!selectedAssetKey || (deployed && (!kept || kept === NOTHING_KEPT))) return null;

  const currentAssetKey =
    activeSide === 'output' ? selectedAssetKey : activeInput ?? selectedAssetKey;
  // A graph is a picture and a knowledge base something to ask. Their rows would mean running the step again, AI calls and all.
  const componentType = (nodes?.find((n) => ((n.data as any)?.asset_key || n.id) === currentAssetKey)?.data as any)?.component_type;
  // A task of a job writes it somewhere of its own, which Designer can't read.
  if (/task_?graph_?job/i.test(String(componentType ?? ''))) return null;
  const ownView = deployed ? null : drawsAGraph(componentType) ? 'picture' : isKnowledgeBase(componentType) ? 'knowledge' : isAgentFlow(componentType) ? 'answer' : null;

  return (
    <div
      className="flex-shrink-0 border-t border-gray-200 bg-white flex flex-col shadow-[0_-2px_8px_rgba(0,0,0,0.04)]"
      style={{ height }}
    >
      {/* Drag handle to resize */}
      <div
        onMouseDown={onMouseDown}
        className="h-1 cursor-row-resize bg-gray-100 hover:bg-primary/40 transition-colors"
      />

      {/* Header */}
      <div className="flex-shrink-0 flex items-center border-b border-gray-200 px-3 py-1.5 gap-2">
        <div className="flex items-center gap-1">
          {upstreamKeys.length > 0 && (
            <button
              onClick={() => setActiveSide('input')}
              className={`px-2.5 py-1 text-xs rounded-md ${
                activeSide === 'input'
                  ? 'bg-primary/10 text-primary font-medium'
                  : 'text-gray-600 hover:bg-gray-100'
              }`}
            >
              Input
              {upstreamKeys.length > 0 && (
                <span className="ml-1 text-gray-400">{upstreamKeys.length}</span>
              )}
            </button>
          )}
          <button
            onClick={() => setActiveSide('output')}
            className={`px-2.5 py-1 text-xs rounded-md ${
              activeSide === 'output'
                ? 'bg-primary/10 text-primary font-medium'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            Output
          </button>
        </div>

        <div className="text-xs text-gray-400 truncate flex-1 flex items-center gap-1 min-w-0">
          <ChevronRight className="w-3 h-3 flex-shrink-0" />
          <span className="truncate" title={currentAssetKey ?? undefined}>{currentAssetKey ? nameOf(currentAssetKey) : null}</span>
        </div>

        <div className="flex items-center gap-1 flex-shrink-0">
          {!ownView && (<>
          {/* Table / Profile view toggle — shares one preview fetch. */}
          <div className="flex items-center gap-0.5 bg-gray-100 rounded p-0.5 mr-1">
            <button
              onClick={() => setActiveView('table')}
              className={`flex items-center gap-1 px-2 py-0.5 text-[11px] rounded ${
                activeView === 'table' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600'
              }`}
              title="Rows and columns"
            >
              <TableIcon className="w-3 h-3" />
              <span className="hidden xl:inline">Table</span>
            </button>
            <button
              onClick={() => setActiveView('profile')}
              className={`flex items-center gap-1 px-2 py-0.5 text-[11px] rounded ${
                activeView === 'profile' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600'
              }`}
              title="What is in each column"
            >
              <BarChart3 className="w-3 h-3" />
              <span className="hidden xl:inline">Profile</span>
            </button>
          </div>

          {/* Sample-size selector — always visible so buttons don't shift
              when toggling between Table and Profile. Bigger samples give
              more accurate distributions but take longer to load. Also
              useful in Table mode: the mini-profile strips in the column
              headers get more data to work with. */}
          {!deployed && <select
            value={sampleLimit}
            onChange={(e) => setSampleLimit(parseInt(e.target.value, 10))}
            className="text-[11px] border border-gray-300 rounded px-1 py-0.5 mr-1"
            title="Sample size fetched from the backend"
          >
            <option value={100}>100 rows</option>
            <option value={500}>500 rows</option>
            <option value={1000}>1k rows</option>
            <option value={5000}>5k rows</option>
            <option value={10000}>10k rows</option>
          </select>}

          {!deployed && <><button
            onClick={() => onOpenPreview(currentAssetKey, 'transform')}
            className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-violet-700 bg-violet-50 border border-violet-200 hover:bg-violet-100 hover:border-violet-300 rounded"
            title="Clean, reshape, or filter this data — saves as a real pipeline step (in-warehouse SQL when the source is warehouse-backed, pandas otherwise)"
          >
            <Wand2 className="w-3.5 h-3.5" />
            Transform
          </button>
          <button
            onClick={() => onOpenPreview(currentAssetKey, activeView === 'profile' ? 'profile' : 'view')}
            className="flex items-center gap-1 px-2 py-1 text-xs text-gray-700 hover:bg-gray-100 rounded"
            title="Open a bigger view with more rows"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            {/* Icon only on small windows, where the graph pane is narrow */}
            <span className="hidden xl:inline">Preview more</span>
          </button></>}
          </>)}
          <button
            onClick={onClose}
            className="p-1 text-gray-400 hover:text-gray-600 rounded"
            title="Close panel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Input sub-tabs — only visible on Input side with multiple upstreams */}
      {activeSide === 'input' && upstreamKeys.length > 1 && (
        <div className="flex-shrink-0 flex items-center gap-1 px-3 py-1 border-b border-gray-100 overflow-x-auto">
          {upstreamKeys.map((k) => (
            <button
              key={k}
              onClick={() => setActiveInput(k)}
              className={`px-2 py-0.5 text-[11px] rounded whitespace-nowrap ${
                activeInput === k
                  ? 'bg-gray-100 text-gray-900'
                  : 'text-gray-500 hover:bg-gray-50'
              }`}
            >
              {nameOf(k)}
            </button>
          ))}
        </div>
      )}

      {/* Body — preview table OR profile view for the current asset */}
      <div className="flex-1 overflow-auto min-h-0">
        <PreviewTable
          projectId={projectId}
          assetKey={currentAssetKey}
          view={ownView ?? activeView}
          sampleLimit={sampleLimit}
          onOpenRunDialog={onOpenRunDialog}
        />
      </div>
    </div>
  );
}

const keptSample = async (projectId: string, assetKey: string) =>
  keptOrTable((await assetsApi.getAssetEvents(projectId, assetKey, 1)).events, () => assetsApi.liveTable(projectId, assetKey));

/**
 * Compact preview table — reuses the same /assets/{id}/{key}/preview endpoint
 * that DataPreviewModal uses, so it hits the same backend cache.
 */
function PreviewTable({
  projectId,
  assetKey,
  view,
  sampleLimit,
  onOpenRunDialog,
}: {
  projectId: string;
  assetKey: string;
  view: 'table' | 'profile' | 'picture' | 'knowledge' | 'answer';
  sampleLimit: number;
  onOpenRunDialog: (assetKey: string) => void;
}) {
  // Drawn from its own data, so the rows aren't read for it.
  const ownView = view === 'picture' || view === 'knowledge' || view === 'answer';
  const [running, setRunning] = useState(false);
  const cache = useQueryClient();
  const title = useStepTitle(assetKey);
  const [statsExpanded, setStatsExpanded] = useColumnStatsExpanded();
  const [materializeError, setMaterializeError] = useState<string | null>(null);
  const installing = useProjectStore((s) => s.dependencyInstallStatus === 'installing');

  // Set just before a refetch that must skip the backend's preview cache (after a run, the cached answer is stale).
  const skipServerCache = useRef(false);
  const { simple } = useSimpleMode();
  const deployed = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  const { data: live, isFetching, error, refetch } = useQuery({
    queryKey: ['asset-preview', projectId, assetKey, sampleLimit],
    queryFn: async (): Promise<AssetDataPreview> => {
      const noCache = skipServerCache.current;
      skipServerCache.current = false;
      if (deployed) return stillGood(cache.getQueryData(['asset-preview', projectId, assetKey, sampleLimit]), await keptSample(projectId, assetKey));
      const r = await assetsApi.previewData(projectId, assetKey, { sampleLimit, noCache });
      return orLastRun(r, () => resultsApi.asset(projectId, assetKey, 1), () => resultsApi.saved(projectId, assetKey, sampleLimit), async () => recordedRows((await assetsApi.getAssetEvents(projectId, assetKey, 1)).events));
    },
    // Backend cache already handles TTL; keep react-query in sync by not
    // caching too aggressively on the client — 30s is enough to smooth
    // rapid selection changes without going stale.
    staleTime: 30_000,
    // The picture comes from the last build; reading the rows would be a second, slower look at the same thing.
    enabled: !ownView,
  });
  // The rows shown last time come back at once; the read above replaces them when it finishes.
  const { data: saved, isLoading: savedLoading } = useQuery({
    queryKey: ['asset-preview-saved', projectId, assetKey, sampleLimit],
    queryFn: () => assetsApi.previewSaved(projectId, assetKey, sampleLimit).catch(() => null),
    enabled: !live && !ownView && !deployed,
    staleTime: 0,
    gcTime: 0,
  });
  const data = live ?? saved ?? undefined;
  const isLoading = !data && (isFetching || savedLoading);
  // The file this step wrote, and its last run: a step that sends or saves something has no rows of its own.
  const { data: result, refetch: refetchResult } = useQuery({
    queryKey: ['asset-result-info', projectId, assetKey],
    queryFn: () => resultsApi.asset(projectId, assetKey, 1).catch(() => null),
    staleTime: 10_000,
  });
  const { data: picture, isLoading: pictureLoading, refetch: refetchPicture } = useQuery({
    queryKey: ['graph-picture', projectId, assetKey],
    queryFn: async () => {
      // Dagster knows the newest build, wherever it was started. When it isn't running, use the last one started here.
      const { events } = await assetsApi.getAssetEvents(projectId, assetKey, 1).catch(() => ({ events: [] }));
      const recorded = events.find((e) => e.kind === 'materialization')?.metadata
        ?? (await resultsApi.asset(projectId, assetKey, 1).catch(() => null))?.last_run?.metadata;
      return pictureFrom(recorded);
    },
    enabled: view === 'picture',
    staleTime: 10_000,
  });
  const files = (result?.files ?? []).filter((f) => f.exists);
  const showDetails = () => openRunResult([assetKey], { popup: true });

  // A run started elsewhere (the toolbar's Materialize, the run dialog) succeeded: show its rows, not the cached error.
  useEffect(() => {
    const onRan = (e: Event) => {
      const keys: string[] = (e as CustomEvent).detail?.assetKeys ?? [];
      if (keys.length === 0 || keys.includes(assetKey)) {
        setMaterializeError(null);
        skipServerCache.current = true;
        if (!ownView) void refetch();
        void refetchResult();
        if (view === 'picture') void refetchPicture();
      }
    };
    window.addEventListener(ASSETS_RAN_EVENT, onRan);
    return () => window.removeEventListener(ASSETS_RAN_EVENT, onRan);
  }, [assetKey, view, ownView, refetch, refetchResult, refetchPicture]);

  const isNotMaterialized = useMemo(() => {
    const msg = data?.error || (error instanceof Error ? error.message : '');
    if (!msg) return false;
    return (
      /run to here/i.test(msg) ||
      /only runs when you say so/i.test(msg) ||
      /not materialized/i.test(msg) ||
      /couldn.?t find materialized/i.test(msg) ||
      /does not exist/i.test(msg)
    );
  }, [data, error]);

  const handleRun = async () => {
    const finished = startRun(projectId, assetKey);
    if (!finished) return;
    setRunning(true);
    setMaterializeError(null);
    try {
      if (await partitionsApi.isPartitioned(projectId, assetKey)) {
        onOpenRunDialog(assetKey);
        return;
      }
      const r = await projectsApi.materialize(projectId, [`+${assetKey}`]);
      if (!r.success) {
        const message = extractMaterializeErrorMessage(r.stdout, r.stderr);
        setMaterializeError(message);
        notify.error(`${title} didn’t run. The reason is below.`);
        return;
      }
      notify.success(`${title} ran.`);
      skipServerCache.current = true;
      void refetchResult();
      if (view === 'picture') await refetchPicture();
      else if (view === 'table' || view === 'profile') await refetch();
      else window.dispatchEvent(new CustomEvent(ASSETS_RAN_EVENT, { detail: { assetKeys: [assetKey] } }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setMaterializeError(msg);
      notify.error(`${title} didn’t run: ${msg}`);
    } finally {
      finished();
      setRunning(false);
    }
  };

  const runPrompt = (
    <div className="flex flex-col items-center justify-center py-6 px-4 text-center text-xs gap-2">
        <TableIcon className="w-6 h-6 text-gray-300" />
        <div className="text-gray-600">{view === 'picture' ? 'No picture yet. Run this step to see what it finds.' : view === 'knowledge' ? 'Not built yet. Run this step to fill it.' : view === 'answer' ? 'No answer yet. Run this step to see what it says.' : simple ? 'Nothing to show yet. Run this step to see its data.' : "No data yet — asset hasn't been materialized."}</div>
        <button
          onClick={handleRun}
          disabled={running}
          className="mt-1 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-primary text-primary-foreground rounded hover:bg-accent disabled:opacity-60"
        >
          {running ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Running…
            </>
          ) : (
            <>
              <Play className="w-3.5 h-3.5 fill-current" />
              {simple ? 'Run this step' : 'Run to here'}
            </>
          )}
        </button>
        {materializeError && (
          <div className="mt-3 w-full max-w-2xl text-left bg-red-50 border border-red-200 rounded p-2.5">
            <div className="flex items-start gap-2">
              <AlertCircle className="w-3.5 h-3.5 text-red-600 flex-shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <div className="text-[11px] font-semibold text-red-900 mb-1">
                  The last run failed
                </div>
                <pre className="text-[10px] text-red-700 whitespace-pre-wrap font-mono overflow-x-auto">
                  {materializeError}
                </pre>
              </div>
            </div>
          </div>
        )}
      </div>
  );

  const outOfDate = result?.last_run?.settings_changed && (ownView || data?.from_last_run);

  const content = () => {
  if (view === 'knowledge') return <KnowledgeBaseView projectId={projectId} assetKey={assetKey} empty={runPrompt} />;
  if (view === 'answer') return <AskedHere key={assetKey} projectId={projectId} assetKey={assetKey} otherwise={<AgentAnswerView projectId={projectId} assetKey={assetKey} empty={runPrompt} />} />;
  if (view === 'picture' && picture && picture.nodes.length > 0) return <GraphPictureView picture={picture} title={assetKey} />;

  if (result?.site && (view === 'table' || view === 'profile')) return <SiteView address={result.site} name={assetKey} madeAt={result.last_run?.ts} />;

  if (isLoading || (view === 'picture' && pictureLoading)) {
    return (
      <div className="flex items-center justify-center py-8 text-gray-500 text-xs gap-2">
        <Loader2 className="w-4 h-4 animate-spin" />
        {installing ? 'Getting this new project ready, up to a minute the first time…' : view === 'picture' ? 'Getting the picture…' : 'Getting the rows…'}
      </div>
    );
  }

  if (view === 'picture' && picture) {
    return <div className="py-8 text-center text-xs text-gray-600">The last run found nothing to draw. Try a stronger model, or leave “What to look for” empty.</div>;
  }

  if (deployed && data?.live_table && !data.success) return <LiveRows key={data.live_table} projectId={projectId} table={data.live_table} onRows={(rows) => cache.setQueryData(['asset-preview', projectId, assetKey, sampleLimit], { ...rows, sample: true, live_table: data.live_table, live_run: data.live_run })} />;
  if (data === NOT_ROWS) return <div className="px-4 py-8 text-center text-xs text-gray-600">Its last run kept a sample, but it can’t be shown as rows here. You can see it in Dagster, with that run.</div>;
  if (data === NOTHING_KEPT) return <div className="px-4 py-8 text-center text-xs text-gray-600">No sample rows were kept with its last run. Turn on “Keep a preview of the result” in its settings, and they show here after the next run.</div>;

  if (view === 'picture' || isNotMaterialized || (data && !data.success && data.error)) {
    if (view === 'picture' || (isNotMaterialized && files.length === 0 && !(/only runs when you say so/i.test(data?.error ?? '') && result?.last_run?.status === 'success'))) {
      return (
        runPrompt
      );
    }
    if (files.length > 0 || result?.last_run?.status === 'success') {
      return (
        <div className="m-3 flex items-start gap-2 rounded border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
          <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-600" />
          <div>
            <div className="font-medium">
              {files.length > 0 ? `This step saved ${files.map((f) => fileNameOf(f.path)).join(', ')}.` : 'This step ran. It doesn’t make a table, so there are no rows to show.'}
            </div>
            <button onClick={showDetails} className="mt-1 font-medium text-emerald-800 underline">See what it did</button>
          </div>
        </div>
      );
    }
    const problem = friendlyError(data?.error || 'Preview failed.');
    return (
      <div className="flex items-start gap-2 p-4 text-xs text-red-700 bg-red-50 border border-red-200 rounded m-3">
        <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
        <div className="min-w-0">
          <div>{simple ? problem.summary : data?.error || 'Preview failed.'}</div>
          {simple && problem.hint && <div className="mt-0.5">{problem.hint}</div>}
        </div>
      </div>
    );
  }

  const media = data?.success ? mediaIn(data.columns ? { columns: data.columns, rows: data.data ?? [] } : null, data.value) : [];
  if (data?.success && !data.columns && data.value != null) return <><div className="px-3 pt-3"><MediaStrip projectId={projectId} files={media} at={result?.last_run?.ts} small /></div><ReturnedValue value={data.value} /></>;

  if (!data || !data.success || !data.data || !data.columns) {
    return (
      <div className="text-center py-8 text-gray-400 text-xs">
        No preview available.
      </div>
    );
  }

  if (view === 'profile') {
    return (
      <ColumnProfilePanel
        rows={data.data}
        columns={data.columns}
        dtypes={data.dtypes ?? undefined}
        totalRows={data.row_count ?? data.data.length}
      />
    );
  }

  // Show whatever was sampled — the user picked the size via the header
  // selector. The panel is scrollable so bigger samples are fine.
  const previewRows = data.data;

  return (
    <div className="p-2">
      <MediaStrip projectId={projectId} files={media} at={result?.last_run?.ts} small />
      <div className="mb-1.5 flex items-center gap-2 text-[11px] text-gray-500">
        <span>{data.row_count?.toLocaleString() ?? '?'} rows</span>
        <span>·</span>
        <span>{data.column_count} columns</span>
        <span className="flex-shrink-0"><ColumnStatsToggle expanded={statsExpanded} onChange={setStatsExpanded} /></span>
        {data.from_last_run && <span title="What it saved the last time it ran. Looking at it here doesn’t run it again.">· {data.sample ? 'a few rows kept from its last run' : 'from its last run'}</span>}
        {isFetching && (
          <span className="inline-flex items-center gap-1 text-gray-400">
            <Loader2 className="h-3 w-3 animate-spin" /> Checking for newer data…
          </span>
        )}
        {!isFetching && !live && data.saved_at && (
          <span className="text-amber-700">Couldn’t refresh. These rows are from {new Date(data.saved_at).toLocaleString()}.</span>
        )}
        {files.length > 0 && (
          <button onClick={showDetails} className="inline-flex min-w-0 items-center gap-1 text-emerald-700 hover:underline" title={files[0].path}>
            <FileText className="h-3 w-3 flex-shrink-0" />
            <span className="truncate">Saved to {fileNameOf(files[0].path)}</span>
          </button>
        )}
        {(data as any).source && (
          <>
            <span>·</span>
            <span className="font-mono truncate">{(data as any).source}</span>
          </>
        )}
      </div>
      <table className="min-w-full text-xs border border-gray-200">
        <thead className="bg-gray-50 sticky top-0">
          <tr>
            {data.columns.map((c) => (
              <th
                key={c}
                className="px-2 py-1 text-left font-medium text-gray-700 border-b border-gray-200 whitespace-nowrap align-top"
              >
                <div className="flex flex-col">
                  <span>{c}</span>
                  {statsExpanded && data.dtypes?.[c] && (
                    <span className="text-[9px] text-gray-400 font-normal" title={data.dtypes[c]}>
                      {columnTypeWord(data.dtypes[c]) ?? data.dtypes[c]}
                    </span>
                  )}
                  {data.data && (statsExpanded ? (
                    <ColumnProfileStrip
                      rows={data.data}
                      column={c}
                      dtype={data.dtypes?.[c]}
                      compact
                    />
                  ) : (
                    <ColumnHeaderSummary rows={data.data} column={c} dtype={data.dtypes?.[c]} />
                  ))}
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {previewRows.map((row, i) => (
            <tr key={i} className={i % 2 === 0 ? 'bg-white' : 'bg-gray-50/50'}>
              {data.columns!.map((c) => {
                const v = row[c];
                return (
                  <td
                    key={c}
                    className="px-2 py-1 border-b border-gray-100 text-gray-800 max-w-xs truncate"
                  >
                    <CellValue value={v} column={c} />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  };

  return (
    <>
      {outOfDate && (
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900">
          <AlertCircle className="h-3.5 w-3.5 flex-shrink-0 text-amber-600" />
          <span>Settings changed since this run, so this can be out of date.</span>
          <button onClick={handleRun} disabled={running} className="ml-auto inline-flex flex-shrink-0 items-center gap-1 font-medium underline disabled:opacity-60">
            {running && <Loader2 className="h-3 w-3 animate-spin" />}{running ? 'Running…' : 'Run again'}
          </button>
        </div>
      )}
      {content()}
    </>
  );
}
import { columnTypeWord } from '@/lib/columnType';
