import { WaitsForYou } from '../AgentApprovals';
import { shownKinds, stepAbout, stepTitle } from '@/lib/stepTitle';
import { sayUnfinished } from '@/lib/unfinished';
import { plainData } from '@/lib/componentGroups';
import { memo } from 'react';
import { Handle, Position, NodeProps } from 'reactflow';
import { Layers, Database, Users, CheckCircle, X, Wand2, Search, Package, AlertTriangle, Zap, Clock, Play, Radar, Loader2 } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { projectsApi } from '@/services/api';
import { classifyStatus } from '@/lib/status';
import { useIsRunning } from '@/lib/runningAssets';
import { useProjectStore } from '@/hooks/useProject';
import { useSimpleMode } from '@/hooks/useSimpleMode';

// Icon mapping for component icons
const componentIconMap: Record<string, any> = {
  'Wand2': Wand2,
  'Database': Database,
  'Search': Search,
  'Package': Package,
};

/** Asset Graph's lens feature -- same idea as DbtLineageView's, applied
 *  to every asset type (not just dbt models). Colors come from real,
 *  non-fabricated signals: `stale_status` (Dagster's built-in FRESH/
 *  STALE/MISSING concept, no FreshnessPolicy needed), `freshness_status`
 *  (HEALTHY/WARNING/DEGRADED, only populated when a FreshnessPolicy is
 *  actually attached -- null otherwise, which the dot correctly renders
 *  as "nothing to show" rather than a fake value), and `last_run_status`
 *  (success/failure of the most recent run that targeted this asset --
 *  distinct from staleness: an asset can be STALE but its last attempt
 *  still succeeded, or FRESH from an old run after a newer one failed
 *  and got retried). All three are merged into node data server-side --
 *  see _merge_local_asset_status / _merge_local_last_run_status /
 *  _hydrate_cloud_graph in projects.py. */
export type AssetLens = 'staleness' | 'freshness' | 'checks' | 'last_run';

// Threaded through each node's `data.lens` (set by GraphEditor's
// perAssetDisplay memo), not a React Context -- a context was tried
// first to avoid touching GraphEditor's heavy graph-load effect, but
// confirmed live that switching lenses stopped recoloring nodes with
// that approach (React Flow's own internal node-rendering optimizations
// don't reliably propagate context updates to node components the way
// plain React reconciliation would). `data` changes are exactly what
// React Flow already knows how to react to, since that's its one
// contract with every node type.

const STALE_STATUS_COLOR: Record<string, string> = {
  FRESH: '#10b981',
  STALE: '#f59e0b',
  MISSING: '#9ca3af',
};
const FRESHNESS_STATUS_COLOR: Record<string, string> = {
  HEALTHY: '#10b981',
  WARNING: '#f59e0b',
  DEGRADED: '#f43f5e',
  UNKNOWN: '#9ca3af',
};

function assetLensDot(lens: AssetLens, data: any): { color: string; title: string } | null {
  if (lens === 'last_run') {
    const status = data.last_run_status as string | undefined;
    if (!status) return null;
    const c = classifyStatus(status);
    const color = c === 'success' ? '#10b981' : c === 'failure' ? '#f43f5e' : c === 'warning' ? '#f59e0b' : '#94a3b8';
    return { color, title: `Last run: ${status}` };
  }
  if (lens === 'freshness') {
    const fs = data.freshness_status as string | undefined;
    if (!fs || !FRESHNESS_STATUS_COLOR[fs]) return null;
    return { color: FRESHNESS_STATUS_COLOR[fs], title: `Freshness: ${fs}` };
  }
  if (lens === 'checks') {
    const checks = (data.checks || []) as Array<{ last_status?: string | null }>;
    if (checks.length === 0) return null;
    const buckets = checks.map((c) => classifyStatus(c.last_status));
    const worst = (['failure', 'warning', 'skipped', 'success'] as const).find((p) => buckets.includes(p));
    if (!worst) return null;
    const color = worst === 'success' ? '#10b981' : worst === 'failure' ? '#f43f5e' : worst === 'warning' ? '#f59e0b' : '#94a3b8';
    return { color, title: `Worst check status: ${worst}` };
  }
  // 'staleness' (default)
  const ss = data.stale_status as string | undefined;
  if (!ss || !STALE_STATUS_COLOR[ss]) return null;
  return { color: STALE_STATUS_COLOR[ss], title: `Staleness: ${ss}` };
}

