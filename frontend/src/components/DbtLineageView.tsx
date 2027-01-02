import { useMemo } from 'react';
import ReactFlow, {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MiniMap,
  ReactFlowProvider,
  type Edge,
  type Node,
  type NodeProps,
  Position,
} from 'reactflow';
import { ScrollIsPan } from './ScrollIsPan';
import 'reactflow/dist/style.css';
import { projectsApi } from '@/services/api';
import { classifyStatus, type StatusBucket } from '@/lib/status';
import { runWord } from '@/lib/dbtPage';
import { dbtPicture, DBT_BOX, HOW, type Around, type DbtBox } from '@/lib/dbtPicture';
import { stepTitle } from '@/lib/stepTitle';
import { AlertCircle, Box, Camera, ChartColumn, CheckCircle2, Database, Layers as LayersIcon, MinusCircle, Table as TableIcon, XCircle } from 'lucide-react';

// dbt Cloud calls this "Lenses" -- coloring the DAG by a chosen dimension
// instead of (or alongside) resource type. "freshness" isn't here: dbt
// models don't carry a per-model freshness status today (only sources do,
// via a separate dbt-source-freshness endpoint/FreshnessPill elsewhere) --
// adding it as a lens would mean fabricating a signal, not surfacing one.
export type Lens = 'status' | 'materialization' | 'tests';
export const LENS_OPTIONS: { value: Lens; label: string }[] = [
  { value: 'status', label: 'How the last run went' },
  { value: 'tests', label: 'How the tests went' },
  { value: 'materialization', label: 'What it is built as' },
];

const MATERIALIZATION_COLORS: Record<string, string> = {
  view: '#60a5fa',
  table: '#10b981',
  incremental: '#a78bfa',
  ephemeral: '#9ca3af',
  materialized_view: '#14b8a6',
};

/** Worst-first so one failing test flags the whole model even if nine
 *  others passed. */
const TEST_STATUS_PRIORITY: StatusBucket[] = ['failure', 'warning', 'skipped', 'success', 'unknown'];

function worstTestStatus(model: any): StatusBucket | null {
  const tests = model?.tests_detail as Array<{ last_run_status?: string | null }> | undefined;
  if (!tests || tests.length === 0) return null;
  const buckets = tests.map((t) => classifyStatus(t.last_run_status));
  for (const p of TEST_STATUS_PRIORITY) {
    if (buckets.includes(p)) return p;
  }
  return null;
}

const STATUS_DOT_COLOR: Record<StatusBucket, string> = {
  success: '#10b981',
  failure: '#f43f5e',
  warning: '#f59e0b',
  skipped: '#94a3b8',
  unknown: '',
};

/** Returns the lens dot's color + tooltip for one node, or null when the
 *  active lens has nothing to show for this node (e.g. materialization
 *  lens on a source). */
function lensDot(lens: Lens, model: any): { color: string; title: string } | null {
  if (lens === 'materialization') {
    const mat = model?.materialization as string | undefined;
    if (!mat) return null;
    return { color: MATERIALIZATION_COLORS[mat] || '#cbd5e1', title: HOW[mat] ?? mat };
  }
  if (lens === 'tests') {
    const bucket = worstTestStatus(model);
    if (!bucket || !STATUS_DOT_COLOR[bucket]) return null;
    return { color: STATUS_DOT_COLOR[bucket], title: `Tests: ${{ success: 'all passed', failure: "one or more didn't pass", warning: 'one or more gave a warning', skipped: 'skipped', unknown: '' }[bucket]}` };
  }
  // 'status'
  const bucket = classifyStatus(model?.last_run_status);
  if (!STATUS_DOT_COLOR[bucket]) return null;
  return { color: STATUS_DOT_COLOR[bucket], title: `Last run: ${runWord(model?.last_run_status).toLowerCase()}` };
}

interface DbtLineageViewProps {
  models: Awaited<ReturnType<typeof projectsApi.listDbtModels>>['models'];
  /** What this project does before and after dbt. */
  around?: Around;
  onAssetClick?: (assetKey: string) => void;
  onModelClick?: (uniqueId: string) => void;
  selectedUniqueId?: string | null;
  /** Owned by the caller (DbtPanel's tab-bar row), not this component --
   * matches the main Asset Graph's toolbar-dropdown pattern instead of a
   * floating-in-canvas control. Defaults to 'status' for any caller that
   * doesn't care about lenses. */
  lens?: Lens;
}

/**
 * The models, sources, seeds and snapshots of a dbt project from left to right, drawn like the steps of an agent.
 * The mark on a box says what the chosen lens shows. Clicking one opens the same details as in the table.
 */
