import { Fragment, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Pencil, Download, CheckCircle2, AlertTriangle, Play, Activity, TrendingUp, Loader2, XCircle, Layers, CalendarClock, Clock, Tag, Lock, Radar } from 'lucide-react';
import { PageHeader } from './PageHeader';
import { SortableTh } from './SortableTh';
import { useProjectStore } from '@/hooks/useProject';
import { assetsApi, projectsApi, partitionsApi, type IngestionEvent, type BackfillRequest } from '@/services/api';
import { AiAssistantPanel } from './AiAssistantPanel';
import { notify } from './Notifications';
import { AddDataDialog } from './AddDataDialog';
import type { IngestionPrefill } from '../lib/ingestionWizardFlow';
import { IngestionDetailPage } from './IngestionDetailPage';
import { KIND_META, formatRelative, type SourceKind } from './ingestionShared';
import type { ConfigureAuthoringPayload } from './AddComponentModal';
import { PartitionBackfill } from './PartitionBackfill';
import type { ComponentInstance, GraphNode } from '@/types';
import { describeWhen, whenOf } from '@/lib/quickSchedule';
import { useGroupByCodeLocation } from '@/hooks/useGroupByCodeLocation';
import { GroupByLocationToggle } from './GroupByLocationToggle';

interface IngestionsPanelProps {
  onAddDataSource: (componentType: string, prefill?: IngestionPrefill) => void;
  /** Dagster+ projects route "Add data" through the sandbox instead --
   *  see AddDataDialog's onCloudSourcePicked. Forwarded straight to
   *  App.tsx's setDraftAuthoring so it reuses the same
   *  ComponentConfigModal(mode="draft") + Promote-to-PR/Publish flow
   *  AddComponentModal already drives. */
  onAddCloudDataSource?: (payload: ConfigureAuthoringPayload) => void;
  onEditComponent: (component: ComponentInstance) => void;
  /** AI Assistant insight chips reference asset keys -- lets a click jump
   * to that asset in the graph instead of doing nothing. */
  onOpenAsset?: (assetKey: string) => void;
  /** Opens a run in the Runs tab's own detail view (RunDetailPage) --
   *  lets the "Recent runs" drawer list be more than a dead end now that
   *  local materializes/backfills carry a real run_id. */
  onOpenRun?: (runId: string) => void;
  /** Routes "New schedule/job" (from the ingestion detail page's
   *  Automation card) to App.tsx's TemplateBuilder, pre-targeted at that
   *  ingestion's asset key -- same wiring PropertyPanel/AssetDetailPage
   *  already use for every other asset. */
  onNewPrimitiveForAsset?: (category: 'schedule' | 'job' | 'sensor' | 'asset_check' | 'freshness_policy', assetKey: string) => void;
}

type SortColumn = 'name' | 'kind' | 'cadence' | 'freshness' | 'status';

// Real catalog component_type values are the dotted PascalCase class name
// straight from the YAML `type:` field (e.g. "dagster_community_components.
// SyntheticDataGeneratorComponent", confirmed live in
// project_service.py's _discover_components: `component_type =
// yaml_content['type']`, stored verbatim) -- every pattern below was
// written assuming snake_case, so "SyntheticDataGeneratorComponent" never
// matched `/synthetic_data_generator/i` at all (no underscores between the
// words). Inserting an underscore at each lower->upper boundary before
// matching fixes this for every PascalCase class name, not just this one.
function toSnakeCase(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
}

function classifyType(componentType: string, label: string): SourceKind {
  const blob = (toSnakeCase(componentType) + ' ' + componentType + ' ' + label).toLowerCase();
  if (/csv|excel|xlsx|json|parquet|xml|tsv|feather|orc|avro|txt|file|upload|\bs3\b|gcs|azure_blob|adls|minio|ftp|sftp/.test(blob)) return 'files';
  if (/postgres|mysql|mariadb|sqlserver|mssql|oracle|snowflake|bigquery|redshift|clickhouse|duckdb|databricks|athena|presto|trino|singlestore|db2|firebolt|sqlite/.test(blob)) return 'databases';
  if (/salesforce|hubspot|servicenow|workday|adobe|google_analytics|google_ads|facebook|linkedin|twitter|shopify|stripe|zendesk|jira|asana|notion|airtable|slack|intercom|marketo|mailchimp|pipedrive|zoho|freshdesk|greenhouse|okta|auth0|braze|iterable|amplitude|segment|mixpanel|heap|posthog|klaviyo|onelogin/.test(blob)) return 'saas';
  if (/rest_api|api_|_api|webhook|graphql|soap|json_api/.test(blob)) return 'apis';
  if (/synthetic|mock|sample|demo|faker|generate/.test(blob)) return 'synthetic';
  return 'other';
}

// Heuristic: an ingestion is "configured" when its required-looking fields
// aren't blank or TODO placeholders. We can't inspect the schema here so we
// look at the raw attributes bag for anything obviously unset.
function isConfigured(attrs: Record<string, any>): boolean {
  if (!attrs) return false;
  for (const v of Object.values(attrs)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') {
      if (v.trim() === '') continue;
      if (v.startsWith('TODO_') || v.startsWith('TODO ')) return false;
    }
  }
  // Must at least have SOME non-empty non-TODO value.
  const anyReal = Object.values(attrs).some((v) => {
    if (v === null || v === undefined) return false;
    if (typeof v === 'string') return v.trim() !== '' && !v.startsWith('TODO_') && !v.startsWith('TODO ');
    return true;
  });
  return anyReal;
}

// Rough heuristic to detect ingestion components in a project. We match on
// component_type substrings that the manifest categorizes as ingestion|source
// PLUS common built-in ingestion shapes (synthetic_data_generator, dbt seeds,
// csv_file, etc.). Anything downstream of a transformation is skipped.
const INGESTION_TYPE_PATTERNS = [
  /synthetic_data_generator/i,
  /ingest/i,
  /_reader\b/i,
  /file_reader/i,
  /csv_file/i,
  /parquet_file/i,
  /json_file/i,
  /_from_sql/i,
  /database_query/i,
  /_query_reader/i,
  /rest_api/i,
  /webhook_/i,
  /salesforce|hubspot|servicenow|workday|adobe|google_analytics|shopify|stripe|zendesk|jira|slack|marketo|mailchimp/i,
  /\bs3_?(reader|source|table|extract)/i,
];

function isIngestionType(componentType: string): boolean {
  const snake = toSnakeCase(componentType);
  return INGESTION_TYPE_PATTERNS.some((rx) => rx.test(componentType) || rx.test(snake));
}

// For cloud-hydrated / manually-tagged assets that have no real local
// ComponentInstance to point at (nothing to edit, no config form, often
// no local venv at all) -- stand in a read-only row that carries just
// enough shape for the table/drawer to render.
function syntheticComponentFromNode(node: GraphNode): ComponentInstance {
  const data = node.data as any;
  const assetKey = (data.asset_key as string) || node.id;
  return {
    id: node.id,
    component_type: (data.component_type as string) || 'asset',
    label: (data.label as string) || assetKey.split('/').pop() || assetKey,
    description: data.description || undefined,
    attributes: { asset_name: assetKey },
    is_asset_factory: false,
  };
}