export const ASSET_LENS_OPTIONS: { value: AssetLens; label: string }[] = [
  { value: 'last_run', label: 'Last run status' },
  { value: 'staleness', label: 'Staleness' },
  { value: 'freshness', label: 'Freshness' },
  { value: 'checks', label: 'Checks' },
];

/** Same legend pattern as DbtLineageView's LensLegend -- kept as a
 *  separate component (not shared code) since the two lens systems
 *  color by different enums (STALE/FRESH/MISSING here vs.
 *  success/failure/warning there for most lenses). */
export function AssetLensLegend({ lens }: { lens: AssetLens }) {
  const entries: { color: string; label: string }[] =
    lens === 'staleness'
      ? Object.entries(STALE_STATUS_COLOR).map(([label, color]) => ({ color, label }))
      : lens === 'freshness'
      ? Object.entries(FRESHNESS_STATUS_COLOR).map(([label, color]) => ({ color, label }))
      : [
          { color: '#10b981', label: lens === 'checks' ? 'all passing' : 'success' },
          { color: '#f43f5e', label: lens === 'checks' ? 'any failing' : 'failure' },
          { color: '#f59e0b', label: lens === 'checks' ? 'any warning' : 'warning' },
          { color: '#94a3b8', label: lens === 'checks' ? 'any skipped' : 'skipped' },
        ];
  return (
    <div className="flex items-center gap-2.5 text-[10px] text-gray-500">
      {entries.map((e) => (
        <span key={e.label} className="inline-flex items-center gap-1">
          <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ backgroundColor: e.color }} />
          {e.label}
        </span>
      ))}
    </div>
  );
}