export function DbtLineageView({ models, around, onAssetClick, onModelClick, selectedUniqueId, lens = 'status' }: DbtLineageViewProps) {
  // Where the boxes go depends only on the models, so picking one or another lens doesn't work it out again.
  const placed = useMemo(() => dbtPicture(models, around, (k) => stepTitle(k)), [models, around]);
  const near = useMemo(() => {
    const lit = new Set<string>();
    if (selectedUniqueId) for (const l of placed.lines) if (l.source === selectedUniqueId || l.target === selectedUniqueId) lit.add(`${l.source}>${l.target}`);
    return lit;
  }, [placed, selectedUniqueId]);
  const nodes: Node<BoxData>[] = useMemo(() => placed.boxes.map((b) => ({
    id: b.id, type: 'dbt', position: { x: b.x, y: b.y }, width: DBT_BOX.width, height: DBT_BOX.height, data: { ...b, lens, picked: b.id === selectedUniqueId },
  })), [placed, lens, selectedUniqueId]);
  const edges: Edge[] = useMemo(() => placed.lines.map((l) => {
    const lit = near.has(`${l.source}>${l.target}`);
    return { id: `${l.source}>${l.target}`, ...l, zIndex: lit ? 1 : 0, style: { stroke: lit ? VIOLET : '#9ca3af', strokeWidth: 2 } };
  }), [placed, near]);

  if (models.length === 0) {
    return (
      <div className="p-8 text-center text-sm text-gray-500">
        No dbt models yet. They show up here once the project has some.
      </div>
    );
  }

  return (
    <div className="w-full h-full relative" style={{ minHeight: 500 }}>
      <ReactFlowProvider>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          fitView
          fitViewOptions={{ padding: 0.1, maxZoom: 1 }}
          minZoom={0.05}
          onlyRenderVisibleElements={nodes.length > 200}
          nodesDraggable={false}
          nodesConnectable={false}
          proOptions={{ hideAttribution: true }}
          // A source that isn't read in full has no details to open.
          onNodeClick={(_, node) => { if (node.data.model) onModelClick?.(node.id); else if (node.data.assetKey) onAssetClick?.(node.data.assetKey); }}
        ><ScrollIsPan />
          <Background variant={BackgroundVariant.Dots} gap={16} size={1} />
          <Controls showInteractive={false} />
          {nodes.length > 25 && <MiniMap pannable zoomable nodeColor={(n) => KIND[n.data?.kind]?.mini ?? '#818cf8'} />}
        </ReactFlow>
      </ReactFlowProvider>
    </div>
  );
}

export function LensLegend({ lens }: { lens: Lens }) {
  const entries: { color: string; label: string }[] =
    lens === 'materialization'
      ? Object.entries(MATERIALIZATION_COLORS).map(([label, color]) => ({ color, label }))
      : [
          { color: STATUS_DOT_COLOR.success, label: lens === 'tests' ? 'all passing' : 'success' },
          { color: STATUS_DOT_COLOR.failure, label: lens === 'tests' ? 'any failing' : 'failure' },
          { color: STATUS_DOT_COLOR.warning, label: lens === 'tests' ? 'any warning' : 'warning' },
          { color: STATUS_DOT_COLOR.skipped, label: lens === 'tests' ? 'any skipped' : 'skipped' },
        ];
  return (
    <div className="px-2 py-1.5 text-[10px] bg-white/95 border border-gray-200 rounded shadow-sm pointer-events-none space-y-0.5">
      {entries.map((e) => (
        <div key={e.label} className="flex items-center gap-1.5">
          <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ backgroundColor: e.color }} />
          <span className="text-gray-600">{e.label}</span>
        </div>
      ))}
    </div>
  );
}

const VIOLET = '#8b5cf6';
const DOT: React.CSSProperties = { width: 12, height: 12, background: '#fff', border: `2px solid ${VIOLET}` };
const KIND: Record<string, { icon: typeof Database; look: string; mini: string }> = {
  source: { icon: Database, look: 'text-blue-600', mini: '#60a5fa' },
  seed: { icon: TableIcon, look: 'text-amber-600', mini: '#fbbf24' },
  snapshot: { icon: Camera, look: 'text-purple-600', mini: '#a78bfa' },
  model: { icon: LayersIcon, look: 'text-indigo-600', mini: '#818cf8' },
  asset: { icon: Box, look: 'text-gray-600', mini: '#9ca3af' },
  exposure: { icon: ChartColumn, look: 'text-emerald-600', mini: '#34d399' },
};
type BoxData = DbtBox & { lens: Lens; picked: boolean };

function Mark({ lens, model }: { lens: Lens; model: any }) {
  const dot = lensDot(lens, model);
  if (!dot) return null;
  if (lens === 'materialization') return <span role="img" aria-label={dot.title} title={dot.title} className="h-2.5 w-2.5 flex-shrink-0 rounded-full" style={{ backgroundColor: dot.color }} />;
  const bucket = lens === 'tests' ? worstTestStatus(model) : classifyStatus(model?.last_run_status);
  const Icon = bucket === 'success' ? CheckCircle2 : bucket === 'failure' ? XCircle : bucket === 'warning' ? AlertCircle : MinusCircle;
  return <span title={dot.title} className="flex-shrink-0"><Icon className="h-4 w-4" style={{ color: dot.color }} aria-label={dot.title} /></span>;
}

function DbtGraphNode({ data }: NodeProps<BoxData>) {
  const { icon: Icon, look } = KIND[data.kind] ?? KIND.model;
  return (
    <div style={DBT_BOX} title={data.full} className={`relative flex items-center gap-2 rounded-lg border px-3 ${data.model ? 'bg-white' : 'bg-gray-100'} ${data.model || data.assetKey ? 'cursor-pointer hover:border-violet-400' : ''} ${data.picked ? 'border-violet-500 ring-1 ring-violet-500' : 'border-gray-300'}`}>
      {data.before && <Handle type="target" position={Position.Left} style={DOT} />}
      <Icon className={`h-4 w-4 flex-shrink-0 ${look}`} aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-gray-900">{data.title}</span>
        <span className="block truncate text-xs text-gray-500">{data.detail}</span>
      </span>
      <Mark lens={data.lens} model={data.model} />
      {data.after && <Handle type="source" position={Position.Right} style={DOT} />}
    </div>
  );
}
const nodeTypes = { dbt: DbtGraphNode };