export function IngestionsPanel({ onAddDataSource, onAddCloudDataSource, onEditComponent, onOpenAsset, onOpenRun, onNewPrimitiveForAsset }: IngestionsPanelProps) {
  const { currentProject, isLoading: projectLoading, assetGenerationStatus, dependencyInstallStatus } = useProjectStore();
  // Components/graph nodes can still be landing while a project loads or
  // its assets generate -- show a loading state instead of a premature
  // "no ingestions" that then flips to a populated table.
  const projectSettling = projectLoading || assetGenerationStatus === 'generating' || dependencyInstallStatus === 'installing';
  const isCloud = !!(currentProject as any)?.is_dagster_plus;
  // Assets the user explicitly tagged as ingestion sources (from the
  // asset detail page's "Mark as ingestion source" toggle) -- surfaces
  // regardless of what the component_type/computeKind heuristic below
  // decides, since it has no way to notice e.g. a plain Python asset
  // that calls a REST API and writes to Snowflake.
  const manualTagSet = useMemo(
    () => new Set(currentProject?.manual_ingestion_asset_keys || []),
    [currentProject?.manual_ingestion_asset_keys],
  );
  const [addDataOpen, setAddDataOpen] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  // {asset_key: {columns, dtypes}} — powers the "rows ingested" hint.
  // Populated on any successful preview elsewhere in the app.
  const [schemas, setSchemas] = useState<Record<string, { columns: string[]; dtypes: Record<string, string> }>>({});
  const [events, setEvents] = useState<IngestionEvent[]>([]);
  const [window, setWindow] = useState<'24h' | '7d' | '30d'>('7d');
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<SourceKind | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'needs_config' | 'failed' | 'healthy' | 'idle'>('all');
  const [cadenceFilter, setCadenceFilter] = useState<'all' | 'scheduled' | 'sensor' | 'manual'>('all');
  const [locationFilter, setLocationFilter] = useState<string>('all');
  const [groupByLocationPref, setGroupByLocationPref] = useGroupByCodeLocation();
  const [sortColumn, setSortColumn] = useState<SortColumn | null>(null);
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const toggleSort = (col: SortColumn) => {
    if (sortColumn !== col) { setSortColumn(col); setSortDirection('asc'); return; }
    setSortDirection((d) => (d === 'asc' ? 'desc' : 'asc'));
  };
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [detailFor, setDetailFor] = useState<string | null>(null);
  const [runningBulk, setRunningBulk] = useState(false);
  // When set, opens the PartitionBackfill modal targeting the asset
  // key for a partitioned ingestion. The modal handles per-partition
  // pickers, date ranges, config, and shells out via partitionsApi.
  const [backfillAssetKey, setBackfillAssetKey] = useState<string | null>(null);

  // "No runs yet" is only true once the runs were read.
  const [runsState, setRunsState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [perAsset, setPerAsset] = useState<number | null>(null);
  const loadEvents = async () => {
    const id = currentProject!.id;
    const open = () => useProjectStore.getState().currentProject?.id === id;
    try {
      const r = await assetsApi.ingestionHistory(id, isCloud ? 20000 : 5000);
      if (!open()) return;
      setEvents(r.events || []);
      setPerAsset(r.per_asset ?? null);
      setRunsState('ready');
    } catch {
      if (open()) setRunsState('failed');
    }
  };
  useEffect(() => {
    if (!currentProject) return;
    let cancelled = false;
    setEvents([]);
    setRunsState('loading');
    assetsApi.knownSchemas(currentProject.id).then((s) => {
      if (!cancelled) setSchemas(s || {});
    }).catch(() => { /* empty is fine */ });
    void loadEvents();
    return () => { cancelled = true; };
  }, [currentProject?.id]);

  // Cross-reference schedule components in the project so each ingestion
  // row can show its cadence. A schedule "targets" an ingestion if the
  // schedule's target_asset_keys / asset_keys / selection includes the
  // ingestion's asset_name.
  const scheduleByAssetKey = useMemo(() => {
    const map = new Map<string, { name: string; cron?: string; timezone?: string; component?: ComponentInstance }[]>();
    if (!currentProject) return map;
    for (const c of currentProject.components) {
      if (!/Schedule(Component)?$|\bschedule\b/i.test(c.component_type)) continue;
      const targets: string[] = [];
      const attrs = (c.attributes || {}) as Record<string, any>;
      for (const key of ['target_asset_keys', 'asset_keys', 'asset_selection', 'assets']) {
        const v = attrs[key];
        if (typeof v === 'string' && v) targets.push(...v.split(',').map((s) => s.trim()));
        else if (Array.isArray(v)) targets.push(...v.map(String));
      }
      // `schedule_name` is the real, attach-asset-matching name a
      // CronScheduleComponent carries (confirmed live via /primitives/list) --
      // c.label/c.id are a Designer-side display fallback that happened to
      // read "unnamed" for this component type since it has no `label`.
      // `cron_expression` is CronScheduleComponent's actual attribute name;
      // the others here are generic fallbacks for other schedule component
      // shapes that might use a different attribute name.
      const name = attrs.schedule_name || c.label || c.id;
      const cron = attrs.cron_expression || attrs.cron || attrs.cron_schedule || attrs.schedule;
      for (const t of targets) {
        if (!map.has(t)) map.set(t, []);
        map.get(t)!.push({ name, cron, component: c });
      }
    }
    // Cloud-hydrated graph nodes carry accurately-attributed
    // per-asset schedules directly on node.data (via Dagster+'s
    // targetingInstigators) -- `currentProject.components` is always
    // empty for a pure Dagster+ connection, so without this every
    // cloud ingestion row fell through to "manual" regardless of
    // whether Dagster+ actually runs it on a cron.
    if (isCloud) {
      for (const n of currentProject.graph.nodes) {
        const data = n.data as any;
        const assetKey = (data?.asset_key as string) || n.id;
        for (const s of (data?.schedules as { name?: string; cron?: string; timezone?: string }[] | undefined) || []) {
          if (!map.has(assetKey)) map.set(assetKey, []);
          map.get(assetKey)!.push({ name: s.name || 'schedule', cron: s.cron, timezone: s.timezone });
        }
      }
    }
    return map;
  }, [currentProject, isCloud]);

  // Same cross-reference as scheduleByAssetKey, but for jobs -- feeds the
  // ingestion detail page's Automation card ("Jobs" list) so a user can see
  // which job(s) already include this ingestion before deciding to attach
  // it to another one or create a new one.
  const jobByAssetKey = useMemo(() => {
    const map = new Map<string, { name: string; component?: ComponentInstance }[]>();
    if (!currentProject) return map;
    for (const c of currentProject.components) {
      if (!/Job(Component)?$|\bjob\b/i.test(c.component_type)) continue;
      const targets: string[] = [];
      const attrs = (c.attributes || {}) as Record<string, any>;
      for (const key of ['asset_keys', 'target_asset_keys', 'asset_selection', 'assets', 'selection']) {
        const v = attrs[key];
        if (typeof v === 'string' && v) targets.push(...v.split(',').map((s) => s.trim()));
        else if (Array.isArray(v)) targets.push(...v.map(String));
      }
      const name = attrs.job_name || c.label || c.id;
      for (const t of targets) {
        if (!map.has(t)) map.set(t, []);
        map.get(t)!.push({ name, component: c });
      }
    }
    return map;
  }, [currentProject]);

  // Sensor-triggered cloud assets aren't on a cron, but they're still
  // automated (not "manual") -- tracked separately so the Schedule
  // column can render a distinct "sensor" indicator instead of lumping
  // them in with truly-manual, untriggered ingestions.
  const sensorByAssetKey = useMemo(() => {
    const map = new Map<string, { name: string }[]>();
    if (!currentProject || !isCloud) return map;
    for (const n of currentProject.graph.nodes) {
      const data = n.data as any;
      const assetKey = (data?.asset_key as string) || n.id;
      for (const s of (data?.sensors as { name?: string }[] | undefined) || []) {
        if (!map.has(assetKey)) map.set(assetKey, []);
        map.get(assetKey)!.push({ name: s.name || 'sensor' });
      }
    }
    return map;
  }, [currentProject, isCloud]);

  // Partition config lives on the graph node (Dagster's partitioning is
  // separate from the component's own attribute bag). A node with a
  // partition_config is Dagster's incremental / delta ingestion.
  const partitionByAssetKey = useMemo(() => {
    const map = new Map<string, { kind: string; description: string }>();
    if (!currentProject) return map;
    for (const n of currentProject.graph.nodes) {
      const data = n.data as any;
      const key = data?.asset_key || n.id;
      // Designer's own "incremental ingestion" config -- set via the
      // Property Panel, a different concept from a real Dagster
      // PartitionsDefinition, but genuinely partition-shaped for display
      // purposes here. Takes priority when present.
      const cfg = data?.partition_config;
      if (cfg) {
        const kind = cfg.type || cfg.kind || 'partitioned';
        const bits: string[] = [];
        if (cfg.type) bits.push(cfg.type);
        if (cfg.start_date) bits.push(`from ${cfg.start_date}`);
        if (cfg.cron_schedule || cfg.schedule) bits.push(cfg.cron_schedule || cfg.schedule);
        if (cfg.partition_keys?.length) bits.push(`${cfg.partition_keys.length} keys`);
        map.set(key, { kind, description: bits.join(' · ') || 'partitioned' });
        continue;
      }
      // A REAL Dagster PartitionsDefinition. `data.is_partitioned` is only
      // reliable when the graph was built from a live GraphQL query --
      // when built from the offline `dg list defs` fallback (the common
      // case whenever no `dg dev` is running), it's just undefined, since
      // confirmed live: a raw `dg list defs --json` dump has no partition
      // field anywhere on an asset entry. Component attribute names
      // aren't standardized across the catalog, but `partition_type`/
      // `partitions_def`-shaped keys are a convention several real
      // components (e.g. SyntheticDataGeneratorComponent) already follow
      // -- good enough to not show "none" for an asset that's
      // confirmably partitioned via the live partition-status endpoint.
      const attrs = data?.component_attributes || {};
      const looksPartitioned = data?.is_partitioned === true || 'partition_type' in attrs || 'partitions_def' in attrs;
      if (looksPartitioned) {
        const bits: string[] = [];
        if (attrs.partition_type) bits.push(attrs.partition_type);
        if (attrs.partition_start) bits.push(`from ${attrs.partition_start}`);
        map.set(key, { kind: attrs.partition_type || 'partitioned', description: bits.join(' · ') || 'partitioned' });
      }
    }
    return map;
  }, [currentProject]);

  // Group ingestion events by asset_key so per-row widgets (sparkline,
  // freshness clock, drawer) don't have to re-filter on every render.
  const eventsByAssetKey = useMemo(() => {
    const map = new Map<string, IngestionEvent[]>();
    for (const e of events) {
      if (!map.has(e.asset_key)) map.set(e.asset_key, []);
      map.get(e.asset_key)!.push(e);
    }
    // Sort ascending so sparklines read left→right in time order.
    for (const arr of map.values()) {
      arr.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
    }
    return map;
  }, [events]);

  const ingestions = useMemo(() => {
    if (!currentProject) return [];
    const seen = new Set<string>();
    const candidates: Array<{ component: ComponentInstance; assetKey: string; readOnly: boolean; manuallyTagged: boolean; codeLocation: string | null }> = [];

    // Local components matching the component_type heuristic. Local
    // projects only ever have one code location, so there's nothing to
    // tag these with.
    for (const c of currentProject.components) {
      if (!isIngestionType(c.component_type)) continue;
      const assetKey = (c.attributes?.asset_name as string) || c.id;
      if (seen.has(assetKey)) continue;
      seen.add(assetKey);
      candidates.push({ component: c, assetKey, readOnly: false, manuallyTagged: manualTagSet.has(assetKey), codeLocation: null });
    }

    // Cloud-hydrated graph nodes matching the same heuristic --
    // `currentProject.components` is always empty for a pure Dagster+
    // connection (no local defs.py), so without this the table stays
    // empty even when hydration already classified plenty of assets as
    // ingestion-like via computeKind/description/no-upstream sniffing.
    if (isCloud) {
      for (const n of currentProject.graph.nodes) {
        if (n.node_kind !== 'asset') continue;
        const data = n.data as any;
        if (!isIngestionType((data.component_type as string) || '')) continue;
        const assetKey = (data.asset_key as string) || n.id;
        if (seen.has(assetKey)) continue;
        seen.add(assetKey);
        candidates.push({
          component: syntheticComponentFromNode(n),
          assetKey,
          readOnly: true,
          manuallyTagged: manualTagSet.has(assetKey),
          codeLocation: (data.code_location as string) || null,
        });
      }
    }

    // Manually-tagged assets the heuristic missed entirely. If it's a
    // local asset backed by a real component, use that (fully editable
    // /runnable) -- otherwise fall back to a read-only synthetic row.
    for (const assetKey of manualTagSet) {
      if (seen.has(assetKey)) continue;
      const node = currentProject.graph.nodes.find((n) => (((n.data as any)?.asset_key as string) || n.id) === assetKey);
      if (!node) continue;
      seen.add(assetKey);
      const componentId = (node.data as any)?.component_id as string | undefined;
      const realComponent = !isCloud && componentId
        ? currentProject.components.find((c) => c.id === componentId)
        : undefined;
      candidates.push({
        component: realComponent || syntheticComponentFromNode(node),
        assetKey,
        readOnly: !realComponent,
        manuallyTagged: true,
        codeLocation: (node.data as any)?.code_location || null,
      });
    }

    return candidates.map(({ component: c, assetKey, readOnly, manuallyTagged, codeLocation }) => {
      const kind = classifyType(c.component_type, c.label || c.id);
      const configured = readOnly ? true : isConfigured(c.attributes || {});
      const schema = schemas[assetKey];
      const history = eventsByAssetKey.get(assetKey) ?? [];
      const materializes = history.filter((e) => e.type === 'materialize');
      const lastRun = materializes[materializes.length - 1];
      const previews = history.filter((e) => e.type === 'preview');
      const lastPreview = previews[previews.length - 1];
      const partition = partitionByAssetKey.get(assetKey);
      const schedules = scheduleByAssetKey.get(assetKey) ?? [];
      const sensors = sensorByAssetKey.get(assetKey) ?? [];
      const jobs = jobByAssetKey.get(assetKey) ?? [];
      return {
        component: c,
        assetKey,
        kind,
        configured,
        readOnly,
        manuallyTagged,
        codeLocation,
        columnCount: schema?.columns?.length ?? null,
        previewed: !!schema,
        history,
        materializes,
        lastRun,
        lastPreview,
        partition,
        schedules,
        sensors,
        jobs,
        latestStatus: lastRun?.status ?? null,
      };
    });
  }, [currentProject, schemas, eventsByAssetKey, partitionByAssetKey, scheduleByAssetKey, sensorByAssetKey, jobByAssetKey, isCloud, manualTagSet]);

  const kpis = useMemo(() => {
    const total = ingestions.length;
    const configured = ingestions.filter((i) => i.configured).length;
    const unconfigured = total - configured;
    const previewed = ingestions.filter((i) => i.previewed).length;
    const byKind: Record<SourceKind, number> = {
      files: 0, databases: 0, saas: 0, apis: 0, synthetic: 0, other: 0,
    };
    for (const i of ingestions) byKind[i.kind]++;
    return { total, configured, unconfigured, previewed, byKind };
  }, [ingestions]);

  // Recently-failed ingestions power the alerts strip at the top so
  // "this thing needs my attention" is the first thing the user sees.
  const recentFailures = useMemo(() => {
    const dayAgo = Date.now() - 24 * 3600e3;
    return ingestions
      .filter((i) => {
        const last = i.materializes[i.materializes.length - 1];
        return last && last.status === 'failure' && new Date(last.ts).getTime() >= dayAgo;
      })
      .map((i) => ({
        assetKey: i.assetKey,
        label: i.component.label || i.component.id,
        when: i.materializes[i.materializes.length - 1]?.ts,
      }));
  }, [ingestions]);

  // Code locations present among ingestion sources -- only meaningful
  // for cloud projects with more than one. Drives the location filter
  // dropdown and the "group into a table per location" behavior below.
  const locationOptions = useMemo(() => {
    if (!isCloud) return [];
    return Array.from(new Set(ingestions.map((i) => i.codeLocation).filter((l): l is string => !!l))).sort();
  }, [ingestions, isCloud]);

  // Filtered view for the table — driven by search box + kind selector.
  // Small ranked keys for the Status/Cadence filters + sortable columns --
  // ranked (not just labeled) so "Status" sorts worst-first, matching the
  // Monitors table's failing-first convention.
  const statusKey = (row: typeof ingestions[number]): 'needs_config' | 'failed' | 'healthy' | 'idle' => {
    if (!row.configured) return 'needs_config';
    if (row.lastRun?.status === 'failure') return 'failed';
    if (row.lastRun?.status === 'success') return 'healthy';
    return 'idle';
  };
  const STATUS_RANK: Record<ReturnType<typeof statusKey>, number> = { needs_config: 0, failed: 1, healthy: 2, idle: 3 };
  const cadenceKey = (row: typeof ingestions[number]): 'scheduled' | 'sensor' | 'manual' =>
    row.schedules.length > 0 ? 'scheduled' : row.sensors.length > 0 ? 'sensor' : 'manual';
  const CADENCE_RANK: Record<ReturnType<typeof cadenceKey>, number> = { scheduled: 0, sensor: 1, manual: 2 };

  const filteredIngestions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ingestions.filter((i) => {
      if (kindFilter !== 'all' && i.kind !== kindFilter) return false;
      if (locationFilter !== 'all' && i.codeLocation !== locationFilter) return false;
      if (statusFilter !== 'all' && statusKey(i) !== statusFilter) return false;
      if (cadenceFilter !== 'all' && cadenceKey(i) !== cadenceFilter) return false;
      if (q) {
        const blob = (
          i.component.label + ' ' + i.component.id + ' ' + i.assetKey + ' ' + i.component.component_type
        ).toLowerCase();
        if (!blob.includes(q)) return false;
      }
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ingestions, search, kindFilter, locationFilter, statusFilter, cadenceFilter]);

  const sortedIngestions = useMemo(() => {
    if (!sortColumn) return filteredIngestions;
    const dir = sortDirection === 'asc' ? 1 : -1;
    const arr = filteredIngestions.slice();
    arr.sort((a, b) => {
      let cmp = 0;
      switch (sortColumn) {
        case 'name':
          cmp = (a.component.label || a.component.id).localeCompare(b.component.label || b.component.id);
          break;
        case 'kind':
          cmp = KIND_META[a.kind].label.localeCompare(KIND_META[b.kind].label);
          break;
        case 'cadence':
          cmp = CADENCE_RANK[cadenceKey(a)] - CADENCE_RANK[cadenceKey(b)];
          break;
        case 'freshness': {
          const at = a.lastRun ? new Date(a.lastRun.ts).getTime() : -Infinity;
          const bt = b.lastRun ? new Date(b.lastRun.ts).getTime() : -Infinity;
          cmp = at - bt;
          break;
        }
        case 'status':
          cmp = STATUS_RANK[statusKey(a)] - STATUS_RANK[statusKey(b)];
          break;
      }
      return cmp * dir;
    });
    return arr;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredIngestions, sortColumn, sortDirection]);

  // No location filter picked and sources actually span more than one
  // location -- break the flat table into one section per location.
  const groupByLocation = isCloud && groupByLocationPref && locationFilter === 'all' && locationOptions.length > 1;
  const ingestionRowGroups: Array<{ location: string | null; rows: typeof filteredIngestions }> = groupByLocation
    ? locationOptions
        .map((loc) => ({ location: loc, rows: sortedIngestions.filter((i) => i.codeLocation === loc) }))
        .filter((g) => g.rows.length > 0)
    : [{ location: null, rows: sortedIngestions }];

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const selectAllFiltered = () => {
    setSelectedIds(new Set(filteredIngestions.filter((i) => i.configured && !i.readOnly).map((i) => i.component.id)));
  };
  const clearSelection = () => setSelectedIds(new Set());

  const handleRunSelected = async () => {
    if (!currentProject || selectedIds.size === 0) return;
    const selected = ingestions.filter((i) => selectedIds.has(i.component.id) && i.configured && !i.readOnly);
    // A single `dg launch --assets a,b,...` call fails outright for the
    // WHOLE batch the moment any one of those assets is partitioned (it
    // needs an explicit `--partition`, which a multi-asset bulk run has no
    // sensible single value for) -- confirmed: mixing a partitioned and
    // non-partitioned ingestion in one selection silently materialized
    // neither, since the single `handleRun` path already knew to redirect a
    // partitioned asset to the backfill modal but this bulk path never
    // checked at all. Split instead: run the non-partitioned ones together,
    // and tell the user to run partitioned ones individually (the backfill
    // modal this panel already has is single-asset, so there's no bulk
    // partition picker to send them to).
    const partitioned = selected.filter((i) => !!i.partition);
    const runnable = selected.filter((i) => !i.partition);
    if (partitioned.length > 0) {
      notify.info(
        `Skipping ${partitioned.length} partitioned ingestion${partitioned.length === 1 ? '' : 's'} -- run ${partitioned.length === 1 ? 'it' : 'those'} individually to pick partitions.`
      );
    }
    if (runnable.length === 0) {
      clearSelection();
      return;
    }
    const assetKeys = runnable.map((i) => i.assetKey);
    setRunningBulk(true);
    try {
      const r = await projectsApi.materialize(currentProject.id, assetKeys);
      if (!r.success) {
        notify.error(`Bulk materialize failed. See console.`);
        console.warn('[Ingestions] bulk stderr:', r.stderr);
      } else {
        notify.success(`Materialized ${assetKeys.length} ingestion${assetKeys.length === 1 ? '' : 's'}.`);
      }
      // Refresh the event log so KPIs + sparklines reflect the new runs.
      await loadEvents();
      clearSelection();
    } catch (e: any) {
      notify.error(`Bulk materialize failed: ${e?.message ?? e}`);
    } finally {
      setRunningBulk(false);
    }
  };

  // Ingestion-only event view: filter the raw log down to events whose
  // asset_key belongs to one of the ingestion components we know about
  // in this project. Prevents transform / sink activity from muddying
  // the "state of your ingestions" KPIs.
  const ingestionAssetKeys = useMemo(
    () => new Set(ingestions.map((i) => i.assetKey)),
    [ingestions],
  );
  const ingestionEvents = useMemo(
    () => events.filter((e) => ingestionAssetKeys.has(e.asset_key)),
    [events, ingestionAssetKeys],
  );

  // Time-windowed analytics — 24h / 7d / 30d switch drives the KPIs
  // AND the trend chart together so users can pivot the whole board.
  const windowMs = window === '24h' ? 24 * 3600e3 : window === '7d' ? 7 * 24 * 3600e3 : 30 * 24 * 3600e3;
  const now = Date.now();
  const windowedEvents = useMemo(
    () => ingestionEvents.filter((e) => now - new Date(e.ts).getTime() <= windowMs),
    [ingestionEvents, windowMs, now],
  );

  // "Total rows ingested" — sum the LATEST successful preview row count
  // per asset (not cumulative across preview calls) so re-previewing a
  // static table doesn't double-count. Windowed variant only counts
  // assets that ran inside the window.
  const analytics = useMemo(() => {
    const latestPerAsset = new Map<string, IngestionEvent>();
    for (const e of ingestionEvents) {
      if (e.status !== 'success' || (e.rows ?? null) === null) continue;
      const prev = latestPerAsset.get(e.asset_key);
      if (!prev || new Date(e.ts) > new Date(prev.ts)) latestPerAsset.set(e.asset_key, e);
    }
    const totalRows = Array.from(latestPerAsset.values()).reduce((s, e) => s + (e.rows ?? 0), 0);
    const totalBytes = Array.from(latestPerAsset.values()).reduce((s, e) => s + (e.bytes ?? 0), 0);

    const windowMats = windowedEvents.filter((e) => e.type === 'materialize');
    const successes = windowMats.filter((e) => e.status === 'success').length;
    const failures = windowMats.filter((e) => e.status === 'failure').length;
    const running = ingestionEvents.filter((e) => e.status === 'running').length;
    const successRate = windowMats.length > 0 ? successes / windowMats.length : null;

    const durations = windowMats.filter((e) => e.duration_ms != null).map((e) => e.duration_ms!);
    const avgDurationMs = durations.length > 0
      ? durations.reduce((a, b) => a + b, 0) / durations.length
      : null;

    return { totalRows, totalBytes, successes, failures, running, successRate, avgDurationMs };
  }, [ingestionEvents, windowedEvents]);

  // Local's "total rows" comes from actually reading the data (a real
  // COUNT(*) / len(df) recorded on preview) -- Dagster+'s materialization
  // history has no row-count field at all, so `analytics.totalRows` is
  // structurally always 0 for cloud, which reads as "we ingested nothing"
  // rather than "we don't track this the same way." Insights' row_count
  // metric (SUM at deployment level) is real warehouse data reported by
  // Dagster+ itself, so use that instead when available.
  const windowDays = window === '24h' ? 1 : window === '7d' ? 7 : 30;
  const { data: cloudRowCountInsights } = useQuery({
    queryKey: ['ingestions-row-count-insights', currentProject?.id, windowDays],
    queryFn: () => assetsApi.getDeploymentInsights(currentProject!.id, windowDays),
    enabled: isCloud && !!currentProject,
    staleTime: 60_000,
    retry: false,
  });
  const cloudTotalRows = cloudRowCountInsights?.metrics.find((m) => m.metric_name === 'row_count')?.aggregate_value ?? null;

  // Trend series — one bucket per day (or hour for 24h) of the window,
  // counting materializes. Simple SVG line + area chart below.
  const trend = useMemo(() => {
    const bucketMs = window === '24h' ? 3600e3 : 24 * 3600e3;      // 1h or 1d
    const bucketCount = window === '24h' ? 24 : window === '7d' ? 7 : 30;
    const startMs = now - bucketCount * bucketMs;
    const buckets: { t: number; success: number; failure: number; rows: number }[] = [];
    for (let i = 0; i < bucketCount; i++) {
      buckets.push({ t: startMs + i * bucketMs, success: 0, failure: 0, rows: 0 });
    }
    for (const e of windowedEvents) {
      const dt = new Date(e.ts).getTime();
      if (dt < startMs) continue;
      const idx = Math.min(bucketCount - 1, Math.floor((dt - startMs) / bucketMs));
      if (e.type === 'materialize') {
        if (e.status === 'success') buckets[idx].success++;
        else if (e.status === 'failure') buckets[idx].failure++;
      }
      // Rows can come from either event type -- a materialize carries a
      // real row count when the component attaches `dagster/row_count`
      // metadata (several real components here do, see materialize_assets'
      // own _row_count_from_metadata call), not just an explicit preview.
      // Scoping this to preview-only meant the rows line stayed flat for
      // anyone who materializes rather than previews, even though real row
      // data was being recorded all along -- same bug class
      // IngestionDetailPage's own per-asset rows chart was already fixed
      // for (see its "Rows ingested over time" comment).
      if (e.status === 'success' && (e.type === 'preview' || e.type === 'materialize')) {
        buckets[idx].rows += e.rows ?? 0;
      }
    }
    return { buckets, bucketMs, bucketCount };
  }, [windowedEvents, window, now]);

  const noRuns = runsState === 'loading' ? 'loading…' : runsState === 'failed' ? "couldn't be loaded" : null;
  const runCount = (n: number) => (noRuns ? '…' : String(n));
  // A table that runs every hour has more runs in a month than are read of it.
  const cutOff = perAsset !== null && [...eventsByAssetKey].some(([key, e]) => ingestionAssetKeys.has(key) && e.length >= perAsset && now - Date.parse(e[0].ts) < windowMs);

  const handleRun = async (assetKey: string, componentId: string) => {
    if (!currentProject) return;
    // Flip to "Running…" immediately on click rather than after the
    // partition check below resolves -- that round-trip (plus the
    // subsequent materialize call, which can legitimately take 30-70s+ for
    // a real dg launch) made the button feel unresponsive for a beat even
    // though the click registered right away.
    setRunningId(componentId);
    // materialize() with no partition fails outright for a partitioned
    // asset ("Asset has partitions, but no '--partition' option was
    // provided") -- this panel already has its own backfill modal
    // (handleBackfillLaunch below) built exactly for partitioned assets,
    // so route there instead of failing blind.
    if (await partitionsApi.isPartitioned(currentProject.id, assetKey)) {
      notify.info(`${assetKey} is partitioned -- pick partitions to backfill.`);
      setBackfillAssetKey(assetKey);
      setRunningId(null);
      return;
    }
    try {
      const r = await projectsApi.materialize(currentProject.id, [assetKey]);
      if (!r.success) {
        const tail = ((r.stderr || r.stdout || '') as string)
          .split('\n')
          .filter((l) => /error|failed/i.test(l))
          .slice(-3)
          .join(' | ') || 'unknown error';
        notify.error(`Run failed: ${tail}`);
      } else {
        notify.success(`Materialized ${assetKey}. Refresh schemas via preview.`);
      }
    } catch (e: any) {
      notify.error(`Run failed: ${e?.message ?? e}`);
    } finally {
      setRunningId(null);
    }
  };

  // Backfill launcher for partitioned ingestions. The modal owns the
  // partition-picker UX; we just take the request Dagster expects and
  // shell out to the existing partitions API, then refresh history so
  // sparklines pick up the new runs.
  const handleBackfillLaunch = async (request: BackfillRequest) => {
    if (!currentProject) return;
    try {
      const r = await partitionsApi.launchBackfill(currentProject.id, request);
      // Progress and the real outcome are reported by partitionsApi.launchBackfill itself.
      if (!r.success) {
        notify.error(`Backfill failed: ${r.message}`);
      }
      // Refresh the event log so the newly-launched runs show up in
      // sparklines and freshness columns.
      await loadEvents();
    } catch (e: any) {
      notify.error(`Backfill failed: ${e?.message ?? e}`);
      throw e;
    }
  };

  if (!currentProject) {
    return (
      <div className="p-8 text-center text-sm text-gray-500">
        Open a project to see its ingestions.
      </div>
    );
  }

  // Full-page detail — swallows the list when an ingestion is selected,
  // same "click a row -> dedicated page" pattern MonitorsPanel already
  // uses for MonitorDetailPage. Replaces the old slide-in RowDetailDrawer,
  // which had no room for charts/partitions and couldn't open a real run.
  if (detailFor) {
    const target = ingestions.find((i) => i.component.id === detailFor);
    if (target) {
      return (
        <>
          <IngestionDetailPage
            target={target}
            projectId={currentProject.id}
            isCloud={isCloud}
            currentProject={currentProject}
            onBack={() => setDetailFor(null)}
            onEdit={target.readOnly ? undefined : () => onEditComponent(target.component)}
            onRun={() => handleRun(target.assetKey, target.component.id)}
            onBackfill={target.partition && !target.readOnly ? () => setBackfillAssetKey(target.assetKey) : undefined}
            running={runningId === target.component.id}
            onOpenRun={onOpenRun}
            onNewPrimitiveForAsset={onNewPrimitiveForAsset}
            onEditComponent={onEditComponent}
          />
          {/* Same modal the list view renders -- the detail page's own
              "Backfill…" button needs it reachable here too, since this
              branch returns instead of the list view rather than nesting
              inside it. */}
          {backfillAssetKey && currentProject && (
            <PartitionBackfill
              open={!!backfillAssetKey}
              onOpenChange={(open) => !open && setBackfillAssetKey(null)}
              projectId={currentProject.id}
              assetKey={backfillAssetKey}
              onLaunch={handleBackfillLaunch}
            />
          )}
        </>
      );
    }
  }

  return (
    <div className="h-full overflow-y-auto bg-gray-50">
      <PageHeader title="Ingestions" about="What brings data in from your apps, files and databases, and how it is going.">
        <button
          onClick={() => setAddDataOpen(true)}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent"
        >
          <Download className="w-4 h-4" /> Add data
        </button>
      </PageHeader>
      {/* AI Assistant — fleet-level insights + chat. Was hidden on cloud
        (read-only, so its old "add / restructure" ideas couldn't be
        acted on) -- now shown there too since cloud gives it live
        Dagster+ tool access (real run status, failure reasons) via
        MCP, which is genuinely useful even for a read-only project. */}
      {currentProject && (
        <AiAssistantPanel
          subtitle="What failed and why, and what has not been updated for a while."
          suggestions={isCloud ? [
            "What's failing right now?",
            'Why did the last run of X fail?',
            'Which sources look stale?',
            "What's my deployment's recent activity?",
          ] : [
            'What ingestions are failing?',
            "Which sources look stale?",
            'What should I run next?',
            'Where are we spending the most time?',
          ]}
          fetchInsights={() => projectsApi.pageInsights(currentProject.id, 'ingestions') as any}
          ask={(q, h) => projectsApi.pageAsk(currentProject.id, 'ingestions', { question: q, history: h }).then(r => ({ answer: r.answer, toolsUsed: r.tools_used }))}
          onOpenRef={onOpenAsset}
          refIcon={Layers}
        />
      )}


      {/* Alerts strip — surfaced first because "which ingestions need my
          attention right now" is the whole reason to visit this page. */}
      {recentFailures.length > 0 && (
        <div className="mx-8 mt-4 px-4 py-2.5 bg-rose-50 border border-rose-200 rounded-md flex items-center gap-3">
          <AlertTriangle className="w-5 h-5 text-rose-600 flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-semibold text-rose-900">
              {recentFailures.length} ingestion{recentFailures.length === 1 ? '' : 's'} failed in the last 24h
            </div>
            <div className="text-xs text-rose-700 truncate">
              {recentFailures.slice(0, 4).map((f) => f.label).join(', ')}
              {recentFailures.length > 4 && ` +${recentFailures.length - 4} more`}
            </div>
          </div>
          <button
            onClick={() => {
              const firstFailed = recentFailures[0];
              const target = ingestions.find((i) => i.assetKey === firstFailed.assetKey);
              if (target) setDetailFor(target.component.id);
            }}
            className="text-xs font-medium text-rose-700 hover:text-rose-900 flex-shrink-0"
          >
            Investigate →
          </button>
        </div>
      )}

      {/* KPI band + time-window switcher. The KPIs pivot with the switch
          so 24h / 7d / 30d all use one place. */}
      <div className="px-8 py-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-gray-900">Overview</h2>
          <div className="flex items-center gap-0.5 bg-gray-100 rounded p-0.5">
            {(['24h', '7d', '30d'] as const).map((w) => (
              <button
                key={w}
                onClick={() => setWindow(w)}
                className={`px-2.5 py-1 text-xs rounded ${
                  window === w ? 'bg-white text-gray-900 shadow-sm font-medium' : 'text-gray-600'
                }`}
              >
                Last {w}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <KpiCard
            label="Total rows ingested"
            value={isCloud
              ? (cloudTotalRows != null ? formatCompact(cloudTotalRows) : analytics.totalRows ? formatCompact(analytics.totalRows) : '—')
              : formatCompact(analytics.totalRows)}
            hint={isCloud
              ? (cloudTotalRows != null ? `live from Dagster+ Insights · last ${window}` : noRuns ?? (analytics.totalRows ? "in each source's last run" : `no row counts in the last ${window}`))
              : (analytics.totalBytes > 0 ? `≈ ${formatBytes(analytics.totalBytes)}` : 'across all sources')}
            icon={TrendingUp}
            tone="success"
          />
          <KpiCard
            label="Active now"
            value={runCount(analytics.running)}
            hint={noRuns ?? (analytics.running > 0 ? 'currently running' : 'no runs in flight')}
            icon={analytics.running > 0 ? Loader2 : Activity}
            iconSpin={analytics.running > 0}
            tone={analytics.running > 0 ? 'success' : 'neutral'}
          />
          <KpiCard
            label={`Successful runs (${window})`}
            value={runCount(analytics.successes)}
            hint={noRuns ?? (
              analytics.successRate !== null
                ? `${Math.round((analytics.successRate ?? 0) * 100)}% success rate${cutOff ? `, from the last ${perAsset} runs of each` : ''}`
                : `no runs in the last ${window}`
            )}
            icon={CheckCircle2}
            tone="success"
          />
          <KpiCard
            label={`Failed runs (${window})`}
            value={runCount(analytics.failures)}
            hint={noRuns ?? (
              analytics.avgDurationMs !== null
                ? `avg run ${(analytics.avgDurationMs / 1000).toFixed(1)}s`
                : undefined
            )}
            icon={XCircle}
            tone={analytics.failures > 0 ? 'warning' : 'neutral'}
          />
        </div>

        {/* Trend chart — successes/failures per bucket, area rows-ingested. */}
        {runsState === 'ready' ? <TrendChart trend={trend} window={window} /> : (
          <div className="bg-white border border-gray-200 rounded-lg p-10 flex items-center justify-center gap-2 text-sm text-gray-500">
            {runsState === 'loading' ? <><Loader2 className="w-4 h-4 animate-spin" /> Loading the runs…</> : <>Couldn't load the runs. <button onClick={() => { setRunsState('loading'); void loadEvents(); }} className="text-indigo-700 hover:underline">Try again</button></>}
          </div>
        )}

        {/* Existing source-mix strip kept below the trend so users still
            see composition at a glance. */}
        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-900">Source mix</h2>
            <span className="text-xs text-gray-500">{kpis.total} sources · {kpis.configured} configured · {kpis.unconfigured} needing config</span>
          </div>
          {kpis.total === 0 ? (
            <div className="text-xs text-gray-400 py-4 text-center">
              {projectSettling ? 'Loading…' : <>No ingestion sources yet — click <strong>Add data</strong> to connect one.</>}
            </div>
          ) : (
            <>
              <div className="h-6 rounded overflow-hidden flex bg-gray-100">
                {(Object.entries(kpis.byKind) as [SourceKind, number][]).map(([kind, n]) => {
                  if (n === 0) return null;
                  const pct = (n / kpis.total) * 100;
                  return (
                    <div
                      key={kind}
                      className={KIND_META[kind].color}
                      style={{ width: `${pct}%` }}
                      title={`${KIND_META[kind].label}: ${n}`}
                    />
                  );
                })}
              </div>
              <div className="mt-3 flex flex-wrap gap-3">
                {(Object.entries(kpis.byKind) as [SourceKind, number][]).map(([kind, n]) => {
                  if (n === 0) return null;
                  const Icon = KIND_META[kind].icon;
                  return (
                    <div key={kind} className="flex items-center gap-1.5 text-xs">
                      <span className={`inline-block w-2.5 h-2.5 rounded-sm ${KIND_META[kind].color}`} />
                      <Icon className="w-3.5 h-3.5 text-gray-500" />
                      <span className="text-gray-700">{KIND_META[kind].label}</span>
                      <span className="text-gray-500">({n})</span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Ingestions table */}
      <div className="px-8 pb-8">
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          {/* Table toolbar — search, kind filter, bulk actions. Stays
              visible even when the empty-state is showing so users
              understand the shape of the surface. */}
          <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-semibold text-gray-900 mr-2">Ingestion sources</h2>
            <div className="relative flex-1 max-w-md">
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search sources…"
                className="w-full pl-2 pr-2 py-1 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <select
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as SourceKind | 'all')}
              className="text-xs border border-gray-300 rounded px-2 py-1"
            >
              <option value="all">All kinds</option>
              {(Object.keys(KIND_META) as SourceKind[]).map((k) => (
                <option key={k} value={k}>{KIND_META[k].label}</option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
              className="text-xs border border-gray-300 rounded px-2 py-1"
              title="Filter by status"
            >
              <option value="all">All statuses</option>
              <option value="needs_config">Needs config</option>
              <option value="failed">Failed</option>
              <option value="healthy">Healthy</option>
              <option value="idle">Idle</option>
            </select>
            <select
              value={cadenceFilter}
              onChange={(e) => setCadenceFilter(e.target.value as typeof cadenceFilter)}
              className="text-xs border border-gray-300 rounded px-2 py-1"
              title="Filter by cadence"
            >
              <option value="all">All cadences</option>
              <option value="scheduled">Scheduled</option>
              <option value="sensor">Sensor-triggered</option>
              <option value="manual">Manual</option>
            </select>
            {locationOptions.length > 1 && (
              <select
                value={locationFilter}
                onChange={(e) => setLocationFilter(e.target.value)}
                className="text-xs border border-gray-300 rounded px-2 py-1"
                title="Filter by code location"
              >
                <option value="all">All code locations</option>
                {locationOptions.map((l) => (
                  <option key={l} value={l}>{l}</option>
                ))}
              </select>
            )}
            {locationOptions.length > 1 && (
              <GroupByLocationToggle value={groupByLocationPref} onChange={setGroupByLocationPref} />
            )}
            {selectedIds.size > 0 && (
              <>
                <div className="h-4 w-px bg-gray-200 mx-1" />
                <span className="text-xs text-gray-600">{selectedIds.size} selected</span>
                <button
                  onClick={handleRunSelected}
                  disabled={runningBulk}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-primary text-primary-foreground rounded disabled:opacity-60"
                >
                  {runningBulk ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                  {runningBulk ? 'Running…' : 'Materialize selected'}
                </button>
                <button
                  onClick={clearSelection}
                  className="text-xs text-gray-500 hover:text-gray-700"
                >
                  Clear
                </button>
              </>
            )}
            <div className="ml-auto text-xs text-gray-500">
              {filteredIngestions.length} of {ingestions.length}
            </div>
          </div>
          {filteredIngestions.length === 0 && ingestions.length === 0 && projectSettling ? (
            <div className="p-8 text-center text-sm text-gray-500 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading ingestions…
            </div>
          ) : filteredIngestions.length === 0 ? (
            <div className="p-8 text-center">
              <Download className="w-8 h-8 text-gray-300 mx-auto mb-3" />
              <p className="text-sm text-gray-600 mb-3">
                {ingestions.length === 0
                  ? "You don't have any ingestion sources in this project yet."
                  : 'No sources match the current search/filter.'}
              </p>
              {ingestions.length === 0 && (
                <button
                  onClick={() => setAddDataOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded"
                >
                  <Download className="w-4 h-4" /> Add your first source
                </button>
              )}
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-100">
                <tr>
                  <th className="px-3 py-2 w-8" title="Select rows to materialize together — see &quot;Materialize selected&quot; once you've checked at least one">
                    <input
                      type="checkbox"
                      checked={selectedIds.size > 0 && filteredIngestions.every((i) => selectedIds.has(i.component.id) || !i.configured || i.readOnly)}
                      onChange={(e) => (e.target.checked ? selectAllFiltered() : clearSelection())}
                      className="w-3.5 h-3.5"
                      title="Select all configured"
                    />
                  </th>
                  <SortableTh label="Name" col="name" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                  <SortableTh label="Kind" col="kind" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                  <SortableTh label="Cadence" col="cadence" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                  <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Last 8 runs</th>
                  <SortableTh label="Freshness" col="freshness" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                  <SortableTh label="Status" col="status" sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
                  <th className="text-right px-4 py-2 text-xs font-medium text-gray-700">Actions</th>
                </tr>
              </thead>
              <tbody>
                {ingestionRowGroups.map((group) => (
                <Fragment key={group.location ?? '__flat__'}>
                {group.location && (
                  <tr className="bg-gray-50">
                    <td colSpan={8} className="px-4 py-1.5 text-[11px] font-semibold text-gray-600">
                      {group.location} <span className="font-normal text-gray-400">({group.rows.length})</span>
                    </td>
                  </tr>
                )}
                {group.rows.map((row) => {
                  const { component, assetKey, kind, configured, readOnly, manuallyTagged, materializes, lastRun, partition, schedules, sensors } = row;
                  const KindIcon = KIND_META[kind].icon;
                  const isSelected = selectedIds.has(component.id);
                  return (
                    <tr
                      key={component.id}
                      className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/50 cursor-pointer ${
                        isSelected ? 'bg-blue-50/40' : ''
                      }`}
                      onClick={(e) => {
                        const target = e.target as HTMLElement;
                        if (target.closest('button, input, select, a')) return;
                        setDetailFor(component.id);
                      }}
                    >
                      <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelect(component.id)}
                          disabled={!configured || readOnly}
                          className="w-3.5 h-3.5"
                          title={readOnly ? 'Read-only -- no local component to run' : configured ? 'Select for bulk actions' : 'Configure first'}
                        />
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-gray-900 flex items-center gap-1.5">
                          {component.label || component.id}
                          {manuallyTagged && (
                            <span
                              className="inline-flex shrink-0 whitespace-nowrap items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded bg-violet-50 text-violet-700 border border-violet-200"
                              title="Manually tagged as an ingestion source"
                            >
                              <Tag className="w-2.5 h-2.5" /> tagged
                            </span>
                          )}
                          {/* On Dagster+ all of them are, and a word on every row says nothing. */}
                          {readOnly && ingestions.some((i) => !i.readOnly) && (
                            <span
                              className="inline-flex shrink-0 whitespace-nowrap items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded bg-gray-100 text-gray-600 border border-gray-200"
                              title="Read-only -- cloud-hydrated or has no local component to edit/run"
                            >
                              <Lock className="w-2.5 h-2.5" /> read-only
                            </span>
                          )}
                          {partition && (
                            <span
                              className="inline-flex shrink-0 whitespace-nowrap items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded bg-indigo-50 text-indigo-700 border border-indigo-200"
                              title={`Partitioned (${partition.description}) — Dagster runs this incrementally per partition key.`}
                            >
                              <Layers className="w-2.5 h-2.5" /> incremental
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-gray-500 font-mono truncate max-w-[240px]" title={component.component_type}>
                          {assetKey}
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span className={`inline-block w-2 h-2 rounded-sm ${KIND_META[kind].color}`} />
                          <KindIcon className="w-3.5 h-3.5 text-gray-500" />
                          <span className="text-xs text-gray-700">{KIND_META[kind].label}</span>
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-xs">
                        {schedules.length > 0 ? (
                          <div className="flex flex-col gap-0.5">
                            {schedules.slice(0, 2).map((s, i) => (
                              <div key={i} className="inline-flex items-center gap-1 text-gray-700" title={s.name}>
                                <CalendarClock className="w-3 h-3 text-gray-500" />
                                <span title={s.cron}>{s.cron ? (describeWhen(whenOf(s.cron)).replace(/^Runs (.)/, (_, c) => c.toUpperCase())) : 'On a schedule'}{s.timezone ? `, ${s.timezone}` : ''}</span>
                              </div>
                            ))}
                            {schedules.length > 2 && <span className="text-[10px] text-gray-400">+{schedules.length - 2}</span>}
                          </div>
                        ) : sensors.length > 0 ? (
                          <div className="inline-flex items-center gap-1 text-gray-700" title={sensors.map((s) => s.name).join(', ')}>
                            <Radar className="w-3 h-3 text-gray-500" />
                            <span>{sensors.length > 1 ? `${sensors.length} triggers` : 'A trigger'}</span>
                          </div>
                        ) : (
                          <span className="text-gray-400 italic">manual</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <Sparkline runs={materializes} />
                      </td>
                      <td className="px-4 py-2.5 text-xs">
                        {lastRun ? (
                          <div className="flex flex-col">
                            <span className="text-gray-700">{formatRelative(lastRun.ts)}</span>
                            {lastRun.duration_ms != null && (
                              <span className="text-[10px] text-gray-400">
                                took {(lastRun.duration_ms / 1000).toFixed(1)}s
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-gray-400 italic">{noRuns ?? 'never run'}</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        {!configured ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                            <AlertTriangle className="w-3 h-3" /> Needs config
                          </span>
                        ) : lastRun?.status === 'failure' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-full bg-rose-50 text-rose-700 border border-rose-200">
                            <XCircle className="w-3 h-3" /> Failed
                          </span>
                        ) : lastRun?.status === 'success' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                            <CheckCircle2 className="w-3 h-3" /> Healthy
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-full bg-gray-100 text-gray-600 border border-gray-200">
                            <Clock className="w-3 h-3" /> {noRuns ? '…' : 'Idle'}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center gap-1">
                          <button
                            onClick={() => handleRun(assetKey, component.id)}
                            disabled={!configured || readOnly || runningId === component.id}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs bg-primary text-primary-foreground rounded hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed"
                            title={readOnly ? 'Read-only -- no local component to run' : configured ? 'Materialize the latest partition (or full) now' : 'Configure required fields first'}
                          >
                            <Play className="w-3 h-3" />
                            {runningId === component.id ? 'Running…' : 'Run'}
                          </button>
                          {partition && (
                            <button
                              onClick={() => setBackfillAssetKey(assetKey)}
                              disabled={!configured || readOnly}
                              className="inline-flex items-center gap-1 px-2 py-1 text-xs text-indigo-700 border border-indigo-200 bg-indigo-50 rounded hover:bg-indigo-100 disabled:opacity-40 disabled:cursor-not-allowed"
                              title="Backfill specific partitions — e.g. re-run just 2026-07-04, or every partition after a schema change"
                            >
                              <Layers className="w-3 h-3" />
                              Backfill
                            </button>
                          )}
                          {!readOnly && (
                            <button
                              onClick={() => onEditComponent(component)}
                              className="inline-flex items-center gap-1 px-2 py-1 text-xs text-gray-700 hover:bg-gray-100 rounded"
                              title="Edit this ingestion"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                </Fragment>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Partition backfill modal — opened from row action or the detail page.
          Owns partition-picker UX, launches via partitionsApi. */}
      {backfillAssetKey && currentProject && (
        <PartitionBackfill
          open={!!backfillAssetKey}
          onOpenChange={(open) => !open && setBackfillAssetKey(null)}
          projectId={currentProject.id}
          assetKey={backfillAssetKey}
          onLaunch={handleBackfillLaunch}
        />
      )}

      <AddDataDialog
        open={addDataOpen}
        onOpenChange={setAddDataOpen}
        onSourcePicked={onAddDataSource}
        onCloudSourcePicked={onAddCloudDataSource}
      />
    </div>
  );
}

function KpiCard({
  label,
  value,
  hint,
  icon: Icon,
  iconSpin = false,
  tone,
}: {
  label: string;
  value: string | number;
  hint?: string;
  icon: any;
  iconSpin?: boolean;
  tone: 'neutral' | 'success' | 'warning';
}) {
  const toneClasses = {
    neutral: 'text-gray-500 bg-gray-100',
    success: 'text-emerald-600 bg-emerald-50',
    warning: 'text-amber-600 bg-amber-50',
  }[tone];
  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4 flex items-start gap-3">
      <div className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${toneClasses}`}>
        <Icon className={`w-5 h-5 ${iconSpin ? 'animate-spin' : ''}`} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-gray-500 uppercase tracking-wider font-medium">{label}</div>
        <div className="flex items-baseline gap-1.5 mt-0.5">
          <div className="text-2xl font-semibold text-gray-900 tabular-nums">
            {typeof value === 'number' ? value.toLocaleString() : value}
          </div>
          {hint && <div className="text-xs text-gray-500">{hint}</div>}
        </div>
      </div>
    </div>
  );
}

// Trend chart — one bar per bucket, green successes on top of red
// failures, with a rows-ingested area behind. Pure SVG so we don't pull
// in a charting lib for one view.
function TrendChart({
  trend,
  window,
}: {
  trend: { buckets: Array<{ t: number; success: number; failure: number; rows: number }>; bucketMs: number; bucketCount: number };
  window: '24h' | '7d' | '30d';
}) {
  const buckets = trend.buckets;
  const maxCount = Math.max(1, ...buckets.map((b) => b.success + b.failure));
  const maxRows = Math.max(1, ...buckets.map((b) => b.rows));
  const anyActivity = buckets.some((b) => b.success + b.failure + b.rows > 0);
  const width = 100; // percent
  const height = 100; // scaled via viewBox
  const barW = width / buckets.length;

  const fmtLabel = (t: number) => {
    const d = new Date(t);
    return window === '24h'
      ? d.toLocaleTimeString([], { hour: 'numeric' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  const rowsPath = buckets
    .map((b, i) => {
      const x = i * barW + barW / 2;
      const y = height - (b.rows / maxRows) * (height * 0.9);
      return `${i === 0 ? 'M' : 'L'} ${x} ${y}`;
    })
    .join(' ');

  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">Ingestion activity</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            {window === '24h' ? 'Hourly' : 'Daily'} runs + rows ingested across all sources
          </p>
        </div>
        <div className="flex items-center gap-3 text-[11px] text-gray-500">
          <div className="flex items-center gap-1"><span className="w-2.5 h-2.5 bg-emerald-400 rounded-sm" /> success</div>
          <div className="flex items-center gap-1"><span className="w-2.5 h-2.5 bg-rose-400 rounded-sm" /> failure</div>
          <div className="flex items-center gap-1"><span className="w-2.5 h-2.5 bg-blue-400/60 rounded-sm" /> rows</div>
        </div>
      </div>
      {!anyActivity ? (
        <div className="py-8 text-center text-xs text-gray-400">
          No activity yet in the last {window}. Materialize or preview an ingestion to start populating this chart.
        </div>
      ) : (
        <>
          <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="w-full h-40">
            {/* rows-ingested line */}
            <path d={rowsPath} fill="none" stroke="rgb(59 130 246 / 0.6)" strokeWidth={0.5} vectorEffect="non-scaling-stroke" />
            {/* bars */}
            {buckets.map((b, i) => {
              const failH = (b.failure / maxCount) * (height * 0.9);
              const succH = (b.success / maxCount) * (height * 0.9);
              const x = i * barW + barW * 0.15;
              const w = barW * 0.7;
              const failY = height - failH;
              const succY = failY - succH;
              return (
                <g key={i}>
                  {failH > 0 && <rect x={x} y={failY} width={w} height={failH} fill="rgb(251 113 133)" />}
                  {succH > 0 && <rect x={x} y={succY} width={w} height={succH} fill="rgb(52 211 153)" />}
                  {b.success + b.failure === 0 && b.rows === 0 && (
                    <rect x={x} y={height - 0.6} width={w} height={0.6} fill="rgb(229 231 235)" />
                  )}
                  <title>
                    {new Date(b.t).toLocaleString()} · {b.success} success · {b.failure} failure · {b.rows.toLocaleString()} rows
                  </title>
                </g>
              );
            })}
          </svg>
          <div className="mt-1 grid text-[10px] text-gray-400 tabular-nums" style={{ gridTemplateColumns: `repeat(${buckets.length}, 1fr)` }}>
            {buckets.map((b, i) => {
              const showLabel = window === '24h' ? i % 4 === 0 : window === '7d' ? true : i % 5 === 0;
              return (
                <div key={i} className="text-center truncate">
                  {showLabel ? fmtLabel(b.t) : ''}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

function formatCompact(n: number): string {
  if (!isFinite(n)) return '—';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return n.toLocaleString();
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// Per-row status squares — last N materializes, green/red left→right.
// Empty runs render as a light grey placeholder so the width is stable
// across rows even when a source has never been materialized.
/** Per-row trend -- bars vary by HEIGHT (rows ingested, or duration as
 *  a fallback) not just color, so you can actually see "this run moved
 *  more data" at a glance instead of a flat row of same-size squares. */
function Sparkline({ runs, size = 8 }: { runs: IngestionEvent[]; size?: number }) {
  const N = 8;
  const recent = runs.slice(-N);
  const empty = N - recent.length;
  const maxHeight = size * 2.5;
  const minHeight = Math.max(3, size * 0.4);

  const rowsValues = recent.map((e) => e.rows).filter((v): v is number => typeof v === 'number');
  const durationValues = recent.map((e) => e.duration_ms).filter((v): v is number => typeof v === 'number');
  const metric: 'rows' | 'duration_ms' | null = rowsValues.length > 0 ? 'rows' : durationValues.length > 0 ? 'duration_ms' : null;
  const values = metric === 'rows' ? rowsValues : metric === 'duration_ms' ? durationValues : [];
  const maxValue = values.length > 0 ? Math.max(...values) : 0;

  const barHeight = (e: IngestionEvent): number => {
    if (!metric) return size;
    const v = e[metric];
    if (typeof v !== 'number' || maxValue <= 0) return minHeight;
    return minHeight + (v / maxValue) * (maxHeight - minHeight);
  };

  return (
    <div className="flex items-end gap-0.5" style={{ height: maxHeight }} title={`Last ${recent.length} runs`}>
      {Array.from({ length: empty }).map((_, i) => (
        <div
          key={`e${i}`}
          style={{ width: size, height: size }}
          className="rounded-sm bg-gray-100 self-end"
        />
      ))}
      {recent.map((e, i) => {
        const color =
          e.status === 'success' ? 'bg-emerald-400'
          : e.status === 'failure' ? 'bg-rose-400'
          : 'bg-gray-300';
        const valueLabel = metric === 'rows' && typeof e.rows === 'number'
          ? `${e.rows.toLocaleString()} rows`
          : metric === 'duration_ms' && typeof e.duration_ms === 'number'
            ? `${(e.duration_ms / 1000).toFixed(1)}s`
            : null;
        return (
          <div
            key={i}
            style={{ width: size, height: barHeight(e) }}
            className={`rounded-sm ${color} self-end`}
            title={`${new Date(e.ts).toLocaleString()} — ${e.status}${valueLabel ? ` · ${valueLabel}` : ''}`}
          />
        );
      })}
    </div>
  );
}