export const AssetNode = memo(({ data, selected, id }: NodeProps) => {
  // Dagster uses a purple/blue color scheme for assets
  const hasOwners = data.owners && data.owners.length > 0;
  const hasChecks = data.checks && data.checks.length > 0;
  // How the checks went is not how making it went: the box stays green for a table that was made, and this says the rest.
  const went = ((data.checks || []) as Array<string | { name?: string; last_status?: string | null }>).filter((c) => typeof c !== 'string') as Array<{ name?: string; last_status?: string | null }>;
  const failing = went.filter((c) => classifyStatus(c.last_status) === 'failure');
  const warned = went.filter((c) => classifyStatus(c.last_status) === 'warning');
  const look = failing.length ? failing : warned;
  const checkNames = look.map((c) => stepTitle(c.name ?? '')).join(', ');
  const checksSay = failing.length ? `${failing.length} of ${data.checks.length} ${data.checks.length === 1 ? 'check' : 'checks'} didn't pass: ${checkNames}`
    : warned.length ? `${warned.length} of ${data.checks.length} ${data.checks.length === 1 ? 'check' : 'checks'} gave a warning: ${checkNames}`
    : hasChecks ? `${data.checks.length} check${data.checks.length !== 1 ? 's' : ''} set up on this step` : '';
  const isSelected = selected;

  // The AI (or a person) can leave a setting open that it couldn't know, like which file: say so here, before a run fails on it.
  const stillNeeded = sayUnfinished(data.component_attributes);
  const isIncomplete = stillNeeded !== '';
  const projectId = useProjectStore((s) => s.currentProject?.id);
  const running = useIsRunning(projectId, data.asset_key || data.label || id);
  // Unknown until Dagster has answered: offering to run a step that already has its result starts it for nothing. The map asks for it.
  const { data: made } = useQuery({
    queryKey: ['last-made', projectId], queryFn: () => projectsApi.lastMade(projectId!), enabled: false,
    select: (all) => { const it = all.assets[String(data.asset_key || data.label || id)]; return all.ready ? !!it?.at && it.ok : undefined; },
  });

  // Detect if we're in pipeline builder mode (vertical layout with delete button)
  const isPipelineBuilder = !!data.onDelete;

  // Lens dot -- only in the (non-pipeline-builder) graph view; set by
  // GraphEditor via a shared `lens` value passed into every node's data.
  const lens: AssetLens = (data.lens as AssetLens) || 'last_run';
  const lensDot = isPipelineBuilder ? null : assetLensDot(lens, data);

  const { simple } = useSimpleMode();
  const kinds = shownKinds(data.kinds, simple);

  // Truncate description to 60 characters for display
  const description = plainData(stepAbout(data, simple));
  const hasDescription = description.length > 0;
  const truncatedDescription = description.length > 60 ? description.substring(0, 60) + '...' : description;

  // Handle styles - make them visible and connectable always
  const handleStyle = {
    width: '10px',
    height: '10px',
    borderRadius: '50%',
    border: '1.5px solid #6366f1',
    background: '#ffffff',
    cursor: 'crosshair',
    opacity: data.onDelete ? 0 : 1, // Hidden visually in pipeline builder but still connectable
  };

  return (
    <div
      className={`relative shadow-sm rounded-md bg-white min-w-[160px] max-w-[220px] transition-shadow hover:shadow-md ${
        isSelected
          ? 'border-2 border-primary ring-2 ring-primary/20'
          : isIncomplete
          ? 'border-2 border-amber-500 ring-1 ring-amber-200'
          : 'border border-gray-200'
      }`}
      title={
        isIncomplete
          ? `Still needed: ${stillNeeded}`
          : hasDescription
          ? description
          : ''
      }
    >
      {/* Delete button */}
      {data.onDelete && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            data.onDelete(id);
          }}
          className="absolute -top-1.5 -right-1.5 z-10 w-5 h-5 bg-red-500 hover:bg-red-600 rounded-full flex items-center justify-center shadow-md transition-colors"
          title="Remove asset from pipeline"
        >
          <X className="w-3 h-3 text-white" />
        </button>
      )}

      {/* Large enough to see when the map is zoomed out, where the badge below can't be read. */}
      {look.length > 0 && !data.onDelete && (
        <span
          role="img" aria-label={checksSay} title={checksSay}
          className={`absolute -top-2.5 -right-2.5 z-10 w-6 h-6 rounded-full border-2 border-white flex items-center justify-center text-white shadow ${failing.length ? 'bg-rose-600' : 'bg-amber-500'}`}
        >
          {failing.length ? <X className="w-4 h-4" strokeWidth={3} /> : <AlertTriangle className="w-3.5 h-3.5" />}
        </span>
      )}

      {/* Input handles - top/bottom for pipeline builder, left for lineage */}
      {isPipelineBuilder ? (
        <Handle
          type="target"
          position={Position.Top}
          id="top"
          style={handleStyle}
        />
      ) : (
        <Handle
          type="target"
          position={Position.Left}
          id="left"
          style={handleStyle}
        />
      )}

      {/* Header with asset icon and key */}
      <div
        className={`group/header px-2 py-1.5 rounded-t-md ${isIncomplete ? 'bg-amber-500' : lensDot ? '' : 'bg-primary'}`}
        style={!isIncomplete && lensDot ? { backgroundColor: lensDot.color } : undefined}
        title={!isIncomplete && lensDot ? lensDot.title : undefined}
      >
        <div className="flex items-center space-x-1.5">
          <div className="flex-shrink-0">
            <Layers className="w-3.5 h-3.5 text-white" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-xs font-semibold text-white truncate" title={data.asset_key || data.label}>
              {stepTitle(String(data.asset_key || data.label), data.source_component)}
            </div>
          </div>
          {isIncomplete && (
            <div
              className="flex-shrink-0"
              title={`Still needed: ${stillNeeded}`}
            >
              <AlertTriangle className="w-3.5 h-3.5 text-white" />
            </div>
          )}
          {/* Run to here — materializes this asset + all upstream, then opens
              the data preview. Only shown in the graph view (not pipeline
              builder), and only when the parent wires up the callback. */}
          {!isPipelineBuilder && data.onRunToHere && !isSelected && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                data.onRunToHere(data.asset_key || data.label);
              }}
              disabled={running}
              className="flex-shrink-0 opacity-0 group-hover/header:opacity-100 focus:opacity-100 data-[running=true]:opacity-100 w-5 h-5 rounded flex items-center justify-center bg-white/20 hover:bg-white/30 disabled:cursor-wait transition-opacity"
              data-running={running ? 'true' : 'false'}
              title={data.is_dagster_plus ? 'Run this step on Dagster+' : 'Run this step and every step before it, then show what it made'}
            >
              {running ? (
                <Loader2 className="w-3 h-3 text-white animate-spin" />
              ) : (
                <Play className="w-3 h-3 text-white fill-white" />
              )}
            </button>
          )}
        </div>
      </div>

      {/* Body with metadata facets */}
      <div className="px-2 py-1.5 space-y-1">
        {/* Label if different from asset key */}
        {data.label && data.label !== data.asset_key && (
          <div className="text-[10px] text-gray-700 font-medium truncate leading-tight">
            {data.label}
          </div>
        )}

        {/* Description - truncated with tooltip on hover */}
        {hasDescription && (
          <div
            className="text-[10px] text-gray-600 line-clamp-1 cursor-help leading-tight"
            title={description}
          >
            {truncatedDescription}
          </div>
        )}

        {/* Not run yet: one click runs it (plus only the upstream that has no result yet) and opens what it made. */}
        {data.provisional && <div role="status" className="mt-1 text-[10px] text-gray-500">Setting up…</div>}
        {!isPipelineBuilder && !data.provisional && data.is_executable !== false && data.onRunForResult && (running || (made === false && classifyStatus(data.last_run_status) !== 'success')) && (
          <button
            type="button"
            disabled={running}
            onClick={(e) => {
              e.stopPropagation();
              data.onRunForResult(data.asset_key || data.label);
            }}
            className="nodrag inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium text-gray-600 bg-gray-50 border border-gray-200 hover:bg-gray-100 disabled:opacity-60"
            title="Run this step (and any step before it that hasn't run yet), then show what it made"
          >
            {/* Small and to the left: as wide as the box, a click meant to open the step started it. */}
            {running ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <Play className="w-2.5 h-2.5" />}
            {running ? 'Running…' : 'Run'}
          </button>
        )}

        {/* Metadata badges (facets) */}
        <div className="flex flex-wrap gap-1 pt-0.5">
          {isIncomplete && (
            <div
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-100 text-amber-800 border border-amber-300"
              title={`Still needed: ${stillNeeded}`}
            >
              <AlertTriangle className="w-2.5 h-2.5" />
              <span>Needs setup</span>
            </div>
          )}
          {(data.kinds || []).includes('approve') && projectId && <WaitsForYou projectId={projectId} assetKey={String(data.asset_key || data.label)} />}
          {/* No badge for the group: the frame around it has its name, and the button that folds it up. */}
          {/* Owners badge */}
          {hasOwners && (
            <div
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-purple-100 text-purple-700 border border-purple-300"
              title={`Owners: ${data.owners.join(', ')}`}
            >
              <Users className="w-2.5 h-2.5" />
              <span>{data.owners.length}</span>
            </div>
          )}

          {/* Source component badge with icon. Not for a generated id (comp-1797985057736), or for where the project comes from: they say nothing. */}
          {data.source_component && !/^((community_)?comp-\d+|dagster_plus)$/.test(data.source_component) && (() => {
            const componentIconName = data.component_icon;
            const ComponentIcon = componentIconName ? componentIconMap[componentIconName] || Package : Package;
            const componentName = data.source_component.replace('community_', '').replace(/_/g, ' ');
            // Named after the step itself: the title says it already.
            if (String(data.asset_key || data.label || '').split('/').pop()?.replace(/_/g, ' ') === componentName) return null;

            return (
              <div
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-purple-100 text-purple-700 border border-purple-300"
                title={`Generated by: ${componentName}`}
              >
                <ComponentIcon className="w-2.5 h-2.5" />
                <span className="truncate max-w-[80px]">{componentName}</span>
              </div>
            );
          })()}

          {/* Asset checks badge — clickable */}
          {hasChecks && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                const firstCheck = look[0] ?? data.checks[0]; // the one to look at, when there is one
                const name = typeof firstCheck === 'string' ? firstCheck : firstCheck?.name;
                if (name) data.onPrimitiveClick?.('asset_check', name, data.asset_key);
              }}
              // Neutral unless something is wrong: orange looked like "1 problem" when it only counted the checks that are set up.
              className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium border cursor-pointer ${
                failing.length ? 'bg-rose-600 text-white border-rose-600 hover:bg-rose-700'
                  : warned.length ? 'bg-amber-100 text-amber-800 border-amber-400 hover:bg-amber-200'
                  : 'bg-gray-100 text-gray-600 border-gray-300 hover:bg-gray-200'}`}
              title={checksSay}
            >
              {failing.length ? <X className="w-2.5 h-2.5" strokeWidth={3} /> : warned.length ? <AlertTriangle className="w-2.5 h-2.5" /> : <CheckCircle className="w-2.5 h-2.5" />}
              <span>{failing.length ? `${failing.length} of ${data.checks.length} didn't pass` : warned.length ? `${warned.length} of ${data.checks.length} warned` : data.checks.length}</span>
            </button>
          )}

          {/* Jobs badge — clickable */}
          {data.jobs && data.jobs.length > 0 && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                data.onPrimitiveClick?.('job', data.jobs![0]);
              }}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-indigo-100 text-indigo-700 border border-indigo-300 hover:bg-indigo-200 cursor-pointer"
              title={data.jobs.length === 1 ? `Job: ${data.jobs[0]}` : `Jobs: ${data.jobs.join(', ')}`}
            >
              <Play className="w-2.5 h-2.5" />
              <span>{data.jobs.length}</span>
            </button>
          )}

          {/* Schedules badge — clickable */}
          {data.schedules && data.schedules.length > 0 && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                data.onPrimitiveClick?.('schedule', data.schedules![0]);
              }}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-sky-100 text-sky-700 border border-sky-300 hover:bg-sky-200 cursor-pointer"
              title={data.schedules.length === 1 ? `Schedule: ${data.schedules[0]}` : `Schedules: ${data.schedules.join(', ')}`}
            >
              <Clock className="w-2.5 h-2.5" />
              <span>{data.schedules.length}</span>
            </button>
          )}

          {/* Sensors badge — clickable */}
          {data.sensors && data.sensors.length > 0 && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                data.onPrimitiveClick?.('sensor', data.sensors![0]);
              }}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-fuchsia-100 text-fuchsia-700 border border-fuchsia-300 hover:bg-fuchsia-200 cursor-pointer"
              title={data.sensors.length === 1 ? `Sensor: ${data.sensors[0]}` : `Sensors: ${data.sensors.join(', ')}`}
            >
              <Radar className="w-2.5 h-2.5" />
              <span>{data.sensors.length}</span>
            </button>
          )}

          {/* Kinds — small tech tags (dbt, duckdb, python, etc.) */}
          {kinds.slice(0, 3).map((kind: string) => (
            <div
              key={kind}
              className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-700 border border-slate-300"
              title={`Kind: ${kind}`}
            >
              {kind}
            </div>
          ))}
          {kinds.length > 3 && (
            <div
              className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-300"
              title={kinds.slice(3).join(', ')}
            >
              +{kinds.length - 3}
            </div>
          )}

          {/* Automation condition badge */}
          {data.automation_condition && (
            <div
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-100 text-emerald-700 border border-emerald-300"
              title={typeof data.automation_condition === 'string' ? data.automation_condition : JSON.stringify(data.automation_condition)}
            >
              <Zap className="w-2.5 h-2.5" />
              <span>auto</span>
            </div>
          )}

        </div>
      </div>

      {/* Output handles - bottom for pipeline builder, right for lineage */}
      {isPipelineBuilder ? (
        <Handle
          type="source"
          position={Position.Bottom}
          id="bottom"
          style={handleStyle}
        />
      ) : (
        <Handle
          type="source"
          position={Position.Right}
          id="right"
          style={handleStyle}
        />
      )}
    </div>
  );
});

AssetNode.displayName = 'AssetNode';
