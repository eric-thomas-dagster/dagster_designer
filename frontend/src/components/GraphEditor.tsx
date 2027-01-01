import { ago, ownTags, tagWords } from '@/lib/catalog';
import { useCarriedOver } from '@/lib/mapCarry';
import { openRun } from '@/lib/runLink';
import { Few } from './Few';
import { useQuery } from '@tanstack/react-query';
import { onFocusOnMap, takeFocusOnMap } from '@/lib/mapFocus';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { PageHeader } from './PageHeader';
import { askWhatGoesIn } from './AgentRun';
import { EmptyProjectGuide } from './EmptyProjectGuide';
import { blocksOverlap, layoutLeftToRight, lineEnds, PAD_BOTTOM, DEFAULT_NODE_H, DEFAULT_NODE_W, PAD_TOP, PAD_X, placeNewBoxes, nearestClearSpot } from '@/lib/graphLayout';
import { groupTitle, shownKinds, stepAbout, stepTitle } from '@/lib/stepTitle';
import { isManualLayout, markManualLayout } from '@/lib/manualLayout';
import { ioIncompatibility } from '@/lib/ioCompat';
import { takeToShow } from '@/lib/newStep';
import { SaveTemplateDialog } from './SaveTemplateDialog';
import { connectingStep, deleteStep, newStepLoads, onStepEdit, rememberPlace } from '@/lib/stepEdits';
import { createHistory, createLineQueue, droppedStep, getMapDrop, makesLoop, setMapDrop, underPoint, type Edit, type LineChange } from '@/lib/mapEdits';
import { AddStepHere } from './AddStepHere';
import { createPortal } from 'react-dom';
import ReactFlow, {
  Node,
  Edge,
  EdgeChange,
  addEdge,
  Connection,
  useNodesState,
  useEdgesState,
  useReactFlow,
  ReactFlowProvider,
  Controls,
  Background,
  BackgroundVariant,
  NodeTypes,
  EdgeTypes,
  NodeProps,
  Handle,
  Position,
  useViewport,
  EdgeProps,
  getBezierPath,
  BaseEdge,
  EdgeLabelRenderer,
  ConnectionMode,
  Panel,
  getNodesBounds,
  getViewportForBounds,
} from 'reactflow';
import { KeepSelectedInView } from '@/lib/keepInView';
import { MapOverview } from './MapOverview';
import 'reactflow/dist/style.css';
import { ComponentNode } from './nodes/ComponentNode';
import { AssetNode, type AssetLens, ASSET_LENS_OPTIONS } from './nodes/AssetNode';
import { DraftNode } from './DraftNode';
import type { ComponentInstance } from '@/types';
import { MapUseLine, MapUseList, MapUseMenu, showPicker, type PickedUse } from './MapUses';
import { definedBy, mapUses, usesForLayout } from '@/lib/mapUses';
import { useDrafts } from '@/hooks/useDrafts';
import { usePreviews } from '@/hooks/usePreviews';
import { Launchpad } from './Launchpad';
import { lazyComponent } from '../lib/lazyComponent';
// Loaded the first time it is shown, not at startup.
const DataPreviewModal = lazyComponent(() => import('./DataPreviewModal'), 'DataPreviewModal');
import { AssetIOPanel } from './AssetIOPanel';
import { DagsterAIBar } from './DagsterAIBar';
import { AddDataDialog } from './AddDataDialog';
import type { IngestionPrefill } from '../lib/ingestionWizardFlow';
import { notify, confirmDialog } from './Notifications';
import { MapIdeas } from './MapIdeas';
import { startRun, useAnyRunning } from '@/lib/runningAssets';
import { runLive } from '@/lib/liveRun';
import { leftOutNote, stepsForPart } from '@/lib/partRun';
import { announceRan, seeResultAction, showOnMap, assetsToRunForResult, setResultViewer } from '@/lib/runResult';
import { classifyStatus } from '@/lib/status';
import { materializeFailure } from '@/lib/materializeError';
import { LazyCatalog } from './LazyCatalog';
import { AutoCoverageModal } from './AssetDetailPage';
import { useGroupByCodeLocation } from '@/hooks/useGroupByCodeLocation';
import { GroupByLocationToggle } from './GroupByLocationToggle';
import { SortableTh, nextSortState } from './SortableTh';

/** Its rows, or for somebody who is on another page by now, a line that leads to them. */
function tellWhatItMade(assetKey: string) {
  announceRan([assetKey]);
  if (!showOnMap(assetKey)) notify.success(`Done: ${stepTitle(assetKey)} ran.`, { action: seeResultAction([assetKey]), durationMs: 10000 });
}

type CatalogSortColumn = 'asset_key' | 'group' | 'made' | 'checks';
import { useProjectStore } from '@/hooks/useProject';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { projectsApi, componentsApi, partitionsApi, API_BASE } from '@/services/api';
import { Bookmark, Play, Plug, Plus, Wrench, Layers, CheckCircle, Group, Ungroup, Undo2, Redo2 } from 'lucide-react';
import type { GraphNode, GraphEdge, ComponentSchema, LazyGraphInfo } from '@/types';
import { dbg } from '@/lib/debug';
import { lineWords, mapGroup, placeGroups, tellGroupsApart } from '@/lib/mapGroups';
import { isWatchedTable } from '@/lib/watchDatabase';
import { IS_MAC } from '@/lib/platform';
import { keyParts } from '@/lib/shortcuts';
import { takePendingAddData } from './WelcomeScreen';
import type { ConfigureAuthoringPayload } from './AddComponentModal';
import { Term, Plain } from './Term';

// Node for the "collapse to groups" mode. Fixed width (so edges hit
// consistent x-anchors), auto height (so content doesn't leave blank
// space below). The whole card is clickable to expand -- ReactFlow
// still lets the underlying drag through when the user actually
// initiates a drag gesture, so making the card the click target is
// safe and much more discoverable than a small button.
const GroupNode = memo(({ data }: NodeProps) => {
  // Click handling for group cards lives on the ReactFlow onNodeClick
  // handler in GraphEditorInner (see: node.type === 'assetGroup'). We
  // deliberately don't attach onClick here -- fighting ReactFlow's
  // pointer event system inside custom nodes made the click zone feel
  // unreliable. The whole card is a click target via cursor:pointer
  // and ReactFlow's native onNodeClick.
  const kinds: string[] = data?.kinds || [];
  const codeLocations: string[] = data?.codeLocations || [];
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} style={{ background: '#6366f1', pointerEvents: 'none' }} />
      <div
        className="rounded-lg border-2 border-indigo-300 bg-gradient-to-br from-indigo-50 to-white shadow-md p-2.5 hover:border-indigo-500 hover:shadow-lg hover:from-indigo-100 transition cursor-pointer"
        style={{ width: 220 }}
        title="Click anywhere to expand this group's assets"
        // Same fix as GroupOverlay's header: a fast double-click here is
        // a real dblclick event separate from the two onNodeClick calls
        // it also fires, and that dblclick still bubbles up to React
        // Flow's zoomOnDoubleClick (on by default) unless stopped here --
        // otherwise a quick double-click zooms the camera in on this
        // card, making every other group look like it vanished.
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Layers className="w-4 h-4 text-indigo-600 flex-shrink-0" />
            <div className="min-w-0">
              <div className="font-semibold text-sm text-indigo-900 truncate">{data?.label || 'ungrouped'}</div>
              {/* Matches Dagster's own asset-group header: shown only when
                  the group's assets span more than one code location
                  (single-repo groups/projects have nothing worth
                  disambiguating). Full opacity + its own line rather than
                  folded into the title row so it doesn't read as decoration. */}
              {codeLocations.length > 0 && (
                <div className="text-[10px] text-indigo-600 truncate" title={codeLocations.join(', ')}>
                  {codeLocations.join(', ')}
                </div>
              )}
            </div>
          </div>
          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 border border-indigo-200 flex-shrink-0">
            {data?.assetCount || 0}
          </span>
        </div>
        {kinds.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-1.5">
            {kinds.slice(0, 4).map((k) => (
              <span key={k} className="text-[9px] font-mono px-1 py-0.5 rounded bg-white border border-indigo-200 text-indigo-700">{k}</span>
            ))}
            {kinds.length > 4 && (
              <span className="text-[9px] text-indigo-600 self-center">+{kinds.length - 4}</span>
            )}
          </div>
        )}
        {(data?.withChecks || 0) > 0 && (
          <div className="text-[10px] text-emerald-700 mt-1 flex items-center gap-1">
            <CheckCircle className="w-3 h-3" />
            {data.withChecks} with checks
          </div>
        )}
        <div className="text-[10px] text-indigo-700 mt-1.5 font-medium">
          Click to expand →
        </div>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} style={{ background: '#6366f1', pointerEvents: 'none' }} />
    </>
  );
});

const nodeTypes: NodeTypes = {
  component: ComponentNode,
  asset: AssetNode,
  // ReactFlow reserves 'group' as a subflow-container node type and
  // wraps it in a default dashed outer container -- register under a
  // custom name so our card renders alone.
  assetGroup: GroupNode,
  // Draft components pending PR promotion — rendered as amber dashed
  // cards to signal "not in prod yet."
  draft: DraftNode,
  mapUse: MapUseList,
};

/** A line's path, and where its middle is. */
function useLine({ source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition }: EdgeProps) {
  const { getNode } = useReactFlow();
  const across = sourcePosition === Position.Right && targetPosition === Position.Left;
  const { back, ...ends } = lineEnds({ sourceX, sourceY, targetX, targetY }, across ? getNode(source)?.width : null, across ? getNode(target)?.width : null);
  const [path, labelX, labelY] = getBezierPath({ ...ends, sourcePosition: back ? Position.Left : sourcePosition, targetPosition: back ? Position.Right : targetPosition });
  return { path, labelX, labelY, back };
}

function MapLine(props: EdgeProps) {
  const { path, labelX, labelY, back } = useLine(props);
  return (
    <g data-line-back={back || undefined}>
      {props.data?.words && <title>{props.data.words}</title>}
      <BaseEdge id={props.id} path={path} markerEnd={props.markerEnd} style={props.style} interactionWidth={props.interactionWidth}
        label={props.label} labelX={labelX} labelY={labelY}
        labelStyle={props.labelStyle} labelShowBg={props.labelShowBg} labelBgStyle={props.labelBgStyle} labelBgPadding={props.labelBgPadding} labelBgBorderRadius={props.labelBgBorderRadius} />
    </g>
  );
}

// Custom edge component that shows delete button when clicked for custom edges
function CustomEdge(props: EdgeProps) {
  const { id, source, target, data, markerEnd, selected } = props;

  dbg('[CustomEdge] Component called for edge:', id, 'source:', source, 'target:', target, 'data.is_custom:', data?.is_custom, 'selected:', selected);

  const { path: edgePath, labelX, labelY } = useLine(props);

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    window.dispatchEvent(new CustomEvent(REMOVE_LINE, { detail: id }));
  };

  const isCustom = data?.is_custom === true;

  // For non-custom edges, just render a simple edge
  if (!isCustom) {
    return <BaseEdge id={id} path={edgePath} markerEnd={markerEnd} />;
  }

  dbg('[CustomEdge]', id, '- selected:', selected, 'isCustom:', isCustom);

  return (
    <>
      {/* Invisible wider path for easier clicking - 20px hit area */}
      <path
        d={edgePath}
        fill="none"
        stroke="transparent"
        strokeWidth={20}
        style={{
          cursor: 'pointer',
        }}
      />

      {/* Visible edge line - thicker when selected */}
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        style={{
          stroke: '#f59e0b',
          strokeWidth: selected ? 4 : 2,
          strokeDasharray: '5,5',
          transition: 'stroke-width 0.15s',
          cursor: 'pointer',
          pointerEvents: 'none', // Let the invisible path handle clicks
        }}
      />

      {/* Delete button at center of path - only shown when edge is selected */}
      {selected && (
        <EdgeLabelRenderer>
          <div
            style={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
              pointerEvents: 'all',
              zIndex: 1000,
            }}
            className="nodrag nopan"
          >
            <button
              onClick={handleDelete}
              title="Remove this line" aria-label="Remove this line"
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '50%',
                backgroundColor: '#dc2626',
                color: 'white',
                border: '4px solid white',
                boxShadow: '0 4px 12px rgba(0, 0, 0, 0.4)',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: '24px',
                fontWeight: 'bold',
                transition: 'transform 0.1s',
              }}
              onMouseEnter={(e) => e.currentTarget.style.transform = 'scale(1.1)'}
              onMouseLeave={(e) => e.currentTarget.style.transform = 'scale(1)'}
            >
              ×
            </button>
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const edgeTypes: EdgeTypes = {
  default: MapLine,
  custom: CustomEdge,
  mapUse: MapUseLine,
};

// Cache for component schemas
const componentSchemasCache = new Map<string, ComponentSchema>();

// Helper to get IO metadata from component schema
interface IOMetadata {
  inputs?: {
    type: string;
    required?: boolean;
    accepts_multiple?: boolean;
    conditional?: boolean;
    condition?: string;
  };
  outputs?: {
    type: string;
    conditional?: boolean;
    condition?: string;
  };
}

function getIOMetadata(schema: any): IOMetadata | null {
  return schema?.['x-dagster-io'] || null;
}

// Helper to extract all IO metadata for a node
function extractNodeIOMetadata(sourceComponent: string | null | undefined): {
  io_output_type: string | null;
  io_input_type: string | null;
  io_input_required: boolean;
} {
  if (!sourceComponent) {
    return {
      io_output_type: null,
      io_input_type: null,
      io_input_required: false,
    };
  }

  const schema = componentSchemasCache.get(sourceComponent);
  if (!schema) {
    return {
      io_output_type: null,
      io_input_type: null,
      io_input_required: false,
    };
  }

  const ioMetadata = getIOMetadata(schema.schema);
  return {
    io_output_type: ioMetadata?.outputs?.type || null,
    io_input_type: ioMetadata?.inputs?.type || null,
    io_input_required: ioMetadata?.inputs?.required || false,
  };
}

// Helper to get output type from a node
function getNodeOutputType(node: Node): string | null {
  if (!node) return null;

  // For asset nodes, check if they're generated from components with IO metadata
  if (node.data?.node_kind === 'asset' && node.data?.source_component) {
    const sourceComponentType = node.data.source_component;
    const schema = componentSchemasCache.get(sourceComponentType);
    if (schema) {
      const ioMetadata = getIOMetadata(schema.schema);
      if (ioMetadata?.outputs) {
        // Handle conditional outputs
        if (ioMetadata.outputs.conditional && ioMetadata.outputs.condition) {
          // For now, we'll assume conditional outputs might be present
          // TODO: Evaluate condition against node attributes
          return ioMetadata.outputs.type;
        }
        return ioMetadata.outputs.type;
      }
    }
  }

  // For component nodes, check schema directly
  if (node.type === 'component' && node.data?.component_type) {
    const schema = componentSchemasCache.get(node.data.component_type);
    if (schema) {
      const ioMetadata = getIOMetadata(schema.schema);
      if (ioMetadata?.outputs) {
        return ioMetadata.outputs.type;
      }
    }
  }

  return null;
}

// Helper to get input type from a node
function getNodeInputType(node: Node): string | null {
  if (!node) return null;

  // Only component nodes can have input requirements
  if (node.type === 'component' && node.data?.component_type) {
    const schema = componentSchemasCache.get(node.data.component_type);
    if (schema) {
      const ioMetadata = getIOMetadata(schema.schema);
      if (ioMetadata?.inputs) {
        return ioMetadata.inputs.type;
      }
    }
  }

  return null;
}

// Helper to calculate edge routing - always use left/right handles for clarity
function calculateEdgeHandles(sourceNode: Node | undefined, targetNode: Node | undefined): {
  sourceHandle: string | undefined;
  targetHandle: string | undefined;
} {
  if (!sourceNode || !targetNode) {
    return { sourceHandle: undefined, targetHandle: undefined };
  }

  // Always use right handle for source and left handle for target
  // This maintains clear left-to-right data flow regardless of node positions
  return {
    sourceHandle: 'right',
    targetHandle: 'left'
  };
}

/** A line's own button asks the map to remove it. The detail is the line's id. */
const REMOVE_LINE = 'designer:remove-line';

interface GraphEditorProps {
  onNodeSelect: (nodeId: string | null) => void;
  onPrimitiveClick?: (category: 'job' | 'schedule' | 'sensor' | 'asset_check', name: string, assetKey?: string) => void;
  /** Callback fired when the user picks a data source from the "+ Add data"
   *  dialog after the CLI install completes. Wire the same way ComponentPalette
   *  passes the component_type up so App can open the config modal. */
  onAddDataSource?: (componentType: string, prefill?: IngestionPrefill) => void;
  /** The same with Dagster+ open, where it becomes a draft. */
  onAddCloudDataSource?: (payload: ConfigureAuthoringPayload) => void;
  /** Notifies parent when the user toggles between graph / catalog view.
   *  App uses this to hide the Project Components sidebar when the
   *  catalog is showing (no per-asset editing surface for a table). */
  viewMode: 'graph' | 'catalog';
  onViewModeChange: (mode: 'graph' | 'catalog') => void;
  /** Open the full-screen AssetDetailPage for the given node id. Called
   *  from catalog rows and (indirectly) from PropertyPanel. */
  onOpenAssetDetail?: (nodeId: string, tab?: 'partitions') => void;
  /** Optional DOM node to portal the ribbon into. When supplied, the
   *  ribbon renders full-width above the sidebar / graph / property
   *  panel instead of only above the graph pane. That keeps the ribbon
   *  layout stable when the property panel opens on the right. */
  ribbonHost?: HTMLElement | null;
  /** A palette entry was dropped on the canvas: open its setup, same as clicking it in the palette. */
  onDropComponent?: (componentType: string) => void;
  /** Open the settings of something a step uses, or of the step. */
  onEditComponent?: (component: ComponentInstance) => void;
}

// O(1) node lookup for edge routing. A WeakMap keyed by the node array builds the index once per array;
// `flowNodes.find(...)` per edge was O(nodes x edges) -- seconds of frozen UI at 30k assets.
const _nodeIndexCache = new WeakMap<object, Map<string, any>>();
function nodeById<T extends { id: string }>(nodes: T[], id: string): T | undefined {
  let idx = _nodeIndexCache.get(nodes);
  if (!idx) {
    idx = new Map(nodes.map((n) => [n.id, n]));
    _nodeIndexCache.set(nodes, idx);
  }
  return idx.get(id);
}

interface PartRun { tags?: Record<string, string>; openResult?: boolean; before?: 'all' | 'missing' }

function GraphEditorInner({ onNodeSelect, onPrimitiveClick, onAddDataSource, onAddCloudDataSource, viewMode, onViewModeChange, onOpenAssetDetail, onDropComponent, onEditComponent, ribbonHost }: GraphEditorProps) {
  const { advanced: advancedView } = useSimpleMode();
  const [addDataOpen, setAddDataOpen] = useState(false);
  const [addDataQuery, setAddDataQuery] = useState<string | undefined>(undefined);
  const [addDataPick, setAddDataPick] = useState<string | undefined>(undefined);
  // The welcome screen asks for Add data right after it creates a project; this canvas may mount after that request.
  useEffect(() => {
    const take = () => {
      const asked = takePendingAddData();
      if (asked === null) return;
      setAddDataQuery(asked.query);
      setAddDataPick(asked.pick);
      setAddDataOpen(true);
    };
    take();
    window.addEventListener('designer:open-add-data', take);
    return () => window.removeEventListener('designer:open-add-data', take);
  }, []);
  // Group-collapse toggle -- folds assets by group_name into one node
  // per group, edges aggregated. Auto-on for large cloud graphs
  // (>60 assets) so users see manageable structure by default.
  const [collapseToGroups, setCollapseToGroups] = useState(false);
  // Very large project: the server sent a group summary and only the groups opened so far are loaded (see
  // services/graph_index.py). The graph then works at group level; assets arrive when a group is expanded.
  const lazyRef = useRef<LazyGraphInfo | null>(null);
  // Lineage filters — apply to both graph + catalog views. Kept
  // client-side so filtering is instant on large clouds without
  // roundtripping the whole graph. Declared up here (rather than down
  // with the rest of the filter UI state) so the fitView-follows-filters
  // effect just below can depend on them without a temporal-dead-zone
  // error referencing a const before its later declaration.
  const [assetSearch, setAssetSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [kindFilter, setKindFilter] = useState<string>('all');
  // Lens feature -- threaded into each node's `data.lens` by the cheap
  // perAssetDisplay memo below (not the heavy graph-load effect that
  // builds the initial React Flow node list from scratch).
  const [assetLens, setAssetLens] = useState<AssetLens>('last_run');
  // Same "filter by one of Dagster's own facets" idea Dagster+ applies
  // pervasively across its own UI -- code location, tags, owner. The
  // data was already on every node (used in free-text search and the
  // catalog table's columns); these just add dedicated dropdowns for it,
  // same pattern as group/kind above.
  const [codeLocationFilter, setCodeLocationFilter] = useState<string>('all');
  const [groupByLocationPref, setGroupByLocationPref] = useGroupByCodeLocation();
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [ownerFilter, setOwnerFilter] = useState<string>('all');
  const [catalogSortColumn, setCatalogSortColumn] = useState<CatalogSortColumn | null>(null);
  // The catalog is a plain <table>; at 30k assets rendering every row froze the page for ~55s
  // (630k DOM nodes). Render the first CATALOG_PAGE rows and let the user reveal more.
  const CATALOG_PAGE = 200;
  const [catalogLimit, setCatalogLimit] = useState(CATALOG_PAGE);
  const [catalogSortDirection, setCatalogSortDirection] = useState<'asc' | 'desc'>('asc');
  const toggleCatalogSort = (col: CatalogSortColumn) => {
    const next = nextSortState(catalogSortColumn, catalogSortDirection, col);
    setCatalogSortColumn(next.column);
    setCatalogSortDirection(next.direction);
  };
  const { getNodes, setViewport, screenToFlowPosition } = useReactFlow();
  const mapPane = useRef<HTMLDivElement>(null);
  /** Fit the boxes in what can be seen of the map: the buttons, the legend and the bar at the bottom cover a part, and a group's outline goes around its boxes. */
  const fitView = useCallback(({ nodes: some, padding, duration, maxZoom }: { nodes?: Node[]; padding: number; duration: number; maxZoom: number }) => {
    // Boxes out of sight aren't drawn, so they have no measured size yet. Without them the map would fit only a part.
    const shown = (some ?? getNodes()).filter((n) => !n.hidden).map((n) => ({ ...n, width: n.width || DEFAULT_NODE_W, height: n.height || DEFAULT_NODE_H }));
    const pane = mapPane.current?.getBoundingClientRect();
    if (!shown.length || !pane?.width) return;
    const bar = document.querySelector('[data-ask-bar]')?.getBoundingClientRect();
    const covered = bar?.height && bar.top < pane.bottom && bar.top > pane.top + pane.height / 2 ? pane.bottom - bar.top : 0;
    const legend = mapPane.current?.querySelector('[data-map-legend]')?.getBoundingClientRect();
    const top = legend?.height ? legend.bottom - pane.top : 0;
    const left = mapPane.current?.querySelector('.react-flow__controls')?.getBoundingClientRect().right ?? pane.left;
    const beside = Math.max(0, left - pane.left);
    const at = getNodesBounds(shown);
    const view = getViewportForBounds({ x: at.x - PAD_X, y: at.y - PAD_TOP, width: at.width + PAD_X * 2, height: at.height + PAD_TOP + PAD_BOTTOM }, pane.width - beside, pane.height - covered - top, 0.05, maxZoom, Math.min(padding, 0.05));
    setViewport({ ...view, x: view.x + beside, y: view.y + top }, { duration });
  }, [getNodes, setViewport]);
  // Prod / preview toggle for cloud projects. When true, drafts render
  // as "would-be-promoted" instead of "pending" — so leadership can
  // see the graph state that a PR merge would produce, without any
  // fake runtime data. Real preview execution (sandboxed subprocess
  // against the customer's repo) lands in M3 proper once git is wired.
  const [previewMode, setPreviewMode] = useState(false);
  // Per-group opt-out from collapse. When collapseToGroups=true,
  // groups in this Set render their individual assets in place while
  // the rest remain aggregated. Cleared whenever the global collapse
  // toggle flips so users don't get stuck with a mixed view they
  // didn't expect.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());

  // Node ids the user has explicitly dragged while inside an expanded
  // group -- groupedView's tiling computation (below) always recomputes
  // fresh positions for everything else, every render, so a drag needs
  // an explicit opt-out or it would snap right back the next time
  // anything else in the graph changes.
  //
  // This used to be handled the other way around: once a group's assets
  // all reported a real measured height (ReactFlow measures asynchronously
  // after mount), that group "locked" and permanently stopped recomputing
  // ANY of its members' positions, trusting raw node state from then on.
  // That's broken by construction for this layout: the inter-group tiling
  // in groupedView is a HOLISTIC computation where every group's origin
  // depends on every OTHER group's current block size, so freezing one
  // group's positions from an earlier render while its neighbors keep
  // recomputing as THEIR heights settle (very much still happening
  // mid-flight when many groups expand at once) leaves that frozen group
  // sitting wherever it happened to be at lock time -- no longer
  // consistent with where the CURRENT tiling computation places everyone
  // else around it. Confirmed live: "Expand all" on a real ~20-group
  // Dagster+ org produced visibly overlapping group boxes, not just a
  // messy-but-non-overlapping layout -- exactly this race, one group
  // locking before its neighbors' heights (and therefore its own correct
  // origin) had stabilized.
  const manuallyPositionedRef = useRef<Set<string>>(new Set());
  const movedRef = useRef<Set<string>>(new Set());
  // Follow the camera whenever a change reshapes what's visible: group
  // expand/collapse (groupedView recomputes the WHOLE visible node set via
  // a fresh topological layout on every toggle, not just the group that
  // changed, so newly-revealed assets -- and often other still-collapsed
  // group cards -- can land anywhere, frequently outside the current
  // viewport), the global collapse-to-groups toggle, and any of the
  // dropdown filters (group/kind/code-location/tag/owner) -- confirmed
  // live: filtering down to one code location left the camera at
  // whatever pan/zoom it had for the FULL graph, so the much smaller
  // filtered result just sat there looking zoomed-out-and-empty in one
  // corner of the viewport. Without this, a click/selection that DID
  // work correctly looks like it did nothing, because the result is
  // simply off-screen or tiny. Skip the very first run (initial mount)
  // since <ReactFlow fitView> already handles that.
  //
  // Deliberately does NOT include assetSearch (the free-text box) --
  // re-animating the camera on every keystroke while typing would be
  // its own kind of jarring; that one's left to whatever the user was
  // already looking at.
  const isFirstExpandEffect = useRef(true);
  useEffect(() => {
    if (isFirstExpandEffect.current) {
      isFirstExpandEffect.current = false;
      dbg('[GraphEditor] fitView-on-change effect: skipping initial mount');
      return;
    }
    // TEMPORARY diagnostic -- confirms whether this effect is firing at
    // all when a filter/expand/collapse change happens, and how many
    // nodes it's about to fit around. Remove once the "zoom doesn't
    // change" report is confirmed fixed.
    dbg('[GraphEditor] fitView-on-change effect firing:', {
      expandedGroupsSize: expandedGroups.size,
      collapseToGroups,
      groupFilter,
      kindFilter,
      codeLocationFilter,
      tagFilter,
      ownerFilter,
      nodeCountNow: getNodes().length,
    });
    // A single requestAnimationFrame wasn't enough for a filter change
    // specifically: filtering can both remove nodes AND, when combined
    // with collapse-to-groups, swap individually-measured asset cards for
    // brand-new group-card nodes that haven't been measured by ReactFlow's
    // ResizeObserver yet. fitView() reads each node's CURRENT width/height
    // off ReactFlow's internal store to compute bounds -- called before
    // that measurement round lands, it fits around stale/zero-size
    // dimensions for the new nodes, producing a fit that looks like nothing
    // happened. Two rAFs (one for React's own commit + ReactFlow processing
    // the new node list, one more for the resulting measurement pass) is
    // the same wait-for-layout-to-settle pattern used elsewhere in this
    // file for exactly this kind of race. Also passes nodes explicitly
    // (getNodes(), ReactFlow's own always-current accessor -- see
    // arrangeGroups above for the same reasoning) rather than relying on
    // fitView's own default target, so this fits exactly what's on screen
    // right now regardless of any other timing assumption.
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const targetNodes = getNodes();
        dbg('[GraphEditor] calling fitView with', targetNodes.length, 'nodes, sample dims:',
          targetNodes.slice(0, 3).map((n) => ({ id: n.id, width: n.width, height: n.height, position: n.position })));
        fitView({ padding: 0.08, duration: 300, maxZoom: 1, nodes: targetNodes });
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
    // fitView/getNodes are deliberately NOT dependencies here. They're
    // supposed to be stable function references from useReactFlow()
    // (memoized on [d3Zoom, d3Selection] internally) -- but including them
    // meant that if either's reference ever changed for ANY reason, this
    // effect would refire and kick off another animated fitView() call,
    // which was contributing to the render-loop/flashing bug fixed
    // elsewhere in this file. We only actually want this effect to run
    // when one of the listed dependencies changes, never merely because
    // one of those identities did.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedGroups, collapseToGroups, groupFilter, kindFilter, codeLocationFilter, tagFilter, ownerFilter]);
  // What is searched for has to be seen: once typing stops, open the folded groups it is in and go there. Clearing the box folds them again.
  const openedBySearch = useRef<string[]>([]);
  const lastSearch = useRef('');
  const matchesRef = useRef<(node: Node) => boolean>(() => true);
  const allNodesRef = useRef<Node[]>([]);
  useEffect(() => {
    const words = assetSearch.trim();
    if (viewMode !== 'graph' || words === lastSearch.current) return;
    const t = setTimeout(() => {
      lastSearch.current = words;
      const found = words ? allNodesRef.current.filter((n) => n.data?.node_kind === 'asset' && matchesRef.current(n)) : [];
      const open = collapseToGroups && !lazyRef.current && found.length > 0 && found.length <= 40 ? [...new Set(found.map((n) => (mapGroup(n) as string) || 'ungrouped'))] : [];
      const before = openedBySearch.current;
      setExpandedGroups((prev) => {
        const kept = [...prev].filter((g) => !before.includes(g));
        openedBySearch.current = open.filter((g) => !kept.includes(g));
        const next = new Set([...kept, ...open]);
        return next.size === prev.size && [...next].every((g) => prev.has(g)) ? prev : next;
      });
      requestAnimationFrame(() => requestAnimationFrame(() => fitView({ padding: 0.08, duration: 300, maxZoom: 1 })));
    }, 500);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each time typing stops
  }, [assetSearch, viewMode]);
  // Stable callbacks so memoized GroupNode / AssetNode instances aren't
  // forced to re-render each time `groupedView` recomputes (the memo
  // creates fresh closures otherwise, defeating React.memo).
  const handleExpandGroup = useCallback(async (g: string) => {
    if (lazyRef.current) {
      // Large project: this group's assets aren't loaded yet -- fetch them before showing the group open.
      try {
        await useProjectStore.getState().loadLazyGroup(g);
      } catch (e: any) {
        notify.problem(e, { title: `Couldn't load the assets in "${g}"` });
        return;
      }
    }
    // Everything moves to make room for it. A box left where it was dragged would end up under another group.
    manuallyPositionedRef.current.clear();
    setExpandedGroups(prev => {
      if (prev.has(g)) return prev;
      const next = new Set(prev);
      next.add(g);
      return next;
    });
  }, []);
  const handleCollapseGroup = useCallback((g: string) => {
    if (lazyRef.current) useProjectStore.getState().unloadLazyGroup(g); // free the group's assets again
    setExpandedGroups(prev => {
      if (!prev.has(g)) return prev;
      const next = new Set(prev);
      next.delete(g);
      return next;
    });
  }, []);
  // View toggle — the Assets tab flips between the graph editor and
  // a searchable / filterable table (catalog). Catalog is a huge win
  // for wide cloud orgs where the graph is hard to scan.
  // Auto Coverage modal state -- opened from the per-row lightning
  // bolt in the catalog. Same modal component the detail page uses.
  const [autoCoverageAssetKey, setAutoCoverageAssetKey] = useState<string | null>(null);
  // The guided tour flips between the graph and the catalog (see lib/tour.ts).
  useEffect(() => {
    const onView = (e: Event) => onViewModeChange((e as CustomEvent).detail === 'catalog' ? 'catalog' : 'graph');
    window.addEventListener('designer:tour-view', onView);
    return () => window.removeEventListener('designer:tour-view', onView);
  }, [onViewModeChange]);
  // Lineage graph hides "external leaves" by default -- any is_external
  // node with no downstream edge inside this project. That covers both
  // warehouse-connection scrapes (Databricks/BigQuery info_schema) AND
  // orphaned external Dagster refs that nothing here consumes. Content-
  // agnostic rule (no tag/path guessing). Users can flip this off to
  // see everything. The catalog view ignores this -- it shows all
  // assets with connections grouped into their own sections.
  const [showAllInGraph, setShowAllInGraph] = useState(false);
  const { currentProject, updateGraph, setCurrentProject, isLoading, loadProject } = useProjectStore();
  const lazyInfo = currentProject?.graph?.lazy ?? null;
  lazyRef.current = lazyInfo;
  useEffect(() => {
    if (lazyInfo && !collapseToGroups) setCollapseToGroups(true);
  }, [lazyInfo, collapseToGroups]);
  // Read-only whenever the project is a Dagster+ connection.
  const readOnlyMode = !!(currentProject as any)?.is_dagster_plus;
  const [nodes, setNodes, onNodesChangeRaw] = useNodesState([]);
  // Collapsed-group placeholder nodes (id `__group__::<name>`) are
  // synthetic -- built fresh by the groupedView memo below, never part
  // of this raw `nodes` array. But ReactFlow still measures them (like
  // any node) and reports the result through this same onNodesChange
  // callback. Applying a `dimensions`/`position` change whose id isn't
  // in `nodes` is a no-op AS FAR AS CONTENT GOES, but applyNodeChanges
  // still returns a new array reference regardless -- so every one of
  // these spurious changes was still causing a raw state update, which
  // recomputed the (correctly memoized) perAssetDisplay/groupedView
  // chain because `nodes` itself had "changed" by reference, which
  // rebuilds the group placeholders as brand-new objects with no
  // cached width/height, which ReactFlow re-measures, which reports
  // another change here -- a self-sustaining loop with nothing left to
  // break it once started. Filtering these out before they ever reach
  // the raw state setter is what actually stops it, independent of
  // (and in addition to) every render/memoization fix elsewhere in
  // this file.
  const [showConnections, setShowConnections] = useState(() => localStorage.getItem('designer:map-connections') === '1');
  const showConnectionsRef = useRef(showConnections);
  showConnectionsRef.current = showConnections;
  // Tags, group cards and drafts aren't in `nodes`, so their measured sizes are kept here: without one, a box stays hidden.
  const [drawnSizes, setDrawnSizes] = useState<Record<string, { width: number; height: number }>>({});
  const onNodesChange = useCallback((changes: any[]) => {
    const measured = changes.filter((c) => c.type === 'dimensions' && c.dimensions && typeof c.id === 'string' && /^(uses:|__group__::|draft:)/.test(c.id));
    if (measured.length) setDrawnSizes((sizes) => ({ ...sizes, ...Object.fromEntries(measured.map((c) => [c.id, c.dimensions])) }));
    const real = changes.filter((c) => !(typeof c.id === 'string' && c.id.startsWith('__group__::')));
    // A `type: 'position'` change with `dragging: false` is ReactFlow's own
    // signal that a user drag gesture just ended on this node (position
    // changes we apply ourselves, via groupedView's computed layout, are
    // prop-driven and never flow through this change-event path at all --
    // only real pointer interaction does). Record it so groupedView keeps
    // trusting this node's own position instead of recomputing it fresh
    // next render, without needing to gate that on anything else.
    // It says so after a plain click too, where nothing moved: only what moved first counts.
    for (const c of real) {
      if (c.type !== 'position' || typeof c.id !== 'string') continue;
      if (c.dragging && c.position) movedRef.current.add(c.id);
      else if (c.dragging === false && movedRef.current.delete(c.id)) manuallyPositionedRef.current.add(c.id);
    }
    if (real.length > 0) {
      onNodesChangeRaw(real);
    }
  }, [onNodesChangeRaw]);
  const [edges, setEdges, onEdgesChangeRaw] = useEdgesState([]);
  // ReactFlow's `fitView` prop only fits once, when the canvas mounts. A new project (a starter) mounts empty and its
  // boxes arrive minutes later, after setup -- they landed half off screen. Fit again whenever the canvas goes from
  // empty to having boxes.
  const hasNodes = nodes.length > 0;
  useEffect(() => {
    if (!hasNodes) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => fitView({ padding: 0.08, duration: 300, maxZoom: 1 }));
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fitView is stable; see the fit-on-filter effect above
  }, [hasNodes]);
  // Always-current mirror of `edges`, read by arrangeGroups instead of the
  // `edges` closure variable directly. The auto-arrange-on-load effect below
  // calls arrangeGroups from inside a setTimeout captured at effect-run
  // time -- that's the SAME render where setEdges(flowEdges) was just
  // called, so the closure still holds the PREVIOUS edges (often [], from
  // before this project's data loaded), not the ones just set. That raced
  // every group/asset down to "no edges found," which degrades the group
  // layout to one single column stacked alphabetically -- confirmed live,
  // exactly the "everything reads top-to-bottom instead of left-to-right"
  // symptom the user hit on a real imported project. Reading through a ref
  // instead means arrangeGroups always sees the latest edges regardless of
  // which render's closure actually invoked it.
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const [selectedAssets, setSelectedAssets] = useState<string[]>([]);
  const [, setSchemasLoaded] = useState(false);
  const isInitialLoad = useRef(true);
  const hasTriggeredRegeneration = useRef(false);
  const lastSavedNodesHash = useRef<string>('');

  // Launchpad state
  const [showLaunchpad, setShowLaunchpad] = useState(false);
  // What the run was asked for, kept while they pick the day: what goes into it, whether to open what it made,
  // and whether to run every step before it or only those with nothing to read yet.
  const partRunRef = useRef<PartRun>({});
  const [launchpadAssetKey, setLaunchpadAssetKey] = useState<string>('');
  // Stable array reference for Launchpad's assetKeys prop -- passing a
  // fresh `[launchpadAssetKey]` literal inline recreates the array on
  // every render of this component, and Launchpad's own partition-info
  // fetch effect depends on that array by reference. Every re-render
  // (this component has several unrelated reasons to re-render while the
  // dialog is open) would restart that fetch from scratch -- resetting
  // partitionDef to null each time -- so it could lose the race against
  // its own next restart and never actually finish long enough to render
  // the picker. Reproduced as "Launchpad opens but no partition picker"
  // even once the fetch itself was confirmed to return correct data.
  const launchpadAssetKeys = React.useMemo(() => [launchpadAssetKey], [launchpadAssetKey]);

  /** A step that is made one day (or week, region, ...) at a time: ask which one, then run that. */
  const askWhichPart = useCallback((assetKey: string, run: PartRun = {}) => {
    partRunRef.current = run;
    setLaunchpadAssetKey(assetKey);
    setShowLaunchpad(true);
  }, []);

  // "Run to here" — materializes an asset + all upstream (via `+asset` selection)
  // and then auto-opens the DataPreviewModal on that asset. Simple Alteryx/Lakeflow
  // style ergonomic loop.
  const [previewAssetKey, setPreviewAssetKey] = useState<string | null>(null);
  const [previewInitialMode, setPreviewInitialMode] = useState<'view' | 'transform' | 'profile'>('view');

  // AssetIOPanel — Lakeflow-style docked bottom pane showing input/output
  // previews for the currently-selected asset. Tracks the asset key
  // independently of the react-flow selection state so we can keep the panel
  // open across non-asset clicks (rubber-band selections, etc.).
  const [ioPanelAssetKey, setIoPanelAssetKey] = useState<string | null>(null);

  // Clear the docked panel if its selected asset vanishes from the graph
  // (typically because the user deleted the component).
  useEffect(() => {
    if (!ioPanelAssetKey || !currentProject) return;
    const stillExists = currentProject.graph.nodes.some(
      (n) => n.id === ioPanelAssetKey || (n.data as any)?.asset_key === ioPanelAssetKey,
    );
    if (!stillExists) setIoPanelAssetKey(null);
  }, [currentProject, ioPanelAssetKey]);

  /** Claim the asset for a run at the click, so its box says so at once and a second click does nothing. */
  const beginRun = useCallback((assetKey: string) => {
    if (!currentProject) return null;
    const { dependencyInstallStatus, assetGenerationStatus } = useProjectStore.getState();
    if (dependencyInstallStatus === 'installing' || assetGenerationStatus === 'generating') {
      notify.info('Your project is still being set up. You can run it as soon as that finishes.');
      return null;
    }
    return startRun(currentProject.id, assetKey);
  }, [currentProject]);

  const handleRunToHere = useCallback(
    async (assetKey: string) => {
      if (!currentProject) return;
      if ((currentProject as any).is_dagster_plus) {
        const step = currentProject.graph.nodes.find((n) => ((n.data as any).asset_key || n.id) === assetKey);
        await runLive(currentProject, { ...step?.data, asset_key: assetKey }, { pickPart: () => step && onOpenAssetDetail?.(step.id, 'partitions'), done: () => void loadProject(currentProject.id) });
        return;
      }
      // An agent that waits for something is asked for it, also when it is somewhere before this one.
      const before = new Set([assetKey]);
      for (const k of before) edges.forEach((e) => { if (e.target === k) before.add(e.source); });
      const tags = await askWhatGoesIn(currentProject.components, [...before]);
      if (tags === null) return;
      const finished = beginRun(assetKey);
      if (!finished) return;

      // A partitioned asset can't be materialized without picking a
      // partition -- `dg launch` (what materialize ultimately shells out
      // to) rejects it outright: "Asset has partitions, but no
      // '--partition' option was provided". Run to here never had a way to
      // supply one (unlike the full Launchpad flow, which does), so it
      // failed for every partitioned asset with no clear signal why.
      // Reproduced live: an imported project where every dbt asset,
      // including a static seed, turned out to be partitioned. Checking
      // first and handing off to the Launchpad (already supports picking a
      // partition) beats materializing the wrong one silently or just
      // failing with an error easy to miss.
      try {
        const info = await partitionsApi.getPartitionInfo(currentProject.id, assetKey);
        if (info.is_partitioned) {
          finished();
          askWhichPart(assetKey, { tags, openResult: true, before: 'all' });
          return;
        }
      } catch {
        // Partition-info lookup failing shouldn't block a plain run --
        // fall through and let materialize itself surface any real error.
      }

      try {
        // `+asset_key` in dg's selection syntax = "this asset and everything upstream."
        const result = await projectsApi.materialize(currentProject.id, [`+${assetKey}`], undefined, tags);
        if (result.success) {
          tellWhatItMade(assetKey);
          await loadProject(currentProject.id);
        } else {
          const { excerpt, details } = materializeFailure(result);
          notify.problem(excerpt, { title: `${stepTitle(assetKey)} didn’t finish`, details });
        }
      } catch (e) {
        notify.problem(e, { title: `${stepTitle(assetKey)} didn’t finish` });
      } finally {
        finished();
      }
    },
    [currentProject, loadProject, beginRun, onOpenAssetDetail, askWhichPart],
  );

  // "See the result" (on a box, in a toast) shows here in the bottom panel, not in a pop-up over it.
  const canvasRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setResultViewer((assetKey) => {
      // Mounted but covered (another tab, the full asset page), or not the graph: leave it to the pop-up.
      if (viewMode !== 'graph' || !canvasRef.current?.offsetParent) return false;
      const node = getNodes().find((n) => n.id === assetKey || n.data?.asset_key === assetKey);
      if (!node || (currentProject as any)?.is_dagster_plus) return false;
      onNodeSelect(node.id);
      setSelectedAssets([node.id]);
      setNodes((nds) => nds.map((n) => ((n.selected ?? false) === (n.id === node.id) ? n : { ...n, selected: n.id === node.id })));
      setIoPanelAssetKey(assetKey);
      return true;
    });
    return () => setResultViewer(null);
  }, [viewMode, getNodes, setNodes, onNodeSelect, currentProject]);

  // "Show on the map", from another page: open the groups these are in and bring them into view.
  const [toShow, setToShow] = useState<string[] | null>(null);
  const { data: lastMade } = useQuery({
    queryKey: ['last-made', currentProject?.id], queryFn: () => projectsApi.lastMade(currentProject!.id), enabled: !!currentProject && !lazyInfo && (viewMode === 'catalog' || !(currentProject as any).is_dagster_plus), staleTime: 30_000,
    refetchInterval: (q) => (q.state.data?.ready === false ? 5_000 : false),
  });
  const showTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const take = () => { const keys = takeFocusOnMap(); if (keys) setToShow(keys); };
    take();
    return onFocusOnMap(take);
  }, []);
  useEffect(() => {
    if (!toShow || viewMode !== 'graph' || !nodes.length) return;
    const wanted = new Set(toShow);
    const found = nodes.filter((n) => wanted.has(String(n.data?.asset_key)));
    setToShow(null);
    if (!found.length) return;
    const ids = new Set(found.map((n) => n.id));
    if (collapseToGroups) for (const g of new Set(found.map((n) => mapGroup(n as any)).filter((x): x is string => !!x))) void handleExpandGroup(g);
    setNodes((nds) => nds.map((n) => ((n.selected ?? false) === ids.has(n.id) ? n : { ...n, selected: ids.has(n.id) })));
    // Opening a group moves everything, and the map then fits all of it. This comes after that.
    const t = setTimeout(() => {
      const there = getNodes().filter((n) => ids.has(n.id));
      setHoveredNodeId(null); // what was under the pointer has moved away from it
      if (there.length) fitView({ padding: 0.3, duration: 400, maxZoom: 1, nodes: there });
    }, 900);
    showTimer.current = t;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each time it is asked
  }, [toShow, viewMode, nodes.length]);
  useEffect(() => () => clearTimeout(showTimer.current), []);

  // "Run to see the result" on an asset that hasn't run yet. Runs it plus only the upstream that has no result yet
  // (upstream that already ran is reused, not re-run), then opens what it made.
  const handleRunForResult = useCallback(
    async (assetKey: string) => {
      if (!currentProject) return;
      const all = getNodes().filter((n) => n.data?.node_kind === 'asset' && n.data?.is_executable !== false && !n.data?.is_external);
      const target = all.find((n) => n.id === assetKey || n.data?.asset_key === assetKey);
      if (!target) return;
      const keys = assetsToRunForResult(
        target.id,
        all.map((n) => ({ id: n.id, assetKey: n.data?.asset_key || n.id, succeeded: classifyStatus(n.data?.last_run_status) === 'success' })),
        edges.map((e) => ({ source: e.source, target: e.target })),
      );
      const tags = await askWhatGoesIn(currentProject.components, keys);
      if (tags === null) return;
      const finished = beginRun(assetKey);
      if (!finished) return;
      try {
        const info = await partitionsApi.getPartitionInfo(currentProject.id, assetKey);
        if (info.is_partitioned) {
          finished();
          askWhichPart(assetKey, { tags, openResult: true });
          return;
        }
      } catch {
        // fall through; materialize reports any real problem
      }
      if (keys.length > 1) notify.info(`Running ${keys.length - 1} step${keys.length > 2 ? 's' : ''} before ${stepTitle(assetKey)} first, since ${keys.length > 2 ? "they haven't" : "it hasn't"} run yet.`);
      try {
        const result = await projectsApi.materialize(currentProject.id, keys, undefined, tags);
        if (result.success) {
          await loadProject(currentProject.id);
          tellWhatItMade(assetKey);
        } else {
          const { excerpt, details } = materializeFailure(result);
          notify.problem(excerpt, { title: `${stepTitle(assetKey)} didn’t finish`, details });
        }
      } catch (e) {
        notify.problem(e, { title: `${stepTitle(assetKey)} didn’t finish` });
      } finally {
        finished();
      }
    },
    [currentProject, getNodes, edges, loadProject, beginRun, askWhichPart],
  );

  // Handlers for asset context menu
  const handleMaterializeAsset = useCallback(async (assetKey: string) => {
    if (!currentProject) return;
    const tags = await askWhatGoesIn(currentProject.components, [assetKey]);
    if (tags === null) return;
    const finished = beginRun(assetKey);
    if (!finished) return;
    // Same partition check as handleRunToHere just above -- this is a
    // separate quick-materialize entry point (the node's own context menu),
    // not routed through it, so it had the identical gap: no way to supply
    // a partition, so it failed outright on any partitioned asset.
    try {
      const info = await partitionsApi.getPartitionInfo(currentProject.id, assetKey);
      if (info.is_partitioned) {
        finished();
        askWhichPart(assetKey, { tags });
        return;
      }
    } catch {
      // Partition-info lookup failing shouldn't block a plain run.
    }
    try {
      const result = await projectsApi.materialize(currentProject.id, [assetKey], undefined, tags);
      if (result.success) {
        notify.success(`Done: ${stepTitle(assetKey)} ran.`, { action: seeResultAction([assetKey]), durationMs: 10000 });
      } else {
        const { excerpt, details } = materializeFailure(result);
        notify.problem(excerpt, { title: `${stepTitle(assetKey)} didn’t finish`, details });
      }
      // materialize() blocks until the run actually finishes, so the
      // backend's status fields (last_run_status/stale_status/...) are
      // already fresh -- just nobody told the frontend to re-read them.
      // Without this, the node's color never changed until some UNRELATED
      // action happened to call loadProject() first (confirmed live: this
      // was the only materialize path in the whole app that never refreshed).
      await loadProject(currentProject.id);
    } catch (error) {
      console.error('Materialize failed:', error);
      notify.problem(error, { title: `${stepTitle(assetKey)} didn’t finish` });
    } finally {
      finished();
    }
  }, [currentProject, loadProject, beginRun, askWhichPart]);

  // The preview panels open this from "Run to see the result", which runs every step before it too.
  const handleOpenLaunchpad = useCallback((assetKey: string) => askWhichPart(assetKey, { openResult: true, before: 'all' }), [askWhichPart]);

  const handleLaunchpadSubmit = useCallback(async (config?: Record<string, any>, tags?: Record<string, string>, partition?: string) => {
    if (!currentProject || !launchpadAssetKey) return;
    const { tags: said, openResult, before = 'missing' } = partRunRef.current;
    const finished = beginRun(launchpadAssetKey);
    if (!finished) return;
    const name = partition ? `${launchpadAssetKey} (${partition})` : launchpadAssetKey;
    try {
      const { keys, leftOut } = partition ? await stepsForPart(currentProject.id, currentProject.graph, launchpadAssetKey, partition, before) : { keys: [launchpadAssetKey], leftOut: [] };
      if (leftOut.length) notify.info(leftOutNote(leftOut, launchpadAssetKey));
      const result = await projectsApi.materialize(currentProject.id, keys, config, { ...said, ...tags }, partition);
      if (result.success) {
        await loadProject(currentProject.id);
        if (openResult) {
          tellWhatItMade(launchpadAssetKey);
        } else {
          notify.success(`Done: ${stepTitle(name)} ran.`, { action: seeResultAction([launchpadAssetKey]), durationMs: 10000 });
        }
      } else {
        const { excerpt, details } = materializeFailure(result);
        notify.problem(excerpt, { title: `${name} didn't pass`, details });
      }
    } catch (error) {
      console.error('Materialize failed:', error);
      notify.problem(error, { title: `${name} didn't pass` });
      throw error;
    } finally {
      finished();
    }
  }, [currentProject, launchpadAssetKey, loadProject, beginRun]);

  // Load component schemas for IO validation
  useEffect(() => {
    if (!currentProject) return;

    // Get unique component types from nodes
    const componentTypes = new Set<string>();
    currentProject.graph.nodes.forEach((node: GraphNode) => {
      if (node.data.component_type) {
        componentTypes.add(node.data.component_type);
      }
      if (node.data.source_component) {
        componentTypes.add(node.data.source_component);
      }
    });

    dbg('[GraphEditor] Loading schemas for', componentTypes.size, 'component types');

    // Load schemas that aren't already cached
    const loadPromises: Promise<void>[] = [];
    componentTypes.forEach((componentType) => {
      if (!componentSchemasCache.has(componentType) && !componentType.startsWith('dagster_plus.')) {
        loadPromises.push(
          componentsApi
            .get(componentType, currentProject.id)
            .then((schema) => {
              componentSchemasCache.set(componentType, schema);
              dbg(
                '[GraphEditor] Loaded schema for',
                componentType,
                '- IO metadata:',
                getIOMetadata(schema.schema)
              );
            })
            .catch((error) => {
              console.warn(
                '[GraphEditor] Failed to load schema for',
                componentType,
                ':',
                error
              );
            })
        );
      }
    });

    if (loadPromises.length > 0) {
      Promise.all(loadPromises).then(() => {
        dbg('[GraphEditor] All schemas loaded');
        setSchemasLoaded(true);
      });
    } else {
      setSchemasLoaded(true);
    }
  }, [currentProject?.id]);

  // The DependencyGraphComponent holds ONLY the edges a user drew to a component node by hand. It used to be
  // re-synced from every edge on the canvas whenever the graph changed, so merely opening a project copied the
  // lineage Dagster itself reports into a new dep_graph_* component (and a root defs.yaml) nobody asked for. Now it
  // changes only when the user draws or deletes such an edge.
  const updateDependencyEdges = useCallback(async (
    add: { source: string; target: string }[],
    remove: { source: string; target: string }[],
  ) => {
    const proj = useProjectStore.getState().currentProject;
    if (!proj) return;
    const DG = 'dagster_component_templates.DependencyGraphComponent';
    const dg = proj.components.find((c) => c.component_type === DG);
    const key = (e: { source: string; target: string }) => `${e.source}->${e.target}`;
    const before: { source: string; target: string }[] = ((dg?.attributes?.edges as any[]) || []).filter(
      (e) => e && typeof e.source === 'string' && typeof e.target === 'string',
    );
    const dropped = new Set(remove.map(key));
    const next = before.filter((e) => !dropped.has(key(e)));
    for (const e of add) if (!next.some((n) => key(n) === key(e))) next.push({ source: e.source, target: e.target });
    if (next.length === before.length && next.every((e, i) => key(e) === key(before[i]))) return;
    let components;
    if (!dg) {
      components = [...proj.components, {
        id: `dep_graph_${Date.now()}`,
        component_type: DG,
        label: 'Dependency Graph',
        attributes: { edges: next },
        translation: null,
        post_processing: null,
        is_asset_factory: false,
      }];
    } else if (next.length === 0) {
      components = proj.components.filter((c) => c.id !== dg.id);
    } else {
      components = proj.components.map((c) => (c.id === dg.id ? { ...c, attributes: { ...c.attributes, edges: next } } : c));
    }
    try {
      const updated = await projectsApi.update(proj.id, { components } as any);
      if (updated && (updated as any).components) useProjectStore.setState({ currentProject: updated as any });
    } catch (error) {
      console.error('[GraphEditor] Failed to update the dependency edges:', error);
    }
  }, []);

  // Keyboard/selection deletes of a hand-drawn component edge must also leave the dependency component.
  // Stable, and a no-op when the selected assets are the same: React Flow calls this again whenever the handler's
  // identity changes, so an inline handler that always set a new array re-rendered the editor forever
  // ("Maximum update depth exceeded" the moment an asset was clicked).
  const onSelectionChange = useCallback(({ nodes: sel }: { nodes: Node[] }) => {
    const assetIds = sel.filter((n) => n.data?.node_kind === 'asset').map((n) => n.id);
    if (assetIds.length === 0) return;
    setSelectedAssets((prev) =>
      prev.length === assetIds.length && prev.every((id, i) => id === assetIds[i]) ? prev : assetIds,
    );
  }, []);

  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    const removedIds = new Set(changes.filter((c) => c.type === 'remove').map((c) => (c as { id: string }).id));
    if (removedIds.size) {
      const removed = edges
        .filter((e) => removedIds.has(e.id) && !e.data?.is_custom)
        .map((e) => ({ source: e.source, target: e.target }));
      if (removed.length) updateDependencyEdges([], removed);
    }
    onEdgesChangeRaw(changes);
  }, [edges, onEdgesChangeRaw, updateDependencyEdges]);

  // Handle node deletion (used for keyboard shortcuts)
  const handleDeleteNode = useCallback(async (nodeId: string) => {
    dbg('[GraphEditor] Deleting node:', nodeId);

    // Optimistic UI: remove locally so the pointer/keyboard delete
    // feels instant.
    setNodes((nds) => nds.filter((node) => node.id !== nodeId));
    const touching = edges
      .filter((e) => (e.source === nodeId || e.target === nodeId) && !e.data?.is_custom)
      .map((e) => ({ source: e.source, target: e.target }));
    if (touching.length) updateDependencyEdges([], touching);
    setEdges((eds) => eds.filter((edge) => edge.source !== nodeId && edge.target !== nodeId));
    onNodeSelect(null);

    // Persist to backend: (a) delete the on-disk `defs/<id>/defs.yaml`
    // so the file doesn't linger and collide with a future regenerate,
    // (b) update the project JSON so reload doesn't bring the node
    // back. Without both, keyboard-Delete looked like it worked but
    // left orphaned components on disk — same footgun as the button-
    // level delete.
    if (!currentProject) return;
    const nodeObj = nodes.find((n) => n.id === nodeId);
    const componentId = (nodeObj?.data as any)?.component_id || nodeId;
    try {
      await deleteStep(currentProject.id, componentId);
      return;
    } catch (e: any) {
      if (e?.response?.status !== 404) {
        console.error('[GraphEditor] deleting a step failed:', e);
      }
    }
    // Only on the map: nothing in the project makes it.
    try {
      // every node the component emitted, not just the selected one (see PropertyPanel's delete)
      const goneIds = new Set(
        currentProject.graph.nodes
          .filter((n) => n.id === nodeId || (n.data as any)?.component_id === componentId)
          .map((n) => n.id),
      );
      const updatedNodes = currentProject.graph.nodes.filter((n) => !goneIds.has(n.id));
      const updatedEdges = currentProject.graph.edges.filter(
        (e) => !goneIds.has(e.source) && !goneIds.has(e.target),
      );
      const updatedComponents = currentProject.components.filter((c) => c.id !== nodeId);
      await projectsApi.update(currentProject.id, {
        components: updatedComponents,
        graph: { nodes: updatedNodes, edges: updatedEdges },
      });
    } catch (e) {
      console.error('[GraphEditor] persist-after-delete failed:', e);
    }
  }, [setNodes, setEdges, onNodeSelect, currentProject, nodes, edges, updateDependencyEdges]);

  // Track if we should auto-arrange groups after load
  const shouldAutoArrange = useRef(false);
  const lastArrangeKey = useRef<string | null>(null);
  /** The project whose boxes are on screen, so a reload of the same project keeps their positions. */
  const lastLoadedProjectId = useRef<string | null>(null);
  const fitAfterLoad = useRef(false);
  // Set right before this component's own save effect calls updateGraph(),
  // and consumed here. Without this, ANY updateGraph() call -- even one
  // that only wrote freshly-measured node dimensions, not a real content
  // change -- gives currentProject.graph a new object reference, which
  // this effect's dependency array (intentionally, for picking up
  // externally-changed graphs) treats as "reload from scratch". A full
  // reload recreates every node as a brand-new object with no cached
  // width/height, so ReactFlow re-measures them, which re-fires
  // onNodesChange, which the save effect sees as a change worth writing,
  // which changes currentProject.graph's reference again -- an
  // infinite load<->save loop (visible as the graph "flashing" and a
  // rapidly climbing count of "Skipping graph save" log lines). This
  // flag lets the load effect recognize "I already have this data, I
  // just wrote it myself a moment ago" and skip the reload, while still
  // reloading for genuinely external graph changes (project switch,
  // another view mutating the graph, etc).
  const isSelfInflictedGraphUpdate = useRef(false);

  // Load project graph (when project ID changes OR graph data changes)
  useEffect(() => {
    if (isSelfInflictedGraphUpdate.current) {
      isSelfInflictedGraphUpdate.current = false;
      dbg('[GraphEditor] Skipping reload - graph change was our own save echoing back');
      return;
    }
    dbg('[GraphEditor] Loading graph for project:', currentProject?.id);
    isInitialLoad.current = true;

    if (currentProject?.graph) {
      dbg('[GraphEditor] Graph has', currentProject.graph.nodes.length, 'nodes');

      // Auto-arrange only when the incoming layout is actually broken —
      // i.e., group bounding boxes overlap. Users who've manually arranged
      // nodes keep their arrangement; users opening a fresh project with
      // the backend's naive layer-based layout get a clean layout.
      // NB: backend GraphNode carries `node_kind` at the top level (not
      // under `data`), unlike the React-Flow node shape used elsewhere in
      // this file. Filtering on `n.data.node_kind` here returned no assets
      // and the auto-arrange never fired.
      const assetNodes = currentProject.graph.nodes.filter((n: GraphNode) => n.node_kind === 'asset');
      // Both auto-arrange triggers below predate groupedView's own
      // per-group block layout (see the memo further down), which now lays
      // out collapsed AND expanded groups correctly and reactively on its
      // own -- height-aware, cycle-safe, never interleaving different
      // groups' members. arrangeGroups() itself was never updated to match
      // (still a flat NODE_H=100 guess) and, worse, operates on
      // `getNodes()` -- whatever's CURRENTLY rendered, which is the
      // collapsed group PLACEHOLDER cards once collapseToGroups is on, not
      // the real underlying assets. Running it then computes a layout for
      // the wrong node set and, in some cases, stomps positions groupedView
      // had already gotten right. Only worth running when the view will
      // actually stay in the flat (non-collapsed) mode groupedView doesn't
      // cover.
      const willBeGrouped = collapseToGroups || assetNodes.length > 60;
      const groupBoxes: Record<string, { minX: number; minY: number; maxX: number; maxY: number }> = {};
      const NODE_W = 220;
      const NODE_H = 100;
      for (const n of assetNodes) {
        const g = (mapGroup(n) as string) || '_ungrouped';
        const x = n.position?.x ?? 0;
        const y = n.position?.y ?? 0;
        const box = groupBoxes[g] ?? { minX: x, minY: y, maxX: x + NODE_W, maxY: y + NODE_H };
        box.minX = Math.min(box.minX, x);
        box.minY = Math.min(box.minY, y);
        box.maxX = Math.max(box.maxX, x + NODE_W);
        box.maxY = Math.max(box.maxY, y + NODE_H);
        groupBoxes[g] = box;
      }
      const names = Object.keys(groupBoxes);
      let hasOverlap = false;
      for (let i = 0; i < names.length && !hasOverlap; i++) {
        for (let j = i + 1; j < names.length && !hasOverlap; j++) {
          const a = groupBoxes[names[i]];
          const b = groupBoxes[names[j]];
          if (a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY) {
            hasOverlap = true;
          }
        }
      }
      // Boxes placed by hand stay, overlapping outlines and all.
      if (hasOverlap && names.length > 1 && !willBeGrouped && !isManualLayout(currentProject.id)) {
        dbg('[GraphEditor] Group boxes overlap — scheduling auto-arrange');
        shouldAutoArrange.current = true;
      }
      // Lay the canvas out left to right whenever a project opens or its set of assets changes, unless the user has
      // dragged boxes into place in it. Keyed on the asset ids so the auto-save round trip (which re-fires this
      // effect with the same assets) doesn't re-arrange again and again.
      // Lineage is part of the key: adding or removing a connection changes what belongs left of what.
      const edgeKey = (currentProject.graph.edges || []).map((e: GraphEdge) => `${e.source}>${e.target}`)
        .concat(((currentProject.custom_lineage || []) as { source: string; target: string }[]).map((cl) => `${cl.source.replace(/\//g, '_')}>${cl.target.replace(/\//g, '_')}`))
        .concat(usesForLayout(currentProject.components, assetNodes.map((n: GraphNode) => ({ id: n.id, assetKey: String(n.data?.asset_key || n.id) })), false).edges.map((e) => `${e.source}~${e.target}`))
        .sort().join(',');
      const arrangeKey = `${currentProject.id}|${assetNodes.map((n: GraphNode) => n.id).sort().join(',')}|${edgeKey}`;
      if (!willBeGrouped && assetNodes.length > 0 && !isManualLayout(currentProject.id) && lastArrangeKey.current !== arrangeKey) {
        lastArrangeKey.current = arrangeKey;
        shouldAutoArrange.current = true;
      }

      // Dagster+ (cloud) projects come in with a naive longest-path
      // layout on the backend; that stacks large layers vertically and
      // looks bad. Schedule an auto-arrange on first render so users
      // see a properly grouped graph without clicking Arrange manually.
      // Skipped when the view will be grouped -- groupedView already
      // produces a properly grouped layout on its own in that case.
      if ((currentProject as any).is_dagster_plus && !willBeGrouped) {
        shouldAutoArrange.current = true;
      }
      // Wide graphs (local OR cloud) default to collapsed-to-groups
      // so the first paint isn't a hundred-node wall. Users can hit
      // "Expand assets" in the ribbon to see individuals, or click a
      // single group card to expand just that one.
      const assetCount = currentProject.graph.nodes.filter((n: GraphNode) => n.node_kind === 'asset').length;
      if (assetCount > 60 && !collapseToGroups) {
        setCollapseToGroups(true);
      }

      const visibleGraphNodes = currentProject.graph.nodes;

      // Carry over live-status fields from whatever's already on screen
      // when the incoming data doesn't have them. These are re-derived
      // fresh only by a real GET /projects/{id} (_merge_local_asset_status
      // / _merge_local_last_run_status / _hydrate_cloud_graph in
      // projects.py); this effect also re-fires on the auto-save's
      // optimistic currentProject update (self-inflicted-update guard
      // above is meant to skip that, but confirmed live that the color
      // still goes stale moments after load regardless -- this makes the
      // rebuild itself non-destructive for these specific fields no
      // matter what triggers it, rather than depending on that guard
      // covering every path that can call setNodes from fresh graph data).
      const existingDataById = new Map(getNodes().map((n) => [n.id, n.data]));
      const LIVE_STATUS_FIELDS = ['last_run_status', 'stale_status', 'freshness_status'] as const;

      const flowNodes: Node[] = tellGroupsApart(visibleGraphNodes.map((node: GraphNode) => {
        // Use IO metadata from node.data if available (from backend), otherwise extract from schema cache
        const ioMetadata = (node.data.io_output_type || node.data.io_input_type)
          ? {
              io_output_type: node.data.io_output_type,
              io_input_type: node.data.io_input_type,
              io_input_required: node.data.io_input_required || false,
            }
          : (node.node_kind === 'asset'
              ? extractNodeIOMetadata(node.source_component)
              : { io_output_type: null, io_input_type: null, io_input_required: false });

        const existingData = existingDataById.get(node.id);
        const carriedLiveStatus: Record<string, unknown> = {};
        for (const f of LIVE_STATUS_FIELDS) {
          if ((node.data as any)[f] === undefined && existingData && (existingData as any)[f] !== undefined) {
            carriedLiveStatus[f] = (existingData as any)[f];
          }
        }

        return {
          id: node.id,
          type: node.node_kind === 'asset' ? 'asset' : 'component',
          position: node.position,
          data: {
            ...node.data,
            ...carriedLiveStatus,
            icon: getIconForCategory(node.data.component_type || ''),
            category: getCategoryFromType(node.data.component_type || ''),
            node_kind: node.node_kind,
            source_component: node.source_component,
            ...ioMetadata,
            // AssetNode shows an action only when it is given one. On Dagster+ a step can be run, but the rest needs the
            // project's own files on this computer.
            ...(node.node_kind === 'asset' && !(currentProject as any).is_dagster_plus ? {
              onMaterialize: handleMaterializeAsset,
              onOpenLaunchpad: handleOpenLaunchpad,
              onPrimitiveClick,
              onRunToHere: handleRunToHere,
              onRunForResult: handleRunForResult,
            } : {}),
            ...(node.node_kind === 'asset' && (currentProject as any).is_dagster_plus && (node.data as any).is_materializable !== false ? { onRunToHere: handleRunToHere } : {}),
            is_dagster_plus: (currentProject as any).is_dagster_plus,
          },
        };
      }));

      // Apply custom lineage to edges
      const customLineage = currentProject.custom_lineage || [];
      dbg('[GraphEditor] Loading edges, custom lineage entries:', customLineage.length);

      // Mark edges as custom if they exist in custom_lineage
      // IMPORTANT: Also normalize edge source/target to replace slashes with underscores
      // Set lookups, not .some() per edge: with 30k assets / 27k edges the nested scans froze the page for seconds.
      const customLineagePairs = new Set<string>(
        customLineage.map((cl: { source: string; target: string }) =>
          `${cl.source.replace(/\//g, '_')}\u0000${cl.target.replace(/\//g, '_')}`
        )
      );
      const edgesWithCustom = currentProject.graph.edges.map((edge: GraphEdge) => {
        // Normalize source and target (replace / with _)
        const normalizedSource = edge.source.replace(/\//g, '_');
        const normalizedTarget = edge.target.replace(/\//g, '_');

        const isCustomLineage = customLineagePairs.has(`${normalizedSource}\u0000${normalizedTarget}`);
        return {
          ...edge,
          source: normalizedSource,
          target: normalizedTarget,
          is_custom: isCustomLineage || edge.is_custom === true,
        };
      });

      // Add any custom lineage edges that don't exist yet
      const existingEdgePairs = new Set<string>(edgesWithCustom.map((e: GraphEdge) => `${e.source}\u0000${e.target}`));
      customLineage.forEach((cl: { source: string; target: string }) => {
        // Convert asset keys to node IDs (replace / with _)
        const sourceNodeId = cl.source.replace(/\//g, '_');
        const targetNodeId = cl.target.replace(/\//g, '_');

        const edgeExists = existingEdgePairs.has(`${sourceNodeId}\u0000${targetNodeId}`);
        if (!edgeExists) {
          existingEdgePairs.add(`${sourceNodeId}\u0000${targetNodeId}`);
          edgesWithCustom.push({
            id: `${sourceNodeId}_to_${targetNodeId}`,
            source: sourceNodeId,
            target: targetNodeId,
            sourceHandle: null,
            targetHandle: null,
            is_custom: true,
          });
        }
      });

      // Deduplicate edges by ID (in case saved graph has duplicates from previous bugs)
      const edgeMap = new Map<string, GraphEdge>();
      edgesWithCustom.forEach((edge: GraphEdge) => {
        if (!edgeMap.has(edge.id)) {
          edgeMap.set(edge.id, edge);
        } else {
          // (duplicate dropped silently -- logging each one is O(n) console spam at scale)
        }
      });
      const deduplicatedEdges = Array.from(edgeMap.values());

      dbg('[GraphEditor] Edges after deduplication:', deduplicatedEdges.length);
      dbg('[GraphEditor] Edges with custom lineage:', deduplicatedEdges.filter((e: GraphEdge) => e.is_custom).length);

      // Preserve selection state from current edges
      const currentSelectedEdgeIds = new Set(edges.filter(e => e.selected).map(e => e.id));

      const flowNodeById = new Map(flowNodes.map(n => [n.id, n] as const));
      const flowEdges: Edge[] = deduplicatedEdges.map((edge: GraphEdge) => {
        const isCustom = edge.is_custom === true;

        // Calculate smart edge routing based on node positions
        const sourceNode = flowNodeById.get(edge.source);
        const targetNode = flowNodeById.get(edge.target);
        const { sourceHandle, targetHandle } = calculateEdgeHandles(sourceNode, targetNode);

        return {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          sourceHandle: sourceHandle,
          targetHandle: targetHandle,
          data: { is_custom: isCustom, source_group: edge.source_group, target_group: edge.target_group },
          type: isCustom ? 'custom' : 'default',
          style: isCustom ? { strokeDasharray: '5,5', stroke: '#f59e0b', strokeWidth: 2 } : {},
          selected: currentSelectedEdgeIds.has(edge.id), // Preserve selection
        };
      });

      dbg('[GraphEditor] Total flow edges created:', flowEdges.length);
      dbg('[GraphEditor] Custom edges (type=custom):', flowEdges.filter(e => e.type === 'custom').length);
      dbg('[GraphEditor] Custom edge IDs:', flowEdges.filter(e => e.type === 'custom').map(e => e.id));

      // Check if all edges have valid source/target nodes
      const nodeIds = new Set(flowNodes.map(n => n.id));
      const invalidEdges = flowEdges.filter(e => !nodeIds.has(e.source) || !nodeIds.has(e.target));
      if (invalidEdges.length > 0) {
        console.warn('[GraphEditor] Found edges with invalid source/target nodes:', invalidEdges.map(e => ({
          id: e.id,
          source: e.source,
          target: e.target,
          sourceExists: nodeIds.has(e.source),
          targetExists: nodeIds.has(e.target),
        })));
      }

      // Same project as on screen: boxes already there stay where they are. The server recomputes every position on
      // most refreshes (adding a connection, adding an asset), which made boxes jump and threw away a hand-made
      // arrangement. New boxes go next to their upstream instead of wherever the server's naive layers put them.
      // Automatic layout, when it is on and something structural changed, still re-arranges everything just after.
      if (lastLoadedProjectId.current === currentProject.id) {
        const onScreen = new Map(
          getNodes().filter((n) => !String(n.id).startsWith('__group__::')).map((n) => [n.id, n] as const),
        );
        if (onScreen.size > 0) {
          const fresh = flowNodes.filter((n) => !onScreen.has(n.id));
          for (const n of flowNodes) {
            const prev = onScreen.get(n.id);
            if (prev) n.position = prev.position;
          }
          if (fresh.length > 0) {
            const placed = placeNewBoxes(
              Array.from(onScreen.values())
                .filter((n) => flowNodeById.has(n.id))
                .map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, width: n.width ?? undefined, height: n.height ?? undefined, group: mapGroup(n) })),
              fresh.map((n) => ({ id: n.id, group: mapGroup(n) })),
              flowEdges.map((e) => ({ source: e.source, target: e.target })),
            );
            for (const n of fresh) {
              const p = placed.get(n.id);
              if (p) n.position = p;
            }
            // A new box can land outside the visible area; bring everything into view once it is drawn.
            fitAfterLoad.current = true;
          }
        }
      }
      lastLoadedProjectId.current = currentProject.id;

      // About to be arranged: draw them where they are going, not in a heap first. The real sizes settle it just after.
      if (shouldAutoArrange.current && !willBeGrouped) {
        const drawn = new Map(getNodes().map((n) => [n.id, n] as const));
        // Tables nothing reads aren't on the map unless asked for.
        const read = new Set(flowEdges.map((e) => e.source));
        const places = placesFor(flowNodes.filter((n) => n.data?.node_kind === 'asset' && (showAllInGraph || read.has(n.id) || !(n.data?.is_external || isWatchedTable(n.data)))).map((n) => ({ ...n, width: drawn.get(n.id)?.width, height: drawn.get(n.id)?.height })), flowEdges);
        for (const n of flowNodes) n.position = places.get(n.id) ?? n.position;
        fitAfterLoad.current = true;
      }

      setNodes(flowNodes);
      setEdges(flowEdges);
    }

    // Mark initial load as complete after rendering
    const timer = setTimeout(() => {
      dbg('[GraphEditor] Initial load complete');
      isInitialLoad.current = false;

      if (fitAfterLoad.current && !shouldAutoArrange.current) {
        fitAfterLoad.current = false;
        requestAnimationFrame(() => requestAnimationFrame(() => fitView({ padding: 0.08, duration: 300, maxZoom: 1 })));
      }

      const step = takeToShow();
      if (step) requestAnimationFrame(() => requestAnimationFrame(() => {
        const at = getNodes().find((n) => String(n.data?.asset_key || n.id) === step);
        const pane = mapPane.current?.getBoundingClientRect();
        if (!at || at.hidden || !pane?.width) return;
        const place = at.positionAbsolute ?? at.position;
        const from = screenToFlowPosition({ x: pane.left, y: pane.top });
        const to = screenToFlowPosition({ x: pane.right, y: pane.bottom });
        if (place.x < from.x || place.y < from.y || place.x + (at.width ?? 200) > to.x || place.y + (at.height ?? 80) > to.y) {
          fitView({ padding: 0.08, duration: 300, maxZoom: 1 });
        }
      }));

      // Auto-arrange groups if flag is set (e.g., after regeneration)
      if (shouldAutoArrange.current) {
        dbg('[GraphEditor] Auto-arranging groups after load');
        shouldAutoArrange.current = false;
        // As soon as the boxes have been measured, so new steps don't sit in a heap first. Boxes that still grow
        // after that (tags, badges) are laid out again by the overlap check below.
        const until = Date.now() + 800;
        const arrange = () => {
          const boxes = getNodes().filter((n) => n.data?.node_kind === 'asset' && !n.hidden);
          if (Date.now() < until && (!boxes.length || boxes.some((n) => !n.width || !n.height))) window.setTimeout(arrange, 40);
          else arrangeGroups();
        };
        arrange();
      }
    }, 100);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProject?.id, currentProject?.graph]); // Re-run when project ID or graph data changes


  // Left-to-right layout with each group kept together -- see lib/graphLayout.ts. Used by the Arrange button and,
  // on load, for any project whose boxes the user hasn't dragged into place themselves.
  // A box dropped on top of another slides to the nearest clear spot, so a drag can't leave boxes stacked unreadably.
  const [, historyChanged] = useState(0);
  const history = useRef(createHistory(() => historyChanged((n) => n + 1))).current;
  type Places = Record<string, { x: number; y: number }>;
  const placesNow = useCallback((): Places => Object.fromEntries(getNodes().filter((n) => !String(n.id).startsWith('__group__::')).map((n) => [n.id, { ...n.position }])), [getNodes]);
  const putBack = useCallback((places: Places, manual: boolean) => {
    markManualLayout(useProjectStore.getState().currentProject?.id, manual);
    setNodes((nds) => nds.map((n) => (places[n.id] ? { ...n, position: places[n.id] } : n)));
  }, [setNodes]);

  /** While a box is being dragged nothing is saved: comparing the whole map on every step of the mouse made big ones jerky. */
  const dragging = useRef(false);
  const dragStart = useRef<{ places: Places; manual: boolean } | null>(null);
  const onNodeDragStart = useCallback((_e: unknown, _node: Node, moving: Node[] = []) => {
    dragging.current = true;
    dragStart.current = { places: Object.fromEntries(moving.map((n) => [n.id, { ...n.position }])), manual: isManualLayout(currentProject?.id) };
  }, [currentProject?.id]);
  const onNodeDragStop = useCallback((_e: unknown, node: Node, moved: Node[] = []) => {
    dragging.current = false;
    const start = dragStart.current;
    dragStart.current = null;
    // Saving waited for the end of the drag, so it has to look again now.
    setNodes((nds) => [...nds]);
    // ReactFlow reports a plain click on a box as a drag that ended where it began. Only a real move means the user
    // is arranging boxes by hand (which turns automatic layout off for the project).
    const from = start?.places[node.id];
    if (!start || (from && Math.abs(from.x - node.position.x) < 2 && Math.abs(from.y - node.position.y) < 2)) return;
    markManualLayout(currentProject?.id, true);
    if (String(node.id).startsWith('__group__::')) return;
    const box = (n: Node) => ({ id: n.id, x: n.position.x, y: n.position.y, width: n.width ?? undefined, height: n.height ?? undefined });
    const others = getNodes().filter((n) => n.id !== node.id && !String(n.id).startsWith('__group__::') && !n.hidden);
    const spot = moved.length > 1 ? null : nearestClearSpot(box(node), others.map(box));
    if (spot) setNodes((nds) => nds.map((n) => (n.id === node.id ? { ...n, position: spot } : n)));
    const to: Places = Object.fromEntries(moved.map((n) => [n.id, { ...(spot && n.id === node.id ? spot : n.position) }]));
    history.push({ undo: () => putBack(start.places, start.manual), redo: () => putBack(to, true) });
  }, [currentProject?.id, getNodes, setNodes, history, putBack]);

  /** How wide the map is for its height, without what the bar at the bottom covers. Kept while a project is open, so opening a panel doesn't put its groups in other places. */
  const shapeOf = useRef<{ project?: string; shape: number } | null>(null);
  const paneShape = () => {
    const project = useProjectStore.getState().currentProject?.id;
    if (shapeOf.current?.project === project && shapeOf.current) return shapeOf.current.shape;
    const pane = mapPane.current?.getBoundingClientRect();
    if (!pane?.width || pane.height <= 200) return 1.5;
    const shape = pane.width / (pane.height - 130);
    shapeOf.current = { project, shape };
    return shape;
  };
  const placesFor = (currentNodes: Node[], edges: { source: string; target: string }[]) => {
    const { edges: canUse, room } = usesForLayout(
      useProjectStore.getState().currentProject?.components ?? [],
      currentNodes.map((n) => ({ id: n.id, assetKey: String(n.data?.asset_key || n.id), componentId: n.data?.component_id, resources: n.data?.resources, reaches: n.data?.resource_reaches, width: n.width ?? undefined })),
      showConnectionsRef.current,
    );
    return layoutLeftToRight(
      currentNodes.map((n) => ({
        id: n.id,
        width: typeof n.width === 'number' ? n.width : undefined,
        height: typeof n.height === 'number' ? n.height : undefined,
        group: (mapGroup(n) as string) || null,
      })),
      [...edges.map((e) => ({ source: e.source, target: e.target })), ...canUse],
      room,
      undefined,
      paneShape(),
    );
  };
  // On a big map the move takes longer than a frame or two to land, and fitting before that fits where the boxes were.
  const fitOnceMoved = useRef(false);
  useEffect(() => {
    if (!fitOnceMoved.current) return;
    fitOnceMoved.current = false;
    requestAnimationFrame(() => fitView({ padding: 0.08, duration: 300, maxZoom: 1 }));
  }, [nodes, fitView]);
  const arrangeGroups = useCallback(() => {
    const currentNodes = getNodes().filter((n) => n.data?.node_kind === 'asset');
    if (currentNodes.length === 0) return;
    const pos = placesFor(currentNodes, edgesRef.current);
    fitOnceMoved.current = true;
    setNodes((nds) => nds.map((n) => (pos.has(n.id) ? { ...n, position: pos.get(n.id)! } : n)));
    // No `edges` dependency on purpose -- reads edgesRef.current so it's never stale inside a setTimeout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setNodes, getNodes]);

  // Showing or hiding connections changes how much room steps need.
  const arrangedFor = useRef(showConnections);
  useEffect(() => {
    if (arrangedFor.current === showConnections) return;
    arrangedFor.current = showConnections;
    if (currentProject?.id && !isManualLayout(currentProject.id) && !collapseToGroups) arrangeGroups();
  }, [showConnections, currentProject?.id, collapseToGroups, arrangeGroups]);

  // In automatic layout, boxes must never overlap. The layout can run before boxes reach their final height (their
  // tags and badges arrive a moment later), which left a starter's boxes stacked half on top of each other. When that
  // happens after a resize, lay out again with the real sizes. Hand-arranged projects are left alone.
  useEffect(() => {
    if (!currentProject?.id || isManualLayout(currentProject.id) || collapseToGroups) return;
    const t = setTimeout(() => {
      const boxes = getNodes().filter((n) => n.data?.node_kind === 'asset' && !n.hidden && typeof n.width === 'number' && typeof n.height === 'number');
      if (blocksOverlap(boxes.map((n) => ({ id: n.id, ...n.position, width: n.width!, height: n.height!, group: mapGroup(n) })))) arrangeGroups();
    }, 600);
    return () => clearTimeout(t);
  }, [nodes, showAllInGraph, currentProject?.id, collapseToGroups, getNodes, arrangeGroups]);


  // Auto-regenerate assets if project has components but no assets
  // Only triggers if dependencies are installed to avoid premature regeneration
  useEffect(() => {
    if (!currentProject || hasTriggeredRegeneration.current) {
      return;
    }

    const hasAssetFactories = currentProject.components.some((c) => c.is_asset_factory);
    // Checks currentProject.graph (the source of truth, populated the
    // instant currentProject itself is set) rather than the React Flow
    // `nodes` state (populated by a SEPARATE effect, asynchronously).
    // Confirmed live as a real, significant bug: on first mount `nodes`
    // is still `[]` while this effect's OWN render already has a fully
    // correct `currentProject.graph` with 8 real assets -- checking
    // `nodes` here raced that and lost, wrongly concluding "no assets
    // yet" and firing an unconditional /regenerate-assets call. That
    // endpoint doesn't run the live-status merge GET /projects/{id}
    // does, so its response silently overwrote a perfectly correct,
    // freshly-merged graph with one lacking last_run_status/stale_status
    // /freshness_status moments after every single page load -- this is
    // what the lens color flakiness traced back to, not anything in the
    // save/load round-trip this session spent most of its time on.
    const hasAssets = currentProject.graph.nodes.some((n) => n.node_kind === 'asset');

    // Check dependency status from project store
    const { dependencyInstallStatus } = useProjectStore.getState();

    // Don't trigger regeneration if dependencies are still installing
    if (dependencyInstallStatus === 'installing') {
      dbg('[GraphEditor] Skipping auto-regeneration - dependencies are still installing');
      return;
    }

    if (hasAssetFactories && !hasAssets) {
      dbg('[GraphEditor] Project has components but no assets - triggering regeneration');
      hasTriggeredRegeneration.current = true;

      // Trigger asset regeneration
      fetch(`${API_BASE}/projects/${currentProject.id}/regenerate-assets`, {
        method: 'POST',
      })
        .then((response) => response.json())
        .then((updatedProject) => {
          dbg('[GraphEditor] Assets regenerated:', updatedProject.graph.nodes.length, 'nodes');

          // Update the graph with the regenerated assets
          const flowNodes: Node[] = updatedProject.graph.nodes.map((node: GraphNode) => {
            // Use IO metadata from node.data if available (from backend), otherwise extract from schema cache
            const ioMetadata = (node.data.io_output_type || node.data.io_input_type)
              ? {
                  io_output_type: node.data.io_output_type,
                  io_input_type: node.data.io_input_type,
                  io_input_required: node.data.io_input_required || false,
                }
              : (node.node_kind === 'asset'
                  ? extractNodeIOMetadata(node.source_component)
                  : { io_output_type: null, io_input_type: null, io_input_required: false });

            return {
              id: node.id,
              type: node.node_kind === 'asset' ? 'asset' : 'component',
              position: node.position,
              data: {
                ...node.data,
                icon: getIconForCategory(node.data.component_type || ''),
                category: getCategoryFromType(node.data.component_type || ''),
                node_kind: node.node_kind,
                source_component: node.source_component,
                ...ioMetadata,
                ...(node.node_kind === 'asset' ? { onPrimitiveClick, onRunToHere: handleRunToHere, onRunForResult: handleRunForResult } : {}),
              },
            };
          });

          const flowEdges: Edge[] = updatedProject.graph.edges.map((edge: GraphEdge) => {
            // Calculate smart edge routing
            const sourceNode = nodeById(flowNodes, edge.source);
            const targetNode = nodeById(flowNodes, edge.target);
            const { sourceHandle, targetHandle } = calculateEdgeHandles(sourceNode, targetNode);

            return {
              id: edge.id,
              source: edge.source,
              target: edge.target,
              sourceHandle: sourceHandle,
              targetHandle: targetHandle,
              data: { is_custom: edge.is_custom },
              type: edge.is_custom ? 'custom' : 'default',
              style: edge.is_custom ? { strokeDasharray: '5,5', stroke: '#f59e0b', strokeWidth: 2 } : {},
            };
          });

          setNodes(flowNodes);
          setEdges(flowEdges);
        })
        .catch((error) => {
          console.error('[GraphEditor] Failed to regenerate assets:', error);
        });
    }
  }, [currentProject, nodes, setNodes, setEdges]);

  // Save graph on changes (skip during initial load to prevent infinite loop)
  useEffect(() => {
    if (!currentProject || isInitialLoad.current) {
      dbg('[GraphEditor] Skipping graph save - isInitialLoad:', isInitialLoad.current);
      return;
    }
    if (dragging.current) return;
    // Create a hash of nodes and edges excluding the 'selected' property to avoid saving on selection changes
    const nodesForHash = nodes.map((node) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { selected, ...nodeWithoutSelected } = node;
      return {
        id: nodeWithoutSelected.id,
        type: nodeWithoutSelected.type,
        position: nodeWithoutSelected.position,
        data: nodeWithoutSelected.data,
      };
    });
    const edgesForHash = edges.map((edge) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { selected, ...edgeWithoutSelected } = edge;
      return edgeWithoutSelected;
    });
    const currentHash = JSON.stringify({ nodes: nodesForHash, edges: edgesForHash });

    // Only save if the hash has changed (ignoring selection changes)
    if (currentHash === lastSavedNodesHash.current) {
      dbg('[GraphEditor] Skipping graph save - no meaningful changes');
      return;
    }

    dbg('[GraphEditor] Saving graph with', nodes.length, 'nodes and', edges.length, 'edges');
    lastSavedNodesHash.current = currentHash;

    const graphNodes: GraphNode[] = nodes.map((node) => {
      // Extract node_kind and source_component from data (where we put them during load)
      // and put them back at the top level for the backend.
      //
      // Deliberately NOT stripping lens/last_run_status/stale_status/
      // freshness_status here -- this object also feeds updateGraph's
      // LOCAL optimistic currentProject update (not just the eventual
      // PUT payload), and stripping them here removed them from the
      // live in-memory state too, which is exactly the opposite of what
      // we want: the client should keep showing the correct live status
      // between real GETs. Only the bytes actually sent to the server
      // need to exclude them (see updateGraph's own stripping, right
      // before the debounced PUT) -- confirmed live as the fix after an
      // earlier attempt that stripped here broke the in-memory copy too.
      const { node_kind, source_component, icon, category, isSelected, ...restData } = node.data || {};

      return {
        id: node.id,
        type: node.type || 'component',
        data: restData,
        position: node.position,
        node_kind: node_kind,
        source_component: source_component,
      };
    });

    const graphEdges: GraphEdge[] = edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
      is_custom: edge.data?.is_custom || false,
    }));

    dbg('[GraphEditor] Calling updateGraph');
    isSelfInflictedGraphUpdate.current = true;
    updateGraph(graphNodes, graphEdges);

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, edges]); // Only depend on nodes and edges - currentProject and updateGraph are stable

  // Validate column compatibility between source and target nodes
  const validateColumnCompatibility = useCallback(
    (sourceNode: GraphNode, targetNode: GraphNode): { valid: boolean; errors: string[]; warnings: string[] } => {
      const errors: string[] = [];
      const warnings: string[] = [];

      const sourceOutputColumns = sourceNode.data?.io_output_columns;
      const targetExpectedColumns = targetNode.data?.io_expected_columns;

      // If target doesn't specify expected columns, validation passes
      if (!targetExpectedColumns || targetExpectedColumns.length === 0) {
        return { valid: true, errors, warnings };
      }

      // If source doesn't specify output columns, show warning but allow (backward compatibility)
      if (!sourceOutputColumns || sourceOutputColumns.length === 0) {
        warnings.push('Source component does not declare output columns - compatibility cannot be verified');
        return { valid: true, errors, warnings };
      }

      // Build a map of source output columns (including name + alternatives)
      const sourceColumnMap = new Map<string, any>();
      sourceOutputColumns.forEach((col: any) => {
        sourceColumnMap.set(col.name.toLowerCase(), col);
      });

      // Check each required column in target
      for (const expectedCol of targetExpectedColumns) {
        if (expectedCol.required === false) {
          continue; // Skip optional columns
        }

        // Check if source provides this column (or any alternative)
        const possibleNames = [expectedCol.name, ...(expectedCol.alternatives || [])];
        const found = possibleNames.some(name => sourceColumnMap.has(name.toLowerCase()));

        if (!found) {
          errors.push(`Missing required column: "${expectedCol.name}"${expectedCol.alternatives && expectedCol.alternatives.length > 0 ? ` (alternatives: ${expectedCol.alternatives.join(', ')})` : ''}`);
        } else {
          // Found the column - optionally check type compatibility
          const sourceCol = possibleNames.map(n => sourceColumnMap.get(n.toLowerCase())).find(c => c);
          if (sourceCol && sourceCol.type && expectedCol.type && sourceCol.type !== expectedCol.type) {
            warnings.push(`Type mismatch for column "${expectedCol.name}": source provides ${sourceCol.type}, target expects ${expectedCol.type}`);
          }
        }
      }

      return { valid: errors.length === 0, errors, warnings };
    },
    []
  );

  // Validate DataFrame connections based on IO metadata
  const isValidConnection = useCallback(
    (connection: Connection): boolean => {
      dbg('[GraphEditor] isValidConnection called with:', connection);

      // Prevent self-loops
      if (connection.source === connection.target) {
        dbg('[GraphEditor] Self-loop detected - rejecting connection');
        return false;
      }

      // Check if edge already exists
      const edgeExists = edges.some(
        (edge) => edge.source === connection.source && edge.target === connection.target
      );
      dbg('[GraphEditor] Edge already exists:', edgeExists);

      // Allow duplicate edges for custom lineage
      // ReactFlow will prevent the connection from being made if we return false here
      // So we return true and handle duplicates in onConnect

      const sourceNode = nodes.find((n) => n.id === connection.source);
      const targetNode = nodes.find((n) => n.id === connection.target);

      if (!sourceNode || !targetNode) {
        dbg('[GraphEditor] Source or target node not found');
        return true; // Let it through if nodes not found
      }

      // Check both nodes are asset nodes (custom lineage - always allowed)
      const isSourceAsset = sourceNode?.data?.node_kind === 'asset';
      const isTargetAsset = targetNode?.data?.node_kind === 'asset';

      dbg('[GraphEditor] Source is asset:', isSourceAsset, 'Target is asset:', isTargetAsset);

      if (isSourceAsset && isTargetAsset) {
        dbg('[GraphEditor] Both nodes are assets - custom lineage allowed (validation will happen on release)');
        // Allow the connection attempt - validation with user feedback happens in onConnect
        return true;
      }

      // Check if target requires specific input type
      const targetInputType = getNodeInputType(targetNode);
      if (!targetInputType) {
        // Target doesn't specify input requirements - allow connection
        return true;
      }

      // Target requires specific input type - check if source provides it
      const sourceOutputType = getNodeOutputType(sourceNode);
      if (!sourceOutputType) {
        // Source doesn't declare output type - show warning but allow
        console.warn(
          '[GraphEditor] Connection validation: Source node does not declare output type'
        );
        return true; // Allow for backwards compatibility
      }

      // Check if types match
      const typesMatch = sourceOutputType === targetInputType;

      if (!typesMatch) {
        console.warn(
          `[GraphEditor] Connection validation failed: ` +
            `Source outputs '${sourceOutputType}' but target requires '${targetInputType}'`
        );

        // Show user-friendly error message
        notify.error(
          `Connection Type Mismatch\n\n` +
            `Cannot connect these assets:\n\n` +
            `• Source "${sourceNode.data?.label || sourceNode.id}" produces: ${sourceOutputType}\n` +
            `• Target "${targetNode.data?.label || targetNode.id}" requires: ${targetInputType}\n\n` +
            `To fix this:\n` +
            `- Connect a ${targetInputType}-producing asset to the target\n` +
            `- Or use a different target component that accepts ${sourceOutputType}`
        );
        return false;
      }

      // Types match - now validate column compatibility
      const columnValidation = validateColumnCompatibility(sourceNode as unknown as GraphNode, targetNode as unknown as GraphNode);

      if (!columnValidation.valid) {
        console.warn('[GraphEditor] Column validation failed:', columnValidation.errors);

        // Build detailed error message
        let errorMessage = `Column Schema Mismatch\n\n`;
        errorMessage += `Cannot connect these components:\n\n`;
        errorMessage += `• Source: "${sourceNode.data?.label || sourceNode.id}"\n`;
        errorMessage += `• Target: "${targetNode.data?.label || targetNode.id}"\n\n`;
        errorMessage += `Missing Required Columns:\n`;
        columnValidation.errors.forEach(err => {
          errorMessage += `  - ${err}\n`;
        });

        if (columnValidation.warnings.length > 0) {
          errorMessage += `\nWarnings:\n`;
          columnValidation.warnings.forEach(warn => {
            errorMessage += `  - ${warn}\n`;
          });
        }

        errorMessage += `\nTo fix this:\n`;
        errorMessage += `- Ensure the source component outputs all required columns\n`;
        errorMessage += `- Or add a transformation component to map/create missing columns\n`;
        errorMessage += `- Or connect a different source that provides the required data`;

        notify.error(errorMessage);
        return false;
      }

      // Show warnings if any (but still allow connection)
      if (columnValidation.warnings.length > 0) {
        console.warn('[GraphEditor] Column validation warnings:', columnValidation.warnings);

        let warningMessage = `Column Compatibility Warnings\n\n`;
        warningMessage += `Connecting:\n`;
        warningMessage += `• Source: "${sourceNode.data?.label || sourceNode.id}"\n`;
        warningMessage += `• Target: "${targetNode.data?.label || targetNode.id}"\n\n`;
        warningMessage += `Warnings:\n`;
        columnValidation.warnings.forEach(warn => {
          warningMessage += `  - ${warn}\n`;
        });
        warningMessage += `\nThe connection will be allowed, but you may encounter runtime issues.`;

        // Use console.warn instead of alert for warnings to not be too disruptive
        console.warn(warningMessage);
      }

      return true;
    },
    [nodes, edges, validateColumnCompatibility]
  );

  /** A step's asset key, which is what the project knows it by. */
  const keyOf = useCallback((id: string) => String(getNodes().find((n) => n.id === id)?.data?.asset_key || id), [getNodes]);

  // Lines show at once. Saving them and reading the project again happens behind, one project at a time.
  const queues = useRef(new Map<string, ReturnType<typeof createLineQueue<any>>>());
  const queueOf = useCallback((projectId: string) => {
    const made = queues.current.get(projectId);
    if (made) return made;
    const show = (project: any) => { if (project && useProjectStore.getState().currentProject?.id === projectId) setCurrentProject(project); };
    const queue = createLineQueue<any>({
      save: (c) => (c.add ? projectsApi.addCustomLineage(projectId, c.source, c.target) : projectsApi.removeCustomLineage(projectId, c.source, c.target)),
      read: () => projectsApi.regenerateAssets(projectId, false),
      onDone: (project, changes) => {
        show(project);
        // Say which kind of connection this became: the step takes the other's data as its input, or it reads its own
        // data and now just runs after it.
        const added = changes.filter((c, i) => c.add && !changes.slice(i + 1).some((l) => l.source === c.source && l.target === c.target));
        for (const c of added.slice(-1)) {
          const step = (project.components || []).find((x: any) => x.id === c.target || x.label === c.target);
          const reads = [step?.attributes?.upstream_asset_keys, step?.attributes?.upstream_asset_key].flat().join(',').split(',').map((k) => k.trim());
          notify.success(reads.includes(c.source)
            ? `${c.target} now reads ${c.source}'s data as its input.`
            : `${c.target} now runs after ${c.source}. Order only: it gets its data elsewhere, so it doesn't take ${c.source}'s output as input.`);
        }
      },
      onFail: (error, changes, project) => {
        show(project);
        for (const c of changes) if (c.edit) history.forget(c.edit);
        const [c] = changes;
        notify.problem(error, { title: changes.length > 1 ? `Those ${changes.length} changes would have broken the project, so they were undone`
          : c?.add === false ? `Couldn't remove the line from ${c.source} to ${c.target}, so it's back` : `Couldn't connect ${c?.source} to ${c?.target}, so it was undone` });
      },
    });
    queues.current.set(projectId, queue);
    return queue;
  }, [setCurrentProject, history]);

  /** `source` and `target` are ids on the map. */
  const drawLine = useCallback((c: LineChange) => {
    const project = useProjectStore.getState().currentProject;
    if (!project) return;
    const id = `${c.source}_to_${c.target}`;
    setEdges((eds) => {
      const rest = eds.filter((e) => !(e.source === c.source && e.target === c.target));
      return c.add ? [...rest, { id, source: c.source, target: c.target, type: 'custom', animated: true, data: { is_custom: true }, style: { strokeDasharray: '5,5', stroke: '#f59e0b', strokeWidth: 2 } }] : rest;
    });
    void queueOf(project.id).add({ ...c, source: keyOf(c.source), target: keyOf(c.target) });
  }, [keyOf, queueOf, setEdges]);

  /** Removes a line drawn on the map. One that comes from a step's settings stays, and says where to change it. */
  const removeLine = useCallback((id: string) => {
    const edge = edgesRef.current.find((e) => e.id === id);
    if (!edge || (currentProject as any)?.is_dagster_plus) return;
    if (!edge.data?.is_custom) {
      const ends = [edge.source, edge.target].map((i) => getNodes().find((n) => n.id === i));
      if (ends.some((n) => n?.data?.node_kind !== 'asset')) {
        setEdges((eds) => eds.filter((e) => e.id !== id));
        updateDependencyEdges([], [{ source: edge.source, target: edge.target }]);
        return;
      }
      notify.info(`${keyOf(edge.target)} reads ${keyOf(edge.source)} because its settings say so. Open ${keyOf(edge.target)} to change what it reads.`);
      return;
    }
    const line = { source: edge.source, target: edge.target };
    const edit: Edit = { undo: () => drawLine({ ...line, add: true }), redo: () => drawLine({ ...line, add: false, edit }) };
    drawLine({ ...line, add: false, edit });
    history.push(edit);
  }, [currentProject, drawLine, getNodes, history, keyOf, setEdges, updateDependencyEdges]);
  useEffect(() => {
    const remove = (e: Event) => removeLine((e as CustomEvent<string>).detail);
    window.addEventListener(REMOVE_LINE, remove);
    return () => window.removeEventListener(REMOVE_LINE, remove);
  }, [removeLine]);
  useEffect(() => {
    history.clear();
    return onStepEdit(currentProject?.id, history.push, history.forget);
  }, [currentProject?.id, history]);

  const connected = useRef(false);
  const onConnect = useCallback(
    async (connection: Connection) => {
      connected.current = true;
      dbg('='.repeat(80));
      dbg('[GraphEditor] 🎯 onConnect CALLED with:', connection);
      dbg('='.repeat(80));

      // Validate connection first
      if (!isValidConnection(connection)) {
        dbg('[GraphEditor] Connection rejected by validation');
        return;
      }

      dbg('[GraphEditor] ✅ Connection passed validation');

      // Check if both nodes exist
      const sourceNode = nodes.find((n) => n.id === connection.source);
      const targetNode = nodes.find((n) => n.id === connection.target);

      if (!sourceNode || !targetNode) {
        dbg('[GraphEditor] Source or target node not found in onConnect');
        return;
      }

      // Check if both nodes are asset nodes
      const isSourceAsset = sourceNode?.data?.node_kind === 'asset';
      const isTargetAsset = targetNode?.data?.node_kind === 'asset';

      dbg('[GraphEditor] onConnect - Source is asset:', isSourceAsset, 'Target is asset:', isTargetAsset);

      // If both are assets, this is custom lineage
      if (isSourceAsset && isTargetAsset && currentProject) {
        const sourceAssetKey = sourceNode.data.asset_key || sourceNode.data.label;
        const targetAssetKey = targetNode.data.asset_key || targetNode.data.label;

        dbg('[GraphEditor] Creating custom lineage:', sourceAssetKey, '->', targetAssetKey);

        // Validate the schema's x-dagster-io contract (see lib/ioCompat.ts) before drawing the edge.
        const ioProblem = ioIncompatibility(
          { label: sourceNode.data?.label || sourceNode.id, component_type: sourceNode.data?.component_type, io_output_type: sourceNode.data?.io_output_type },
          {
            label: targetNode.data?.label || targetNode.id,
            io_input_type: targetNode.data?.io_input_type,
            io_input_required: targetNode.data?.io_input_required,
          },
        );
        if (ioProblem) {
          notify.error(`Connection not allowed\n\n${ioProblem}`);
          return;
        }

        if (connection.source === connection.target || edges.some((e) => e.source === connection.source && e.target === connection.target)) return;
        if (makesLoop(edges, connection.source!, connection.target!)) {
          notify.info(`${keyOf(sourceNode.id)} already gets something from ${keyOf(targetNode.id)}, directly or through other steps. Connecting them this way round would make a loop, and neither could run first.`);
          return;
        }
        const line = { source: sourceNode.id, target: targetNode.id };
        const edit: Edit = { undo: () => drawLine({ ...line, add: false }), redo: () => drawLine({ ...line, add: true, edit }) };
        drawLine({ ...line, add: true, edit });
        history.push(edit);
        return;
      }

      // For component nodes, use the old behavior
      // Add the edge
      setEdges((eds) => addEdge(connection, eds));
      if (connection.source && connection.target) {
        updateDependencyEdges([{ source: connection.source, target: connection.target }], []);
      }

      // Check if target is a component node that should have dependencies
      const isTargetComponent = targetNode?.type === 'component';

      if (isTargetComponent) {
        const sourceAssetKey = sourceNode.data.asset_key || sourceNode.data.label || sourceNode.id;

        // Update the target node's deps array in the data
        setNodes((nds) =>
          nds.map((node) => {
            if (node.id === connection.target) {
              const currentDeps = node.data.deps || [];
              if (!currentDeps.includes(sourceAssetKey)) {
                dbg('[GraphEditor] Adding dependency:', sourceAssetKey, 'to', targetNode.id);
                return {
                  ...node,
                  data: {
                    ...node.data,
                    deps: [...currentDeps, sourceAssetKey],
                  },
                };
              }
            }
            return node;
          })
        );
      }
    },
    [setEdges, setNodes, nodes, edges, currentProject, isValidConnection, history, drawLine, keyOf]
  );

  const selectedKeys = selectedAssets.map((id) => nodes.find((n) => n.id === id)?.data?.asset_key || id);
  const isMaterializing = useAnyRunning(currentProject?.id, selectedKeys);
  const handleMaterializeSelected = async () => {
    if (!currentProject || selectedAssets.length === 0) return;
    if (readOnlyMode) {
      if (selectedKeys.length > 1) notify.info('On Dagster+, run one step at a time.');
      else await handleRunToHere(selectedKeys[0]);
      return;
    }

    try {
      // Get asset keys for selected assets
      const assetKeys = selectedKeys.filter(Boolean);

      // `dg launch` fails outright for a partitioned asset with no
      // `--partition` -- confirmed live: materializing customer_rfm_segments
      // (daily-partitioned, same as raw_orders) failed with a buried
      // CheckError ("Asset has partitions, but no '--partition' option was
      // provided") that the error display below couldn't even surface (see
      // that fix).
      const partitionChecks = await Promise.all(
        assetKeys.map((k) => partitionsApi.isPartitioned(currentProject.id, k))
      );
      const partitioned = assetKeys.filter((_, i) => partitionChecks[i]);
      const runnable = assetKeys.filter((_, i) => !partitionChecks[i]);

      // Single partitioned asset selected -- same redirect
      // handleMaterializeAsset's own context-menu entry point already uses
      // (this toolbar button had the identical gap, just not routed
      // through that one). The Launchpad modal here is wired for exactly
      // one asset at a time (`launchpadAssetKey` is a single string, not a
      // list), so this only applies when there's nothing else in the
      // selection to lose by redirecting instead of materializing.
      if (assetKeys.length === 1 && partitioned.length === 1) {
        const tags = await askWhatGoesIn(currentProject.components, partitioned);
        if (tags !== null) askWhichPart(partitioned[0], { tags });
        return;
      }

      // Mixed selection -- no single-partition picker makes sense for
      // several different partitioned assets at once, so skip them with a
      // clear pointer to where they CAN be run, and still materialize the
      // rest of the selection rather than blocking the whole action.
      if (partitioned.length > 0) {
        const one = partitioned.length === 1;
        notify.info(`${partitioned.join(', ')} ${one ? 'runs' : 'run'} one part at a time, such as a day. Run ${one ? 'it' : 'each one'} on its own to choose which.`);
      }
      if (runnable.length === 0) return;

      const tags = await askWhatGoesIn(currentProject.components, runnable);
      if (tags === null) return;
      dbg('[GraphEditor] Materializing assets:', runnable);
      const result = await projectsApi.materialize(currentProject.id, runnable, undefined, tags);
      dbg('[GraphEditor] Materialization result:', result);

      if (result.success) {
        notify.success(`Done: ${runnable.length} step${runnable.length === 1 ? '' : 's'} ran.`, { action: seeResultAction(runnable), durationMs: 10000 });
        dbg('Materialization output:', result.stdout);
        await loadProject(currentProject.id);
      } else {
        // Last ~500 chars, not first -- `dg launch`'s own startup noise
        // (the dagster.yaml notice, component field-shadowing warnings)
        // fills the FIRST 500 chars of stderr on every call, success or
        // failure, which meant this always showed harmless boilerplate
        // instead of the actual error (confirmed live: a genuine CheckError
        // was completely hidden behind it, several hundred lines in).
        const { excerpt, details } = materializeFailure(result);
        notify.problem(excerpt, { title: 'The run failed', details });
        console.error('Materialization failed - stderr:', result.stderr);
        console.error('Materialization failed - stdout:', result.stdout);
        console.error('Materialization failed - message:', result.message);
      }
    } catch (error: any) {
      console.error('Materialize selected failed:', error);
      notify.problem(error, { title: 'The run failed' });
    }
  };

  const onNodeClick = useCallback(
    (event: React.MouseEvent, node: Node) => {
      // Group aggregate cards -- clicking anywhere expands that group.
      // Handled here at the ReactFlow level (instead of in GroupNode's
      // own onClick) so we don't fight ReactFlow's internal pointer
      // event system, which was making the in-node click zone feel
      // unreliable.
      if (node.type === 'assetGroup') {
        node.data?.onExpand?.();
        return;
      }
      onNodeSelect(node.id);

      // Handle multi-select for assets with Cmd/Ctrl key
      if (node.data?.node_kind === 'asset' && (event.metaKey || event.ctrlKey)) {
        setSelectedAssets((prev) => {
          if (prev.includes(node.id)) {
            return prev.filter((id) => id !== node.id);
          } else {
            return [...prev, node.id];
          }
        });
      } else if (node.data?.node_kind === 'asset') {
        // Single asset click without Cmd/Ctrl - select only this asset
        setSelectedAssets([node.id]);
        // Populate the docked I/O panel with this asset's data. Use the
        // asset's real key (from data), not the react-flow node id, because
        // dbt asset keys have slashes we replace for graph safety.
        const key = node.data?.asset_key || node.id;
        setIoPanelAssetKey(key);
      } else {
        // Clear selection when clicking non-asset nodes
        setSelectedAssets([]);
      }
    },
    [onNodeSelect]
  );

  const onPaneClick = useCallback(() => {
    onNodeSelect(null);
    setSelectedAssets([]);
    // Clear group selections
    setNodes((nds) =>
      nds.map((node) => ({
        ...node,
        selected: false,
      }))
    );
  }, [onNodeSelect, setNodes]);

  const [savingTemplate, setSavingTemplate] = useState<string[] | null>(null);
  const pickedSteps = useMemo(() => [...new Set(nodes.filter((n) => n.selected && n.data?.node_kind === 'asset' && n.data?.component_id).map((n) => String(n.data.component_id)))], [nodes]);

  /** Deletes the steps that make these boxes, at once: one Undo brings them all back. */
  const deleteBoxes = useCallback((boxes: Node[]) => {
    if (!currentProject) return;
    const id = currentProject.id;
    const step = (n: Node) => currentProject.components.find((c) => c.id === n.data?.component_id);
    // One import (dbt, Fivetran…) makes many tables: a key pressed on one of them mustn't take them all.
    const kept = boxes.filter((n) => !n.data?.component_id || step(n)?.is_asset_factory);
    if (kept.length) {
      const name = kept[0].data?.asset_key || kept[0].id;
      notify.info(kept.length > 1 ? `${kept.length} of these can’t be deleted one by one: they come from an import or from code.`
        : `${name} can’t be deleted by itself: it comes from an import or from code.`);
    }
    const ids = [...new Set(boxes.filter((n) => !kept.includes(n)).map((n) => String(n.data.component_id)))];
    if (!ids.length) return;
    onNodeSelect(null);
    setSelectedAssets([]);
    deleteStep(id, ids)
      .then((name) => notify.success(`Deleted ${name}. Undo brings ${ids.length > 1 ? 'them' : 'it'} back.`))
      .catch((error) => notify.problem(error, { title: 'Could not delete that' }));
  }, [currentProject, onNodeSelect]);

  // The map's keys work while the map is what you see: not while typing, or with a form or the catalog over it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((currentProject as any)?.is_dagster_plus) return;
      const at = event.target as HTMLElement | null;
      if (at?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      const box = mapPane.current?.getBoundingClientRect();
      if (!box?.width || !mapPane.current!.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))) return;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y')) {
        event.preventDefault();
        if (key === 'y' || event.shiftKey) history.redo(); else history.undo();
        return;
      }
      if ((key !== 'delete' && key !== 'backspace') || event.repeat) return;
      const steps = nodes.filter((n) => n.selected && n.type === 'component');
      const lines = steps.length ? [] : edges.filter((e) => e.selected);
      // The highlighted boxes (the same rule that highlights them). A line that was clicked after a box is what is meant.
      const boxes = steps.length || lines.length ? []
        : nodes.filter((n) => n.data?.node_kind === 'asset' && (n.selected !== undefined ? n.selected : selectedAssets.includes(n.id)));
      if (!steps.length && !lines.length && !boxes.length) return;
      event.preventDefault();
      if (boxes.length) deleteBoxes(boxes);
      steps.forEach((n) => handleDeleteNode(n.id));
      lines.forEach((e) => removeLine(e.id));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [currentProject, nodes, edges, handleDeleteNode, history, removeLine, selectedAssets, deleteBoxes]);

  /** Where a point on the screen is on the map, said in steps: on one, between two, or in the open. */
  const placeAt = useCallback((x: number, y: number) => {
    const { node, edge } = underPoint(x, y);
    const line = edge ? edgesRef.current.find((e) => e.id === edge) : undefined;
    const isStep = (id?: string) => !!id && getNodes().some((n) => n.id === id && n.data?.node_kind === 'asset');
    return {
      element: isStep(node) ? document.querySelector(`.react-flow__node[data-id="${CSS.escape(node!)}"]`)
        : line && isStep(line.source) && isStep(line.target) ? document.querySelector(`[data-testid="rf__edge-${CSS.escape(line.id)}"]`) : null,
      ...(isStep(node) ? { after: keyOf(node!) } : line && isStep(line.source) && isStep(line.target) ? { after: keyOf(line.source), before: keyOf(line.target) } : {}),
      at: screenToFlowPosition({ x, y }),
      known: getNodes().filter((n) => n.data?.node_kind === 'asset').map((n) => keyOf(n.id)),
    };
  }, [getNodes, keyOf, screenToFlowPosition]);

  // The box or line a step would go on lights up while it is carried over it.
  const lit = useRef<Element | null>(null);
  const light = useCallback((el: Element | null) => {
    if (lit.current === el) return;
    lit.current?.classList.remove('map-drop-here');
    el?.classList.add('map-drop-here');
    lit.current = el;
  }, []);
  // Dropping a step on the map does what clicking it in the list does: its setup opens, which adds it to the project.
  // Where it was let go is kept, so that it ends up there (see the effect below).
  useCarriedOver(({ x, y, done }) => {
    const here = !readOnlyMode && done !== 'left' && !!mapPane.current?.contains(document.elementFromPoint(x, y));
    const { element, ...drop } = here ? placeAt(x, y) : { element: null };
    light(done === 'no' ? element : null);
    if (here && done === 'dropped') setMapDrop(drop as Parameters<typeof setMapDrop>[0]);
    return here;
  });

  // A line let go on a step's box connects to it. In the open, it asks what comes next.
  const [nextStep, setNextStep] = useState<{ x: number; y: number; title: string } | null>(null);
  const pulled = useRef<{ id: string; from: boolean } | null>(null);
  const onConnectStart = useCallback((_e: unknown, p: { nodeId: string | null; handleType: string | null }) => {
    connected.current = false;
    pulled.current = p.nodeId ? { id: p.nodeId, from: p.handleType !== 'target' } : null;
  }, []);
  const onConnectEnd = useCallback((event: MouseEvent | TouchEvent) => {
    const start = pulled.current;
    pulled.current = null;
    const point = 'changedTouches' in event ? event.changedTouches[0] : event;
    if (!start || readOnlyMode || !point || getNodes().find((n) => n.id === start.id)?.data?.node_kind !== 'asset') return;
    // Let go near a dot, it is connected already.
    if (connected.current) return;
    const { node } = underPoint(point.clientX, point.clientY);
    if (node === start.id) return;
    if (node) {
      const [source, target] = start.from ? [start.id, node] : [node, start.id];
      void onConnect({ source, target, sourceHandle: null, targetHandle: null });
      return;
    }
    if (!mapPane.current?.contains(document.elementFromPoint(point.clientX, point.clientY))) return;
    const { at, known } = placeAt(point.clientX, point.clientY);
    const key = keyOf(start.id);
    setMapDrop({ at, known, ...(start.from ? { after: key } : { before: key }) });
    setNextStep({ x: point.clientX, y: point.clientY, title: start.from ? `What comes after ${stepTitle(String(key))}?` : `What goes into ${stepTitle(String(key))}?` });
  }, [getNodes, keyOf, onConnect, placeAt, readOnlyMode]);

  // The step that was dropped is in the project now: connect it to its neighbours.
  useEffect(() => {
    const drop = getMapDrop();
    const graph = currentProject?.graph;
    if (!drop || !graph || !currentProject) return;
    const steps = graph.nodes.filter((n) => n.node_kind === 'asset').map((n) => ({ id: n.id, key: String(n.data?.asset_key || n.id), type: String(n.data?.component_type || '') }));
    const step = droppedStep(drop, steps, graph.edges);
    if (!step) return;
    setMapDrop(null);
    const id = (key?: string) => steps.find((s) => s.key === key)?.id;
    const { after, before, at } = drop;
    if (!after && !before) {
      // In the open: it stays where it was put, on a map that is arranged by hand.
      if (at && isManualLayout(currentProject.id)) {
        const others = getNodes().filter((n) => n.id !== id(step) && !n.hidden).map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, width: n.width ?? undefined, height: n.height ?? undefined }));
        const spot = nearestClearSpot({ id: id(step)!, ...at }, others) ?? at;
        setNodes((nds) => nds.map((n) => (n.id === id(step) ? { ...n, position: spot } : n)));
      }
      return;
    }
    if (!before && graph.edges.some((e) => e.source === id(after) && e.target === id(step))) return;
    const projectId = currentProject.id;
    const connecting = queueOf(projectId).idle().then(() => projectsApi.insertStep(projectId, { step, after, before }));
    rememberPlace(projectId, step, { after, before });
    connectingStep(projectId, step, connecting);
    // Undo may have taken it out again while it was being connected.
    const stillHere = () => (useProjectStore.getState().currentProject?.graph.nodes ?? []).some((n) => String(n.data?.asset_key || n.id) === step);
    void connecting.then((project) => {
      if (useProjectStore.getState().currentProject?.id !== projectId || !stillHere()) return;
      setCurrentProject(project);
      const still = after && before && project.graph.edges.some((e) => e.source === id(after) && e.target === id(before));
      notify.success(!before ? `${step} now comes after ${after}.` : !after ? `${step} now goes into ${before}.`
        : still ? `${step} is between ${after} and ${before}. ${before} also still reads ${after}: open it to change that.` : `${step} now sits between ${after} and ${before}.`);
    }).catch(async (error) => { if (await newStepLoads(projectId, step) && stillHere()) notify.problem(error, { title: `${step} was added, but not connected` }); });
  }, [currentProject, getNodes, queueOf, setCurrentProject, setNodes]);

  if (!currentProject) {
    return (
      <div className="flex items-center justify-center h-full text-gray-500">
        <div className="text-center">
          {isLoading ? (
            <>
              <div className="inline-block w-8 h-8 border-4 border-gray-200 border-t-indigo-500 rounded-full animate-spin mb-3" />
              <p className="text-lg font-medium">Loading project…</p>
              <p className="text-sm mt-1 text-gray-400">Fetching assets and lineage.</p>
            </>
          ) : (
            <>
              <p className="text-lg font-medium">No project selected</p>
              <p className="text-sm mt-2">Create or open a project to get started</p>
            </>
          )}
        </div>
      </div>
    );
  }

  // Available group / kind options across ALL assets — power the
  // dropdowns and stay stable as filters narrow the visible set.
  const allGroups = React.useMemo(() => {
    const s = new Set<string>(lazyInfo ? lazyInfo.groups.map((g) => g.name) : []);
    for (const n of nodes) {
      if (n.data?.node_kind === 'asset' && mapGroup(n)) s.add(mapGroup(n)!);
    }
    return Array.from(s).sort();
  }, [nodes, lazyInfo]);
  // Collapsing a single group from the FLAT view (collapseToGroups=false,
  // the default a project opens in -- every group already shown expanded)
  // is a different operation from handleCollapseGroup above, which only
  // makes sense once collapseToGroups is already on: there's no
  // "expandedGroups opt-out set" yet to remove this group from. Turning
  // grouped mode on with every OTHER group pre-added to expandedGroups
  // reproduces exactly the same visual result the user is already
  // looking at, minus the one group they clicked -- collapsing just that
  // one without having to first collapse everything and re-expand the
  // rest by hand. Confirmed this was the actual gap live: the user's
  // project "opens with all groups expanded" (the default flat view) and
  // there was no way at all to collapse just one from there.
  const handleCollapseGroupFromFlatView = useCallback((g: string) => {
    setCollapseToGroups(true);
    setExpandedGroups(new Set(allGroups.filter((name) => name !== g)));
  }, [allGroups]);
  const allKinds = React.useMemo(() => {
    const s = new Set<string>();
    for (const n of nodes) {
      for (const k of (n.data?.kinds || [])) if (k) s.add(k);
    }
    return Array.from(s).sort();
  }, [nodes]);
  const allCodeLocations = React.useMemo(() => {
    const s = new Set<string>();
    for (const n of nodes) {
      if (n.data?.node_kind === 'asset' && n.data?.code_location) s.add(n.data.code_location);
    }
    return Array.from(s).sort();
  }, [nodes]);
  const allTags = React.useMemo(() => {
    const s = new Set<string>();
    for (const n of nodes) {
      for (const t of (n.data?.tags || [])) if (t) s.add(t);
    }
    return Array.from(s).sort();
  }, [nodes]);
  const allOwners = React.useMemo(() => {
    const s = new Set<string>();
    for (const n of nodes) {
      for (const o of (n.data?.owners || [])) if (o) s.add(o);
    }
    return Array.from(s).sort();
  }, [nodes]);

  // Set of node IDs that have at least one outgoing edge -- used to
  // detect "external leaves" (external + no downstream in this project).
  const nodesWithDownstream = React.useMemo(() => {
    const s = new Set<string>();
    for (const e of edges) s.add(e.source);
    return s;
  }, [edges]);

  // Common filters (search + group + kind + code location + tag +
  // owner). Applied in both views.
  const matchesUserFilters = (node: Node): boolean => {
    if (node.data?.node_kind !== 'asset') return true;
    if (groupFilter !== 'all' && (mapGroup(node) || '') !== groupFilter) return false;
    if (kindFilter !== 'all' && !(node.data?.kinds || []).includes(kindFilter)) return false;
    if (codeLocationFilter !== 'all' && (node.data?.code_location || '') !== codeLocationFilter) return false;
    if (tagFilter !== 'all' && !(node.data?.tags || []).includes(tagFilter)) return false;
    if (ownerFilter !== 'all' && !(node.data?.owners || []).includes(ownerFilter)) return false;
    if (assetSearch.trim()) {
      const q = assetSearch.trim().toLowerCase();
      const hay = `${node.data?.asset_key || ''} ${node.data?.label || ''} ${node.data?.description || ''} ${(node.data?.tags || []).join(' ')} ${(node.data?.owners || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  };

  // Graph-only additional filter: hide external leaves unless the
  // user explicitly opts into showing everything.
  const matchesFilters = (node: Node): boolean => {
    if (!matchesUserFilters(node)) return false;
    if (node.data?.node_kind !== 'asset') return true;
    if (!showAllInGraph && (node.data?.is_external || isWatchedTable(node.data)) && !nodesWithDownstream.has(node.id)) return false;
    return true;
  };

  matchesRef.current = matchesFilters;
  allNodesRef.current = nodes;

  const isFiltering = assetSearch.trim() !== '' || groupFilter !== 'all' || kindFilter !== 'all'
    || codeLocationFilter !== 'all' || tagFilter !== 'all' || ownerFilter !== 'all' || showAllInGraph;

  // Update nodes to show selection. When filtering, hide non-matching
  // assets entirely so the layout compresses to what's relevant.
  //
  // Memoized on purpose -- this used to be a plain inline computation
  // that produced a brand-new array (and brand-new node objects) on
  // EVERY render, which meant `groupedView` below (memoized on this
  // array's reference) never actually memoized anything either. That
  // fed ReactFlow a "new" object for every collapsed group node on
  // every render, none of which carry forward their previously
  // measured width/height, so ReactFlow re-measured them and fired
  // onNodesChange again -- forever, independent of (and in addition
  // to) the load/save echo loop fixed elsewhere in this file. Visible
  // as the graph "flashing" and onNodesChange firing hundreds of times
  // a second even at rest.
  const perAssetDisplay = React.useMemo(() => {
    return nodes
      .filter(matchesFilters)
      .map((node) => {
        const isSelected = node.selected !== undefined ? node.selected : selectedAssets.includes(node.id);
        return {
          ...node,
          selected: isSelected,
          data: {
            ...node.data,
            isSelected,
            // Threaded through `data`, not AssetLensContext -- confirmed
            // live that switching lenses stopped recoloring nodes with
            // the context approach (suspected: React Flow's own internal
            // node-rendering optimizations don't reliably propagate
            // context updates the way plain React reconciliation would).
            // This memo is cheap (no auto-arrange/layout side effects
            // like the graph-load effect that originally motivated
            // avoiding a `data` field), so paying for a recompute on
            // every lens toggle here is fine.
            lens: assetLens,
          },
        };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, selectedAssets, groupFilter, kindFilter, codeLocationFilter, tagFilter, ownerFilter, assetSearch, showAllInGraph, nodesWithDownstream, assetLens]);

  // Group-collapse mode: replace individual assets with one node per
  // group_name (default: "ungrouped"). Edges collapse to inter-group
  // links with counts. Great for wide cloud projects with hundreds of
  // assets — users see the shape of the DAG first, then drill in.
  const groupedView = React.useMemo(() => {
    if (!collapseToGroups) return null;
    const assets = perAssetDisplay.filter((n) => n.data?.node_kind === 'asset');
    if (assets.length === 0 && !lazyInfo) return null;
    const groupOf = (n: Node): string => (mapGroup(n) || 'ungrouped');
    const nodeToGroup = new Map<string, string>();
    for (const n of assets) nodeToGroup.set(n.id, groupOf(n));

    // Group summaries -- collected for every group so the aggregated
    // node knows its member count / kinds even after some groups get
    // expanded individually.
    const groupInfo: Record<string, { assets: Node[]; kinds: Set<string>; hasChecks: number; codeLocations: Set<string>; count?: number }> = {};
    for (const n of assets) {
      const g = groupOf(n);
      const info = groupInfo[g] ||= { assets: [], kinds: new Set(), hasChecks: 0, codeLocations: new Set() };
      info.assets.push(n);
      for (const k of (n.data?.kinds || [])) info.kinds.add(k);
      if ((n.data?.checks || []).length > 0) info.hasChecks += 1;
      if (n.data?.code_location) info.codeLocations.add(n.data.code_location);
    }

    // Large project: every group the server knows about gets a card, whether or not its assets are loaded.
    // (Loaded groups already have their entry above, built from the real assets.)
    if (lazyInfo) {
      for (const lg of lazyInfo.groups) {
        if (groupInfo[lg.name]) continue;
        groupInfo[lg.name] = { assets: [], kinds: new Set(lg.kinds), hasChecks: lg.has_checks, codeLocations: new Set(lg.code_locations), count: lg.count };
      }
    }

    // idToOutputId: each individual asset maps to either its own id
    // (when the group is expanded) or its aggregated __group__:: id
    // (when the group is collapsed). Used to rewrite edges below.
    const isGroupExpanded = (g: string) => expandedGroups.has(g);
    const idToOutputId = new Map<string, string>();
    for (const n of assets) {
      const g = groupOf(n);
      idToOutputId.set(n.id, isGroupExpanded(g) ? n.id : `__group__::${g}`);
    }

    // Aggregate edges. Between two nodes in the same collapsed group
    // this becomes a self-loop, which we drop. Between two expanded
    // assets it stays direct. Between one expanded + one collapsed
    // it becomes an asset→group or group→asset edge, which just works.
    const seen = new Map<string, number>();
    // An edge end that isn't loaded (large project) is drawn as the collapsed card of the group it belongs to.
    const outputFor = (id: string, group?: string | null) => idToOutputId.get(id) ?? (group ? `__group__::${group}` : undefined);
    for (const e of edges) {
      const s = outputFor(e.source, (e.data as any)?.source_group);
      const t = outputFor(e.target, (e.data as any)?.target_group);
      if (!s || !t || s === t) continue;
      const k = `${s}||${t}`;
      seen.set(k, (seen.get(k) || 0) + 1);
    }
    if (lazyInfo) {
      // Group-to-group edges where NEITHER side is open have no loaded edge to aggregate: the server's counts stand in.
      for (const ge of lazyInfo.group_edges) {
        if (isGroupExpanded(ge.source) || isGroupExpanded(ge.target)) continue;
        seen.set(`__group__::${ge.source}||__group__::${ge.target}`, ge.count);
      }
    }

    // Two-level layout: each GROUP is laid out as its own cohesive block
    // (intra-group longest-path layering, local coordinates), and blocks
    // are then tiled against each other (inter-group longest-path
    // layering, using each block's REAL total footprint). A single flat
    // longest-path layering across every individual asset -- what this
    // used to do -- works fine for exactly one expanded group (nothing
    // else around to interleave with), but falls apart the moment a
    // second group expands: assets from DIFFERENT groups land in the
    // same shared column purely by their own DAG depth, so one group's
    // members end up scattered between another's, and the group-outline
    // boxes drawn around each group's (now scattered) members overlap
    // into a mess. Blocks never interleave this way.
    const X_STEP = 380;
    const V_GAP = 40;
    // GroupOverlay draws an outline around an open group that reaches this far beyond its boxes. It counts as part of the
    // group's size, so outlines never cover each other.
    const OUTLINE = { side: PAD_X, top: PAD_TOP, bottom: PAD_BOTTOM };
    const GROUP_H_GAP = 130;
    const GROUP_V_GAP = 70;
    const GROUP_CARD_WIDTH = 320;
    const GROUP_CARD_FALLBACK_HEIGHT = 140;
    // A flat guess sized for local-project asset cards clips into the next
    // card for Dagster+ cloud ones -- their extra kind badges, checks
    // count, and integration chips make them render 60-100px taller.
    // Prefer each node's REAL measured height (set by ReactFlow once it's
    // mounted) over a guess; the fallback only matters for the one frame
    // before a freshly-expanded node has been measured yet (see the
    // measured-lock logic below, which recomputes with real heights the
    // moment they land).
    const ASSET_NODE_FALLBACK_HEIGHT = 160;
    const assetById = new Map(assets.map((a) => [a.id, a]));
    const heightForAsset = (id: string): number => {
      const h = assetById.get(id)?.height;
      return typeof h === 'number' && h > 0 ? h : ASSET_NODE_FALLBACK_HEIGHT;
    };

    // Step 1: per-group local layout (collapsed groups are just a single
    // fixed-size card; expanded groups get their own intra-group
    // longest-path layering, same idea as the old flat one but scoped to
    // edges within this group only).
    const blocks: Record<string, { width: number; height: number; localPos: Map<string, { x: number; y: number }> }> = {};
    // Bucket intra-group edges once. Scanning ALL edges for every expanded group was O(groups x edges)
    // -- ~80M checks (tens of seconds) when "Expand all" is used on a 30k-asset graph.
    const intraEdgesByGroup = new Map<string, Edge[]>();
    for (const e of edges) {
      const g = nodeToGroup.get(e.source);
      if (g === undefined || g !== nodeToGroup.get(e.target) || e.source === e.target) continue;
      let bucket = intraEdgesByGroup.get(g);
      if (!bucket) intraEdgesByGroup.set(g, (bucket = []));
      bucket.push(e);
    }
    // Room for the tags under a step (see `mapUses`).
    const withTags = new Set(showConnections ? nodes.filter((n) => n.data?.resources?.length).map((n) => n.id) : []);
    for (const [g, info] of Object.entries(groupInfo)) {
      if (!isGroupExpanded(g)) {
        blocks[g] = { width: GROUP_CARD_WIDTH, height: GROUP_CARD_FALLBACK_HEIGHT, localPos: new Map() };
        continue;
      }
      const idsInGroup = new Set(info.assets.map((a) => a.id));
      const intraPreds: Record<string, string[]> = {};
      for (const a of info.assets) intraPreds[a.id] = [];
      for (const e of intraEdgesByGroup.get(g) ?? []) {
        if (idsInGroup.has(e.source) && idsInGroup.has(e.target)) intraPreds[e.target].push(e.source);
      }
      // Longest-path layer assignment via DFS with a cycle guard (matches
      // arrangeGroups' own approach below) rather than Kahn's algorithm --
      // a queue-based topological sort silently stalls on a cycle (nodes
      // in it never reach in-degree 0, so they're never dequeued and stay
      // stuck at layer 0 forever), which is a real risk here even though
      // the underlying asset graph is acyclic.
      const localLayer: Record<string, number> = {};
      const visitingLocal = new Set<string>();
      const computeLocal = (id: string): number => {
        if (id in localLayer) return localLayer[id];
        if (visitingLocal.has(id)) return 0;
        visitingLocal.add(id);
        const preds = intraPreds[id] || [];
        const l = preds.length === 0 ? 0 : Math.max(...preds.map(computeLocal)) + 1;
        visitingLocal.delete(id);
        localLayer[id] = l;
        return l;
      };
      for (const a of info.assets) computeLocal(a.id);
      const byLocalLayer: Record<number, string[]> = {};
      for (const a of info.assets) (byLocalLayer[localLayer[a.id]] ||= []).push(a.id);
      for (const L of Object.keys(byLocalLayer)) byLocalLayer[+L].sort();
      const localPos = new Map<string, { x: number; y: number }>();
      let maxLocalLayer = 0;
      let blockHeight = ASSET_NODE_FALLBACK_HEIGHT;
      for (const [L, ids] of Object.entries(byLocalLayer)) {
        const lyr = parseInt(L, 10);
        maxLocalLayer = Math.max(maxLocalLayer, lyr);
        let y = 0;
        for (const id of ids) {
          localPos.set(id, { x: OUTLINE.side + lyr * X_STEP, y: OUTLINE.top + y });
          y += heightForAsset(id) + V_GAP + (withTags.has(id) ? 28 : 0);
        }
        blockHeight = Math.max(blockHeight, y - V_GAP);
      }
      blocks[g] = { width: (maxLocalLayer + 1) * X_STEP + OUTLINE.side * 2, height: OUTLINE.top + blockHeight + OUTLINE.bottom, localPos };
    }

    // Step 2: where each group goes, from the edges that cross a group boundary.
    const groupNames = Object.keys(groupInfo);
    const groupPreds: Record<string, Map<string, number>> = Object.fromEntries(groupNames.map((g) => [g, new Map<string, number>()]));
    for (const e of edges) {
      const sg = nodeToGroup.get(e.source) ?? (e.data as any)?.source_group;
      const tg = nodeToGroup.get(e.target) ?? (e.data as any)?.target_group;
      if (!sg || !tg || sg === tg || !groupPreds[tg]) continue;
      groupPreds[tg].set(sg, (groupPreds[tg].get(sg) ?? 0) + 1);
    }
    if (lazyInfo) {
      for (const ge of lazyInfo.group_edges) if (groupPreds[ge.target] && ge.source !== ge.target) groupPreds[ge.target].set(ge.source, ge.count);
    }
    const groupOrigin = placeGroups(groupNames.map((g) => ({ id: g, width: blocks[g].width, height: blocks[g].height })), groupPreds, GROUP_H_GAP, GROUP_V_GAP);
    // Step 3: absolute positions = block origin + local offset.
    const posById: Record<string, { x: number; y: number }> = {};
    for (const [g, info] of Object.entries(groupInfo)) {
      const origin = groupOrigin[g];
      posById[`__group__::${g}`] = origin;
      if (isGroupExpanded(g)) {
        for (const a of info.assets) {
          const local = blocks[g].localPos.get(a.id)!;
          posById[a.id] = { x: origin.x + local.x, y: origin.y + local.y };
        }
      }
    }
    // Build the actual React Flow nodes: aggregated group placeholders
    // for collapsed groups, individual asset nodes (with new positions)
    // for expanded ones.
    const outNodes: Node[] = [];
    const emittedGroupIds = new Set<string>();
    for (const [g, info] of Object.entries(groupInfo)) {
      if (isGroupExpanded(g)) continue;
      const id = `__group__::${g}`;
      emittedGroupIds.add(id);
      outNodes.push({
        id,
        type: 'assetGroup' as any,
        position: posById[id] || { x: 0, y: 0 },
        data: {
          label: g,
          group_name: g,
          assetCount: info.count ?? info.assets.length,
          kinds: Array.from(info.kinds),
          withChecks: info.hasChecks,
          // Dagster proper shows the code location under a group's name
          // when its assets come from more than one -- only meaningful for
          // multi-repo Dagster+ deployments, so a single (or no) location
          // shows nothing here, same as upstream.
          codeLocations: info.codeLocations.size > 1 ? Array.from(info.codeLocations) : [],
          node_kind: 'asset',
          isGroup: true,
          onExpand: () => handleExpandGroup(g),
        },
        // NOT draggable: ReactFlow's default nodeDragThreshold is 0, so a
        // draggable node treats ANY pointer movement between mousedown and
        // mouseup as a drag gesture and suppresses onNodeClick entirely --
        // only a perfectly motionless click ever registered. These cards
        // are click-to-expand only (no reason to reposition a collapsed
        // group box), so removing draggable makes every click reliable.
        draggable: false,
      });
    }
    for (const [g, info] of Object.entries(groupInfo)) {
      if (!isGroupExpanded(g)) continue;
      // Always the freshly computed tiling position, EXCEPT for a node the
      // user has explicitly dragged (manuallyPositionedRef, populated by
      // onNodesChange above) -- recomputing every render is what keeps this
      // holistic layout internally consistent as heights settle and other
      // groups expand/collapse around it (see manuallyPositionedRef's own
      // comment for why the previous "lock once measured" approach broke
      // that guarantee). heightForAsset's fallback keeps this from being
      // visually jarring before real heights land -- worst case here is a
      // brief, self-correcting shift, not a permanently wrong position.
      for (const n of info.assets) {
        const resolvedPosition = manuallyPositionedRef.current.has(n.id) ? n.position : (posById[n.id] || n.position);
        outNodes.push({
          ...n,
          position: resolvedPosition,
          data: {
            ...n.data,
            // Attach a per-asset "collapse this group" callback the
            // AssetNode can surface (or a caller can wire up). We also
            // put group_name here so a future group border can bracket
            // these together visually.
            onCollapseGroup: () => handleCollapseGroup(g),
          },
        });
      }
    }

    // Two that feed each other get one line, in the direction most of it goes.
    const drawn = Array.from(seen.entries()).filter(([k, count]) => {
      const [s, t] = k.split('||');
      const back = seen.get(`${t}||${s}`) ?? 0;
      return count > back || (count === back && s < t);
    });
    const outEdges: Edge[] = drawn.map(([k, count]) => {
      const [s, t] = k.split('||');
      return {
        id: `agg__${k}`,
        source: s,
        target: t,
        data: { words: s.startsWith('__group__::') || t.startsWith('__group__::') ? lineWords(s, t, count, seen.get(`${t}||${s}`)) : undefined },
        style: { strokeWidth: 2, stroke: '#6366f1' },
      } as Edge;
    });

    return { nodes: outNodes, edges: outEdges };
  }, [collapseToGroups, expandedGroups, perAssetDisplay, edges, handleExpandGroup, handleCollapseGroup, lazyInfo, showConnections]);

  const baseDisplayNodes = groupedView ? groupedView.nodes : perAssetDisplay;
  const displayEdges = groupedView ? groupedView.edges : edges;

  // Fetch drafts + inject them as synthetic nodes at the top-left so
  // they hover "above" the real graph. Cloud-loc drafts only — sandbox
  // authorings are real files that already show up via subprocess
  // hydration (M3 will merge those into the graph too).
  const { drafts: allDrafts } = useDrafts(currentProject?.id ?? null);
  const { forDraft: previewForDraft } = usePreviews(currentProject && (currentProject as any).is_dagster_plus ? currentProject.id : null);
  const draftNodes: Node[] = React.useMemo(() => {
    if (!allDrafts || allDrafts.length === 0) return [];
    let minX = 0;
    let minY = 0;
    for (const n of baseDisplayNodes) {
      if (typeof n.position?.x === 'number' && n.position.x < minX) minX = n.position.x;
      if (typeof n.position?.y === 'number' && n.position.y < minY) minY = n.position.y;
    }
    return allDrafts.map((d, i) => {
      const preview = previewForDraft(d.deployment_name, d.location_name);
      return {
        id: `draft:${d.id}`,
        type: 'draft',
        position: { x: minX + i * 240, y: minY - 180 },
        data: {
          draft: d,
          previewMode,
          // When the preview for this draft's (deployment, location) is
          // running, the node shows an emerald "PREVIEW LIVE" chip so
          // users see at a glance which drafts have a runtime behind them.
          previewLive: preview?.status === 'ready',
          previewUrl: preview?.webserver_url ?? null,
        },
        draggable: true,
        selectable: true,
      };
    });
  }, [allDrafts, baseDisplayNodes, previewMode, previewForDraft]);

  const displayNodes = draftNodes.length > 0 ? [...baseDisplayNodes, ...draftNodes] : baseDisplayNodes;

  // Hover lineage highlighting -- local + cloud alike, since it's driven
  // purely by whatever edges/nodes are currently on screen (individual
  // assets in expanded mode, group-to-group edges in collapsed mode --
  // BFS over displayEdges works identically either way). Full transitive
  // upstream + downstream, not just direct neighbors, so hovering a
  // source shows everything it ultimately feeds, not just its first hop.
  const [pointedNodeId, setHoveredNodeId] = useState<string | null>(null);
  // A box that is deleted under the pointer never says the pointer left it, and the rest would stay faded.
  const hoveredNodeId = pointedNodeId && displayNodes.some((n) => n.id === pointedNodeId) ? pointedNodeId : null;
  const hoverLineage = React.useMemo(() => {
    if (!hoveredNodeId) return null;
    const outgoing = new Map<string, Edge[]>();
    const incoming = new Map<string, Edge[]>();
    for (const e of displayEdges) {
      if (!outgoing.has(e.source)) outgoing.set(e.source, []);
      outgoing.get(e.source)!.push(e);
      if (!incoming.has(e.target)) incoming.set(e.target, []);
      incoming.get(e.target)!.push(e);
    }
    const nodeIds = new Set<string>([hoveredNodeId]);
    const edgeIds = new Set<string>();
    // Upstream: walk incoming edges backward from the hovered node.
    let frontier = [hoveredNodeId];
    while (frontier.length) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const e of incoming.get(id) ?? []) {
          edgeIds.add(e.id);
          if (!nodeIds.has(e.source)) { nodeIds.add(e.source); next.push(e.source); }
        }
      }
      frontier = next;
    }
    // Downstream: walk outgoing edges forward from the hovered node.
    frontier = [hoveredNodeId];
    while (frontier.length) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const e of outgoing.get(id) ?? []) {
          edgeIds.add(e.id);
          if (!nodeIds.has(e.target)) { nodeIds.add(e.target); next.push(e.target); }
        }
      }
      frontier = next;
    }
    return { nodeIds, edgeIds };
  }, [hoveredNodeId, displayEdges]);

  // What steps use besides data (an agent's tools, any step's connections), drawn over the map. Kept out of `nodes` and `edges`: those are saved, and hold real dependencies.
  const [hoveredUse, setHoveredUse] = useState<string | null>(null);
  const [pickedUse, setPickedUse] = useState<PickedUse | null>(null);
  const closeUse = useCallback(() => setPickedUse(null), []);
  const editUse = (component?: ComponentInstance) => { if (component) onEditComponent?.(component); };
  const used = React.useMemo(() => {
    const boxes = baseDisplayNodes.filter((n) => !n.data?.isGroup).map((n) => ({
      id: n.id, assetKey: String(n.data?.asset_key || n.id), componentId: n.data?.component_id, resources: n.data?.resources, reaches: n.data?.resource_reaches, x: n.position.x, y: n.position.y, width: n.width ?? 240, height: n.height ?? 160,
    }));
    return mapUses(currentProject?.components ?? [], boxes, showConnections);
  }, [baseDisplayNodes, currentProject?.components, showConnections]);
  /** What stays bright while pointing at a step: its lineage, and what it's joined to by a dotted line. */
  const bright = React.useMemo(() => hoverLineage && new Set([
    ...hoverLineage.nodeIds, ...used.lines.filter((l) => l.from === hoveredNodeId || l.to === hoveredNodeId).flatMap((l) => [l.from, l.to]),
  ]), [hoverLineage, used, hoveredNodeId]);

  const styledDisplayNodes = React.useMemo(() => {
    const sized = displayNodes.map((n) => (n.width || !drawnSizes[n.id] ? n : { ...n, ...drawnSizes[n.id] }));
    if (!bright) return sized;
    return sized.map((n) => ({
      ...n,
      style: {
        ...n.style,
        opacity: bright.has(n.id) ? 1 : 0.25,
        transition: 'opacity 150ms ease',
      },
    }));
  }, [displayNodes, bright, drawnSizes]);

  const styledDisplayEdges = React.useMemo(() => {
    if (!hoverLineage) return displayEdges;
    return displayEdges.map((e) => {
      const inLineage = hoverLineage.edgeIds.has(e.id);
      return {
        ...e,
        style: {
          ...e.style,
          opacity: inLineage ? 1 : 0.12,
          strokeWidth: inLineage ? 3 : e.style?.strokeWidth,
          stroke: inLineage ? '#6366f1' : e.style?.stroke,
          transition: 'opacity 150ms ease, stroke-width 150ms ease',
        },
        // A moving dash pattern on the highlighted lineage edges only --
        // reads as a "flash"/flow direction cue without being distracting
        // on the (majority, dimmed) rest of the graph.
        animated: inLineage,
        zIndex: inLineage ? 1 : 0,
      };
    });
  }, [displayEdges, hoverLineage]);

  const uses = React.useMemo(() => {
    const { lists, lines, hasConnections } = used;
    const over = hoveredNodeId && baseDisplayNodes.find((n) => n.id === hoveredNodeId);
    const pointed = hoveredUse ?? (over ? String(over.data?.asset_key || over.id) : null);
    const still = { draggable: false, selectable: false, connectable: false, deletable: false, focusable: false };
    return {
      hasConnections,
      hasTools: lines.length > 0 || lists.some((l) => l.uses.some((u) => u.kind === 'tool')),
      edges: lines.map((line): Edge => ({
        id: line.id, source: line.from, target: line.to, sourceHandle: 'right', targetHandle: 'left', type: 'mapUse', deletable: false, focusable: false,
        style: !hoveredNodeId ? {} : hoveredNodeId === line.from || hoveredNodeId === line.to ? { strokeWidth: 3 } : { opacity: 0.15 },
      })),
      nodes: lists.map((list): Node => ({
        id: list.id, type: 'mapUse', position: { x: list.x, y: list.y }, data: { ...list, pointed, onPoint: setHoveredUse, onPick: onEditComponent && !readOnlyMode ? setPickedUse : undefined, onRest: setPickedUse }, ...drawnSizes[list.id], ...still,
        style: { opacity: !bright || bright.has(list.on) ? 1 : 0.25 },
      })),
    };
  }, [used, bright, hoveredUse, hoveredNodeId, baseDisplayNodes, drawnSizes, onEditComponent, readOnlyMode]);

  return (
    <div ref={canvasRef} className="w-full h-full flex flex-col">
      {/* Slim header row -- filters on the left, actions on the right.
          Graph-only controls (collapse / arrange / show-leaves) hide
          in catalog view. Icon-only buttons on the right side keep the
          horizontal budget under control for wide monitors and small ones.
          When a `ribbonHost` DOM node is supplied by the parent (App
          places one full-width above the sidebar + graph + property
          panel), we portal the ribbon there so its width doesn't shift
          when the property panel opens. */}
      {(() => {
        const inGraph = viewMode === 'graph';
        const ribbonJsx = (
      <div className="flex-shrink-0 bg-white border-b border-gray-200 px-3 py-2 flex items-center justify-between gap-2 flex-wrap gap-y-1.5">
        <div className="flex items-center gap-1.5 flex-1 min-w-0 flex-wrap gap-y-1.5">
          <div className="relative w-44 flex-shrink-0">
            <svg className="w-3.5 h-3.5 text-gray-400 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" />
            </svg>
            <input
              value={assetSearch}
              onChange={(e) => setAssetSearch(e.target.value)}
              placeholder={lazyInfo ? 'Search assets (Enter)...' : advancedView ? 'Search assets...' : 'Search...'}
              title={lazyInfo ? 'This project is loaded group by group: press Enter to search every asset in the Catalog' : undefined}
              onKeyDown={(e) => { if (lazyInfo && e.key === 'Enter') onViewModeChange('catalog'); }}
              className="w-full pl-7 pr-2 py-1 text-xs border border-gray-300 rounded"
            />
          </div>
          {/* Simple mode: group/kind filters and orphaned externals are Dagster ideas; groups show only if there are several. */}
          {(advancedView || allGroups.length > 1) && <select
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value)}
            className="text-xs px-2 py-1 border border-gray-300 rounded bg-white max-w-[140px]"
            title="Filter by asset group"
          >
            <option value="all">All groups</option>
            {allGroups.map((g) => <option key={g} value={g}>{g}</option>)}
          </select>}
          {advancedView && allKinds.length > 0 && (
            <select
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value)}
              className="text-xs px-2 py-1 border border-gray-300 rounded bg-white max-w-[120px]"
              title="Filter by kind (dbt / sql / python / etc.)"
            >
              <option value="all">All kinds</option>
              {allKinds.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          )}
          {allCodeLocations.length > 1 && (
            <select
              value={codeLocationFilter}
              onChange={(e) => setCodeLocationFilter(e.target.value)}
              className="text-xs px-2 py-1 border border-gray-300 rounded bg-white max-w-[140px]"
              title="Filter by code location"
            >
              <option value="all">All code locations</option>
              {allCodeLocations.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
          {viewMode === 'catalog' && allCodeLocations.length > 1 && (
            <GroupByLocationToggle value={groupByLocationPref} onChange={setGroupByLocationPref} />
          )}
          {allTags.length > 0 && (
            <select
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
              className="text-xs px-2 py-1 border border-gray-300 rounded bg-white max-w-[120px]"
              title="Filter by tag"
            >
              <option value="all">All tags</option>
              {allTags.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          )}
          {allOwners.length > 0 && (
            <select
              value={ownerFilter}
              onChange={(e) => setOwnerFilter(e.target.value)}
              className="text-xs px-2 py-1 border border-gray-300 rounded bg-white max-w-[120px]"
              title="Filter by owner"
            >
              <option value="all">All owners</option>
              {allOwners.map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          )}
          <div className="ml-1 flex items-center bg-gray-100 rounded p-0.5">
            {(['graph', 'catalog'] as const).map((v) => (
              <button
                key={v}
                onClick={() => onViewModeChange(v)}
                className={`px-2 py-1 text-xs rounded ${viewMode === v ? 'bg-white text-gray-900 shadow-sm font-medium' : 'text-gray-600'}`}
              >
                {v === 'graph' ? 'Map' : 'Catalog'}
              </button>
            ))}
          </div>
          {inGraph && (
            <select
              value={assetLens}
              onChange={(e) => setAssetLens(e.target.value as AssetLens)}
              className="text-xs px-2 py-1 border border-gray-300 rounded bg-white max-w-[190px]"
              title="Color nodes by"
            >
              {ASSET_LENS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>Color: {o.label}</option>
              ))}
            </select>
          )}
          {/* Rendered (not conditionally mounted) even in Catalog view, just
              hidden via `invisible` — this + the other `inGraph`-gated
              controls below used to mount/unmount between views, which
              changed how many controls fit per row and made the whole
              ribbon jump height/position when switching Graph <-> Catalog.
              Reserving the same layout space in both views keeps the
              ribbon's shape stable regardless of which view is active. */}
          {advancedView && <label
            className={`inline-flex items-center gap-1 text-[11px] text-gray-700 cursor-pointer whitespace-nowrap ${inGraph ? '' : 'invisible pointer-events-none'}`}
            title="By default the lineage graph hides external assets that nothing in this project consumes (usually warehouse-catalog scrapes and orphaned observability nodes). Check to show them too."
          >
            <input
              type="checkbox"
              checked={showAllInGraph}
              onChange={(e) => setShowAllInGraph(e.target.checked)}
              className="w-3 h-3"
              tabIndex={inGraph ? 0 : -1}
            />
            <span>Include orphaned externals</span>
          </label>}
          {/* Clears whichever of the filters above (search/group/kind/this
              checkbox) is active -- kept last so it always reads as "clear
              everything before me" rather than popping up in the middle of
              the row depending on which filter happened to trigger it. */}
          {isFiltering && (
            <button
              onClick={() => {
                setAssetSearch(''); setGroupFilter('all'); setKindFilter('all');
                setCodeLocationFilter('all'); setTagFilter('all'); setOwnerFilter('all');
                setShowAllInGraph(false);
              }}
              className="text-[11px] text-gray-500 hover:text-gray-800 underline decoration-dotted whitespace-nowrap"
            >
              Clear
            </button>
          )}
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          {/* One selected step runs from its side panel; this is for several at once, or the list view (no side panel). */}
          {(selectedAssets.length > 1 || (selectedAssets.length === 1 && !inGraph)) && (
            <>
              <span className="text-xs text-gray-500 mr-1 whitespace-nowrap">
                {selectedAssets.length} selected
              </span>
              {!readOnlyMode && !(currentProject as any)?.is_dagster_plus && pickedSteps.length > 1 && (
                <button type="button" onClick={() => setSavingTemplate(pickedSteps)} title="Use these steps again with other settings, here or in another project" className="flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">
                  <Bookmark className="h-4 w-4" /> Save as a template
                </button>
              )}
              <Term name="materialize" asChild side="bottom">
              <button
                onClick={handleMaterializeSelected}
                disabled={isMaterializing}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Play className="w-4 h-4" />
                <span><Plain text={isMaterializing ? 'Materializing' : 'Materialize'} />{isMaterializing ? '…' : ''}</span>
              </button>
              </Term>
            </>
          )}
          {/* Add data button - only meaningful in Graph view (Catalog is
              read-only) — reserved-space pattern, see the comment on the
              "Include orphaned externals" checkbox above. */}
          <button
            onClick={() => setAddDataOpen(true)}
            tabIndex={inGraph ? 0 : -1}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent ${inGraph ? '' : 'invisible pointer-events-none'}`}
            title={readOnlyMode ? 'Starts a draft. Nothing live changes until you send it.' : 'Connect a database, warehouse, SaaS app, file, or API'}
          >
            <Plus className="w-4 h-4" />
            <span>Add data</span>
          </button>
          {/* Prod / Preview toggle — cloud projects only, and only
              once at least one draft exists (otherwise the button has
              nothing to preview). Flips the visual state of every
              draft node on the canvas. */}
          {inGraph && readOnlyMode && allDrafts.length > 0 && (
            <button
              onClick={() => setPreviewMode(!previewMode)}
              className={`inline-flex items-center gap-1.5 px-2.5 h-8 rounded text-xs font-medium border ${
                previewMode
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100'
                  : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
              }`}
              title={
                previewMode
                  ? 'Currently showing preview state — what the graph would look like after promoting all drafts. Click to return to prod view.'
                  : 'Preview: see what the graph would look like after promoting all drafts.'
              }
            >
              {previewMode ? 'Preview: drafts promoted' : 'Preview drafts'}
            </button>
          )}
          {/* Same reserved-space pattern as the controls above — always
              mounted, hidden via `invisible` in Catalog view so the
              ribbon's shape doesn't change between views. The nested
              collapseToGroups/allGroups.length conditional below is
              unrelated to that (it already caused some width variance
              within Graph view itself before this change, and still can
              — only the Graph/Catalog jump is what this fixes). */}
          <div className={`inline-flex items-center gap-1 ${inGraph ? '' : 'invisible pointer-events-none'}`}>
              {!readOnlyMode && ([['Undo', 'mod+z', history.canUndo, history.undo, Undo2], ['Redo', 'mod+shift+z', history.canRedo, history.redo, Redo2]] as const).map(([name, keys, can, go, Icon]) => (
                <button key={name} type="button" onClick={() => go()} disabled={!can} tabIndex={inGraph ? 0 : -1} title={`${name} (${keyParts(keys, IS_MAC).join(IS_MAC ? '' : '+')})`} aria-label={name}
                  className="inline-flex h-8 w-8 items-center justify-center rounded text-gray-700 hover:bg-gray-100 disabled:text-gray-300 disabled:hover:bg-transparent">
                  <Icon className="h-4 w-4" />
                </button>
              ))}
              <button
                onClick={() => {
                  setCollapseToGroups(!collapseToGroups);
                  // Reset per-group expansion when toggling the global mode
                  // -- otherwise switching back to collapsed would leave
                  // stale expansions the user forgot about.
                  setExpandedGroups(new Set());
                }}
                tabIndex={inGraph ? 0 : -1}
                className={`inline-flex items-center justify-center w-8 h-8 rounded ${
                  collapseToGroups ? 'bg-indigo-100 text-indigo-700 hover:bg-indigo-200' : 'text-gray-700 hover:bg-gray-100'
                }`}
                title={collapseToGroups ? 'Expand groups: show individual assets' : 'Collapse to one card per asset group. Click a card to expand just that group.'}
                aria-label={collapseToGroups ? 'Expand groups' : 'Collapse groups'}
              >
                {collapseToGroups ? <Ungroup className="w-4 h-4" /> : <Group className="w-4 h-4" />}
              </button>
              <button
                onClick={() => {
                  const was = { places: placesNow(), manual: isManualLayout(currentProject?.id) };
                  const arrange = () => { shapeOf.current = null; markManualLayout(currentProject?.id, false); arrangeGroups(); };
                  arrange();
                  history.push({ undo: () => putBack(was.places, was.manual), redo: arrange });
                }}
                tabIndex={inGraph ? 0 : -1}
                className="inline-flex items-center justify-center w-8 h-8 text-gray-700 hover:bg-gray-100 rounded"
                title="Tidy up: lay the map out again"
                aria-label="Tidy up"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z" />
                </svg>
              </button>
              {collapseToGroups && allGroups.length > 0 && (
                <>
                  <button
                    onClick={async () => {
                      // Mounting thousands of asset cards at once is slow on any machine; make it a choice.
                      const assetTotal = nodes.filter((n) => n.data?.node_kind === 'asset').length;
                      if (assetTotal > 3000) {
                        const ok = await confirmDialog(
                          `This project has ${assetTotal.toLocaleString()} assets. Expanding every group renders all of them and can freeze the graph for a long time. Expanding just the groups you need (click a group) is much faster.`,
                          { title: 'Expand all groups?' },
                        );
                        if (!ok) return;
                      }
                      setExpandedGroups(new Set(allGroups));
                    }}
                    disabled={expandedGroups.size === allGroups.length || !!lazyInfo}
                    tabIndex={inGraph ? 0 : -1}
                    className="px-2 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-100 rounded disabled:opacity-40 disabled:hover:bg-transparent whitespace-nowrap"
                    title={lazyInfo ? `This project has ${lazyInfo.total_assets.toLocaleString()} assets and is loaded group by group -- click a group to open it` : 'Expand every group at once'}
                  >
                    Expand all
                  </button>
                  <button
                    onClick={() => {
                      if (lazyRef.current) for (const g of expandedGroups) useProjectStore.getState().unloadLazyGroup(g);
                      setExpandedGroups(new Set());
                    }}
                    disabled={expandedGroups.size === 0}
                    tabIndex={inGraph ? 0 : -1}
                    className="px-2 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-100 rounded disabled:opacity-40 disabled:hover:bg-transparent whitespace-nowrap"
                    title="Collapse every group at once"
                  >
                    Collapse all
                  </button>
                </>
              )}
          </div>
        </div>
      </div>
        );
        return ribbonHost ? createPortal(ribbonJsx, ribbonHost) : ribbonJsx;
      })()}
      {/* Catalog view — searchable/filterable table of the same
          filtered asset set. Uses the filters + search from the
          ribbon so state is shared with the graph view. */}
      {viewMode === 'catalog' && lazyInfo && currentProject && (
        <LazyCatalog
          projectId={currentProject.id}
          groups={lazyInfo.groups.map((g) => g.name)}
          totalAssets={lazyInfo.total_assets}
          initialQuery={assetSearch}
          onOpenAsset={async (row) => {
            // The asset's group must be loaded for the detail view to find it.
            await useProjectStore.getState().loadLazyGroup(row.group_name);
            onNodeSelect(row.id);
            onOpenAssetDetail?.(row.id);
          }}
        />
      )}

      {viewMode === 'catalog' && !lazyInfo && (() => {
        // Catalog shows EVERYTHING (subject only to search/group/kind
        // filters). Connection-scrape assets always land in their own
        // sections at the bottom, never mingled with the primary list.
        // The graph's "external leaves" hiding does not affect the
        // catalog -- users go there specifically to browse the full
        // asset inventory including externals.
        const allAssets = nodes.filter((n) => n.data?.node_kind === 'asset' && matchesUserFilters(n));
        const unsortedPrimaryAssets = allAssets.filter((n) => !n.data?.is_connection);
        const connectionAssets = allAssets.filter((n) => !!n.data?.is_connection);

        const madeAt = (n: Node) => lastMade?.assets[String(n.data?.asset_key)]?.at ?? 0;
        const typeRank = (n: Node): number => {
          if (n.data?.is_connection) return 3;
          if (n.data?.is_external) return 2;
          if (n.data?.is_observable) return 1;
          return isWatchedTable(n.data) ? 1 : 0; // 0: made here
        };
        const sortAssetRows = (rows: Node[]): Node[] => {
          if (!catalogSortColumn) return rows;
          const dir = catalogSortDirection === 'asc' ? 1 : -1;
          const arr = rows.slice();
          arr.sort((a, b) => {
            let cmp = 0;
            switch (catalogSortColumn) {
              case 'asset_key': cmp = String(a.data?.asset_key || '').localeCompare(String(b.data?.asset_key || '')); break;
              case 'group': cmp = String(a.data?.group_name || '').localeCompare(String(b.data?.group_name || '')); break;
              case 'made': cmp = madeAt(a) - madeAt(b); break;
              case 'checks': cmp = ((a.data?.checks || []).length) - ((b.data?.checks || []).length); break;
            }
            return cmp * dir;
          });
          return arr;
        };
        const primaryAssets = sortAssetRows(unsortedPrimaryAssets);
        // Only the columns that say something about at least one of them.
        const columns = {
          owners: allAssets.some((n) => (n.data?.owners || []).length > 0),
          kinds: allAssets.some((n) => shownKinds(n.data?.kinds, !advancedView).length > 0),
          tags: allAssets.some((n) => ownTags((n.data?.tags || []) as string[]).length > 0),
        };
        // No location filter picked and the project actually spans more
        // than one code location -- break the primary table into one
        // section per location instead of one undifferentiated list,
        // matching Automation/Insights/Monitors/Ingestions.
        const groupCatalogByLocation = groupByLocationPref && codeLocationFilter === 'all' && allCodeLocations.length > 1;
        const catalogLocationGroups: Array<{ location: string | null; rows: Node[] }> = groupCatalogByLocation
          ? Array.from(new Set(primaryAssets.map((n) => (n.data?.code_location as string) || 'Unknown location')))
              .sort()
              .map((loc) => ({ location: loc, rows: primaryAssets.filter((n) => ((n.data?.code_location as string) || 'Unknown location') === loc) }))
          : [{ location: null, rows: primaryAssets }];
        // Group connection assets by source (top-level path segment:
        // "Databricks", "GCP_SALESENG", ...).
        const connectionsBySource: Record<string, Node[]> = {};
        for (const n of connectionAssets) {
          const src = (n.data?.connection_source as string) || 'Other';
          (connectionsBySource[src] ||= []).push(n);
        }
        const connectionSources = Object.keys(connectionsBySource).sort();

        const renderTypeBadge = (n: Node) => {
          const isConnection = !!n.data?.is_connection;
          const isExternal = !!n.data?.is_external;
          const isObservable = !!n.data?.is_observable;
          if (isConnection) {
            return <span className="px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-700 font-medium" title="Read from a connection to your warehouse">From a connection</span>;
          }
          if (isExternal) {
            return <span className="px-1.5 py-0.5 rounded bg-gray-100 border border-gray-200 text-gray-500 font-medium" title="Another project makes it. This one only reads it.">Another project</span>;
          }
          if (isObservable) {
            return <span className="px-1.5 py-0.5 rounded bg-blue-50 border border-blue-200 text-blue-700 font-medium" title="Something else makes it, and this project looks at it">Watched here</span>;
          }
          if (isWatchedTable(n.data)) return <span className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-sky-700 font-medium" title="In a database you watch. Nothing in this project makes it.">Watched here</span>;
          return <span className="px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 font-medium whitespace-nowrap" title="A run in this project makes it">Made here</span>;
        };

        const renderRow = (n: Node) => {
          const key = n.data?.asset_key || '';
          const checks = (n.data?.checks || []).length;
          const isExternal = !!n.data?.is_external;
          const isPartitioned = !!n.data?.is_partitioned;
          const owners = (n.data?.owners || []) as string[];
          const made = lastMade?.assets[String(key)];
          return (
            <tr
              key={n.id}
              className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/50 cursor-pointer ${isExternal ? 'opacity-70' : ''}`}
              // Catalog rows open the full-screen detail view directly
              // -- it's the natural affordance for a table row. The
              // graph pane still uses the sidebar for quick-peek.
              onClick={() => { onNodeSelect(n.id); onOpenAssetDetail?.(n.id); }}
            >
              <td className="max-w-[380px] px-4 py-2" title={stepAbout(n.data, !advancedView) || undefined}>
                <span className="flex items-baseline gap-1.5"><span className="truncate text-xs text-gray-900" title={String(key)}>{stepTitle(String(key), n.data?.source_component)}</span>{isPartitioned && <span className="flex-shrink-0 text-[11px] text-gray-500" title="Made in parts, such as one for each day">in parts</span>}{typeRank(n) !== 0 && <span className="flex-shrink-0 text-[10px]">{renderTypeBadge(n)}</span>}</span>
                {stepAbout(n.data, !advancedView) && <span className="block truncate text-[11px] text-gray-500">{stepAbout(n.data, !advancedView).split('\n')[0]}</span>}
              </td>
              <td className="max-w-[180px] truncate px-4 py-2 text-xs text-gray-700" title={n.data?.group_name}>{groupTitle(n.data?.group_name || '') || '—'}</td>
              {columns.kinds && <td className="px-4 py-2"><Few all={shownKinds(n.data?.kinds, !advancedView)} show={2} mono /></td>}
              <td className="whitespace-nowrap px-4 py-2 text-xs text-gray-700" title={made?.at ? new Date(made.at * 1000).toLocaleString() : undefined}>
                {made?.at ? ago(made.at) : lastMade?.ready && typeRank(n) === 0 && !made ? <span className="text-gray-500">Not yet</span> : made ? null : <span className="text-gray-400">—</span>}
                {made && !made.ok && <button type="button" onClick={(e) => { e.stopPropagation(); if (made.run_id) openRun(made.run_id); }} className={`text-red-700 hover:underline ${made.at ? 'ml-1.5' : ''}`}>{made.at ? '· last try failed' : 'Failed'}</button>}
              </td>
              <td className="px-4 py-2 text-xs tabular-nums text-gray-700">{checks > 0 ? checks : <span className="text-gray-400">—</span>}</td>
              {columns.owners && <td className="px-4 py-2"><Few all={owners} show={1} /></td>}
              {columns.tags && <td className="px-4 py-2"><Few all={ownTags((n.data?.tags || []) as string[]).map(tagWords)} show={1} /></td>}
              {!readOnlyMode && <td className="px-2 py-2 text-right whitespace-nowrap">
                {/* Auto coverage per-row shortcut. Hidden when the
                    project is read-only (control-plane view). Enable
                    Cloud Dev to unlock. stopPropagation so the click
                    doesn't also open the detail page. */}
                {!readOnlyMode && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setAutoCoverageAssetKey((n.data?.asset_key as string) || n.id);
                    }}
                    className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
                    title="Suggest a monitoring baseline (freshness / row count / uniqueness / null checks) for this asset"
                  >
                    <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                    </svg>
                    Suggest checks
                  </button>
                )}
              </td>}
            </tr>
          );
        };

        const headerRow = (
          <thead className="bg-gray-50 border-b border-gray-100">
            <tr>
              <SortableTh label="Name" col="asset_key" sortColumn={catalogSortColumn} sortDirection={catalogSortDirection} onSort={toggleCatalogSort} />
              <SortableTh label="Group" col="group" sortColumn={catalogSortColumn} sortDirection={catalogSortDirection} onSort={toggleCatalogSort} />
              {columns.kinds && <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Made with</th>}
              <SortableTh label="Last made" col="made" sortColumn={catalogSortColumn} sortDirection={catalogSortDirection} onSort={toggleCatalogSort} />
              <SortableTh label="Checks" col="checks" sortColumn={catalogSortColumn} sortDirection={catalogSortDirection} onSort={toggleCatalogSort} />
              {columns.owners && <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Owners</th>}
              {columns.tags && <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Tags</th>}
              {!readOnlyMode && <th className="px-2 py-2"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
        );

        return (
          <div className="flex-1 min-h-0 overflow-y-auto bg-gray-50 space-y-4 px-8 pb-6">
            <PageHeader className="pt-6" title="Catalog" about={`Everything this project makes or reads, as a list. ${primaryAssets.length.toLocaleString()} so far.`} />
            <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
              <div className="overflow-x-auto"><table className="w-full text-sm">
                {headerRow}
                <tbody>
                  {(() => {
                    let budget = catalogLimit;
                    return catalogLocationGroups.map((g) => {
                      const rows = g.rows.slice(0, Math.max(0, budget));
                      budget -= rows.length;
                      return { ...g, shown: rows, total: g.rows.length };
                    });
                  })().map((group) => (
                    <React.Fragment key={group.location ?? '__flat__'}>
                      {group.location && (
                        <tr className="bg-gray-50">
                          <td colSpan={8} className="px-4 py-1.5 text-[11px] font-semibold text-gray-600">
                            {group.location} <span className="font-normal text-gray-400">({group.rows.length})</span>
                          </td>
                        </tr>
                      )}
                      {group.shown.map(renderRow)}
                    </React.Fragment>
                  ))}
                  {primaryAssets.length > catalogLimit && (
                    <tr>
                      <td colSpan={8} className="px-4 py-3 text-center text-xs text-gray-600 bg-gray-50">
                        Showing {catalogLimit.toLocaleString()} of {primaryAssets.length.toLocaleString()} assets{' · '}
                        <button className="text-blue-600 hover:underline" onClick={() => setCatalogLimit((n) => n + 500)}>Show 500 more</button>
                        {' · '}
                        <button className="text-blue-600 hover:underline" onClick={() => setCatalogLimit(Number.MAX_SAFE_INTEGER)}>Show all</button>
                        <span className="text-gray-400"> (search or filter to narrow the list)</span>
                      </td>
                    </tr>
                  )}
                  {primaryAssets.length === 0 && (
                    <tr><td colSpan={8} className="px-4 py-8 text-center text-xs text-gray-500 italic">{(currentProject?.graph?.nodes ?? []).length ? 'No assets match the current filters.' : 'No assets yet. An asset is a table, file or other data that a step saves.'}</td></tr>
                  )}
                </tbody>
              </table></div>
            </div>

            {connectionSources.map((src) => (
              <ConnectionSection
                key={src}
                source={src}
                assets={sortAssetRows(connectionsBySource[src])}
                renderRow={renderRow}
                headerRow={headerRow}
              />
            ))}
          </div>
        );
      })()}

      {savingTemplate && <SaveTemplateDialog picked={savingTemplate} onClose={() => setSavingTemplate(null)} />}
      {viewMode === 'graph' && (
      <div ref={mapPane} className="flex-1 min-h-0 relative">
      {nextStep && (
        <AddStepHere x={nextStep.x} y={nextStep.y} title={nextStep.title}
          onClose={() => { setNextStep(null); setMapDrop(null); }}
          onPick={(type) => { setNextStep(null); onDropComponent?.(type); }} />
      )}
      <EmptyProjectGuide
        empty={!isLoading && !!currentProject && nodes.every((n) => isWatchedTable(n.data)) && (currentProject.graph?.nodes ?? []).every((n) => isWatchedTable(n.data))}
        imported={!!currentProject?.is_imported || !!currentProject?.git_repo}
        onAddData={() => { setAddDataQuery(undefined); setAddDataOpen(true); }}
      />
      <ReactFlow
        nodes={uses.nodes.length ? [...styledDisplayNodes, ...uses.nodes] : styledDisplayNodes}
        edges={uses.edges.length ? [...styledDisplayEdges, ...uses.edges] : styledDisplayEdges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onConnectStart={onConnectStart}
        onConnectEnd={onConnectEnd}
        // Our own keys (above) save what they remove. React Flow's only took it off the screen.
        deleteKeyCode={null}
        onNodeClick={(e, node) => { if (node.type !== 'mapUse') onNodeClick(e, node); }}
        onNodeMouseEnter={(_, node) => { if (node.type !== 'mapUse') setHoveredNodeId(node.id); }}
        onNodeMouseLeave={() => setHoveredNodeId(null)}
        // Dragging a box means the user is arranging this project by hand: stop re-arranging it on load.
        onNodeDragStart={onNodeDragStart}
        onNodeDragStop={onNodeDragStop}
        onPaneClick={onPaneClick}
        onSelectionChange={onSelectionChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        isValidConnection={isValidConnection}
        connectionMode={ConnectionMode.Loose}
        fitView
        fitViewOptions={{ maxZoom: 1, padding: 0.08 }}
        defaultEdgeOptions={{
          type: 'default',
        }}
        nodesDraggable={true}
        nodesConnectable={true}
        elementsSelectable={true}
        selectNodesOnDrag={false}
        // Only mount nodes/edges inside the viewport: expanding a 30k-asset graph otherwise mounts ~1M DOM nodes
        onlyRenderVisibleElements
        minZoom={0.05}
        maxZoom={2}
        // A fast double-click on a group header/card (see the local
        // onDoubleClick handlers on those) looked exactly like the whole
        // graph got filtered down to one group — it wasn't a filter at
        // all, it was React Flow's own zoomOnDoubleClick (on by default)
        // zooming the camera in tight on the click point, leaving every
        // other group's nodes real but far outside the viewport. The
        // local per-element `onDoubleClick={stopPropagation}` workarounds
        // don't actually stop this: React Flow's zoom listener is a
        // native addEventListener on the pane, an ancestor DOM node, and
        // native bubbling reaches it before React's own root-delegated
        // synthetic handler ever runs (React 17+ attaches synthetic
        // listeners at the root, not per-element) — so calling
        // stopPropagation() inside the synthetic handler is always too
        // late. Disabling the feature outright is the actual fix.
        zoomOnDoubleClick={false}
      >
        {/* Group bounding boxes:
             - Fully-expanded (collapseToGroups=false): draw boxes for
               every visible group (matches how the un-collapsed view
               has always looked).
             - Mixed collapsed (collapseToGroups=true, some expanded):
               draw boxes only for the expanded groups so their
               individual assets get the same visual grouping as when
               fully expanded. Collapsed groups already have their own
               card and don't need an outer box.
             - Fully collapsed: no boxes -- the cards ARE the groups. */}
        {(!collapseToGroups || expandedGroups.size > 0) && (
          <GroupOverlay
            nodes={displayNodes.filter((n) => !collapseToGroups || expandedGroups.has(mapGroup(n) as string))}
            setNodes={setNodes}
            onCollapseGroup={collapseToGroups ? handleCollapseGroup : handleCollapseGroupFromFlatView}
          />
        )}
        <Background variant={BackgroundVariant.Dots} gap={16} size={1} />
        <KeepSelectedInView />
        <Controls position="top-left" fitViewOptions={{ padding: 0.2, maxZoom: 1 }} onFitView={() => fitView({ padding: 0.08, duration: 0, maxZoom: 1 })} />
        <Panel position="top-left" className="!z-30 !ml-14 flex items-start gap-2">
          {(uses.hasTools || uses.hasConnections) && (
          <div data-map-legend className="flex items-center gap-3 rounded-md border border-gray-200 bg-white/90 px-2 py-1 text-xs text-gray-600">
            {uses.hasTools && <span className="flex items-center gap-1.5"><svg width="24" height="4" aria-hidden><line x1="2" y1="2" x2="22" y2="2" stroke="#7c3aed" strokeWidth="2.5" strokeDasharray="1 6" strokeLinecap="round" /></svg><Wrench className="h-3.5 w-3.5 text-violet-700" aria-hidden /> An agent can use it</span>}
            {uses.hasConnections && (
              <label className="flex cursor-pointer items-center gap-1.5" title="The saved logins (resources) each step uses. A step without one reads a file in the project, or the steps before it.">
                <input type="checkbox" checked={showConnections} onChange={(e) => { setShowConnections(e.target.checked); localStorage.setItem('designer:map-connections', e.target.checked ? '1' : '0'); }} />
                <Plug className="h-3.5 w-3.5 text-teal-700" aria-hidden /> Show connections
              </label>
            )}
          </div>
          )}
          {currentProject && <MapIdeas key={currentProject.id} projectId={currentProject.id} version={currentProject.updated_at} canEdit={!(currentProject as any).is_dagster_plus} onChanged={setCurrentProject} />}
        </Panel>
        <MapOverview />
      </ReactFlow>
      {/* Docked at the bottom of the graph pane (above the I/O panel when
          it's open) so the AI bar never covers input/output previews.
          Suppressed for Dagster+ cloud projects -- they're read-only, so
          the AI bar's "generate / edit / create" prompts have no effect. */}
      {!(currentProject as any).is_dagster_plus && <DagsterAIBar />}
      {pickedUse && currentProject && (
        <MapUseMenu picked={pickedUse} onClose={closeUse} canEdit={(name) => !!definedBy(currentProject.components, name)}
          onEdit={(name) => editUse(definedBy(currentProject.components, name))}
          onChoose={!onEditComponent || readOnlyMode ? undefined : () => {
            editUse(currentProject.components.find((c) => c.id === baseDisplayNodes.find((n) => n.id === pickedUse.on)?.data?.component_id));
            if (pickedUse.use.kind === 'connection') showPicker(pickedUse.use.names);
          }} />
      )}
      </div>
      )}

      {/* Docked I/O preview panel — appears when the user selects an asset
          node and shows compact input/output tables. Buttons in its header
          hand off to the full DataPreviewModal.
          On Dagster+ it shows only the sample the last run recorded, and
          stays away when there is none. */}
      {currentProject && ioPanelAssetKey && (() => {
        // Upstream keys = source data of every edge ending at this node.
        // We match on both node.id and node.data.asset_key because the two
        // can differ for assets whose key has slashes (react-flow ids don't
        // allow slashes so they get normalized).
        const targetIds = new Set(
          nodes
            .filter((n) => n.id === ioPanelAssetKey || n.data?.asset_key === ioPanelAssetKey)
            .map((n) => n.id),
        );
        const upstream = edges
          .filter((e) => targetIds.has(e.target))
          .map((e) => {
            const sourceNode = nodes.find((n) => n.id === e.source);
            return (sourceNode?.data?.asset_key as string) || e.source;
          })
          .filter((k, i, arr) => arr.indexOf(k) === i);
        return (
          <AssetIOPanel
            projectId={currentProject.id}
            selectedAssetKey={ioPanelAssetKey}
            upstreamKeys={upstream}
            onOpenPreview={(assetKey, mode) => {
              setPreviewInitialMode(mode);
              setPreviewAssetKey(assetKey);
            }}
            onOpenLaunchpad={handleOpenLaunchpad}
            onClose={() => setIoPanelAssetKey(null)}
          />
        );
      })()}

      {/* Launchpad for single asset materialization */}
      {currentProject && launchpadAssetKey && (
        <Launchpad
          open={showLaunchpad}
          onOpenChange={setShowLaunchpad}
          projectId={currentProject.id}
          mode="materialize"
          simple
          assetKeys={launchpadAssetKeys}
          onLaunch={handleLaunchpadSubmit}
          defaultConfig={{}}
          configSchema={{}}
        />
      )}

      {/* Data preview — opened automatically by "Run to here" once the
          materialize completes; also opened by the I/O panel's Transform /
          Preview more buttons (with initialMode set accordingly). */}
      {currentProject && previewAssetKey && (
        <DataPreviewModal
          isOpen={!!previewAssetKey}
          onClose={() => {
            setPreviewAssetKey(null);
            setPreviewInitialMode('view');
          }}
          projectId={currentProject.id}
          assetKey={previewAssetKey}
          assetName={previewAssetKey}
          initialMode={previewInitialMode}
          onOpenLaunchpad={handleOpenLaunchpad}
          onTransformerCreated={(updatedProject) => {
            // Response from create-transformer includes the freshly-generated
            // nodes/edges. Sync into the graph store so the new node appears
            // immediately without a manual refresh.
            if (updatedProject?.graph) {
              updateGraph(updatedProject.graph.nodes, updatedProject.graph.edges);
            }
          }}
        />
      )}

      {/* + Add data — curated ingestion picker (Lakeflow-style). Falls
          through to the same setAddingComponentType path the palette
          uses so the config modal opens right after install. */}
      <AddDataDialog
        open={addDataOpen}
        onOpenChange={(o) => { setAddDataOpen(o); if (!o) { setAddDataQuery(undefined); setAddDataPick(undefined); } }}
        initialQuery={addDataQuery}
        pick={addDataPick}
        onSourcePicked={(componentType, prefill) => {
          onAddDataSource?.(componentType, prefill);
        }}
        onCloudSourcePicked={onAddCloudDataSource}
      />

      {/* Auto coverage modal -- opened from the per-row shortcut in
          the catalog. Same component the detail page uses. */}
      {autoCoverageAssetKey && (
        <AutoCoverageModal
          assetKey={autoCoverageAssetKey}
          onClose={() => setAutoCoverageAssetKey(null)}
        />
      )}
    </div>
  );
}

// Catalog subsection for connection-scrape assets, grouped by
// their top-level source (Databricks / GCP_SALESENG / ...). Collapsed
// by default -- these lists can be huge and the user rarely needs
// them; the affordance is there when they do.
function ConnectionSection({
  source,
  assets,
  renderRow,
  headerRow,
}: {
  source: string;
  assets: Node[];
  renderRow: (n: Node) => React.JSX.Element;
  headerRow: React.JSX.Element;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="bg-white border border-amber-200 rounded-lg overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full px-4 py-3 border-b border-amber-100 flex items-center justify-between bg-amber-50/50 hover:bg-amber-50 text-left"
      >
        <div className="flex items-center gap-2">
          <svg className={`w-3 h-3 text-amber-700 transition-transform ${expanded ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          <h2 className="text-sm font-semibold text-amber-900">
            {source} <span className="font-normal text-amber-700">connection</span>
          </h2>
          <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">from your warehouse</span>
        </div>
        <span className="text-xs text-amber-800">
          {assets.length} asset{assets.length === 1 ? '' : 's'}
        </span>
      </button>
      {expanded && (
        <div className="overflow-x-auto"><table className="w-full text-sm">
          {headerRow}
          <tbody>{assets.map(renderRow)}</tbody>
        </table></div>
      )}
    </div>
  );
}

// Component to render group bounding boxes with proper viewport transformation
function GroupOverlay({ nodes, setNodes, onCollapseGroup }: { nodes: Node[]; setNodes: React.Dispatch<React.SetStateAction<Node[]>>; onCollapseGroup: (groupName: string) => void }) {
  const { x, y, zoom } = useViewport();
  // SVG fill/stroke are plain XML attributes, not CSS -- they don't pick up
  // Tailwind's dark: classes or our .dark CSS overrides at all, which is
  // why the group background stayed white/near-white (98% lightness) in
  // dark mode regardless of everything else on the page correctly going
  // dark. Read the theme in JS instead and pick the color explicitly.
  const isDark = useIsDarkMode();

  // Handler to select all nodes in a group when clicking the header
  const handleGroupHeaderClick = useCallback((groupName: string, event: React.MouseEvent) => {
    event.stopPropagation();

    dbg('[GroupOverlay] Group header clicked - selecting nodes in:', groupName);
    dbg('[GroupOverlay] 💡 TIP: After selection, drag any of the selected asset nodes to move the entire group');

    // Select all nodes in this group
    setNodes((nds) =>
      nds.map((node) => {
        const nodeGroupName = mapGroup(node);
        const isAsset = node.data?.node_kind === 'asset';
        const isInGroup = !!nodeGroupName && nodeGroupName === groupName && isAsset;

        dbg('[GroupOverlay] Node:', node.id, '- nodeGroup:', nodeGroupName, '- targetGroup:', groupName, '- isAsset:', isAsset, '- selected:', isInGroup);

        return {
          ...node,
          selected: isInGroup,
        };
      })
    );
  }, [setNodes]);

  // Compute asset groups for visualization
  const assetGroups = nodes.reduce((groups, node) => {
    if (node.data?.node_kind === 'asset' && mapGroup(node)) {
      const groupName = mapGroup(node)!;
      if (!groups[groupName]) {
        groups[groupName] = [];
      }
      groups[groupName].push(node);
    }
    return groups;
  }, {} as Record<string, typeof nodes>);

  // Compute bounding boxes for each group. Uses each node's REAL measured
  // width/height (set by ReactFlow once mounted) rather than a fixed guess
  // -- Dagster+ cloud cards run noticeably wider/taller than local ones
  // (extra kind badges, checks count, integration chips), and a box sized
  // for local cards doesn't reach far enough around a cloud card, letting
  // the NEXT group's box start close enough to visually collide with it
  // even though the underlying node positions themselves don't overlap.
  const groupBounds = Object.entries(assetGroups)
    .filter(([_, groupNodes]) => groupNodes.length > 0)
    .map(([groupName, groupNodes]) => {
      const positions = groupNodes.map((n) => ({
        x: n.position.x,
        y: n.position.y,
        width: typeof n.width === 'number' && n.width > 0 ? n.width : 280,
        height: typeof n.height === 'number' && n.height > 0 ? n.height : 160,
      }));

      const minX = Math.min(...positions.map((p) => p.x)) - PAD_X;
      const minY = Math.min(...positions.map((p) => p.y)) - PAD_TOP;
      const maxX = Math.max(...positions.map((p) => p.x + p.width)) + PAD_X;
      const maxY = Math.max(...positions.map((p) => p.y + p.height)) + PAD_BOTTOM;

      // Same rule as the collapsed card: only worth showing when the
      // group's assets actually span more than one code location.
      const codeLocationSet = new Set<string>();
      for (const n of groupNodes) {
        if (n.data?.code_location) codeLocationSet.add(n.data.code_location);
      }

      return {
        groupName,
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
        codeLocations: codeLocationSet.size > 1 ? Array.from(codeLocationSet) : [],
      };
    });

  if (groupBounds.length === 0) return null;

  // Check which groups have selected nodes
  const groupsWithSelection = new Set(
    nodes.filter((n) => n.selected && n.data?.node_kind === 'asset' && mapGroup(n))
      .map((n) => mapGroup(n))
  );

  // One group called "default" is no grouping at all: an outline labelled DEFAULT around every box just adds noise.
  const groupNames = Object.keys(assetGroups);
  if (groupNames.length === 1 && groupNames[0] === 'default') return null;

  return (
    <>
      {/* Background SVG for group boxes */}
      <svg
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          height: '100%',
          pointerEvents: 'none',
          zIndex: 0,
        }}
      >
        <g transform={`translate(${x}, ${y}) scale(${zoom})`}>
          {groupBounds.map((bound) => {
            const isGroupSelected = groupsWithSelection.has(bound.groupName);

            return (
              <g key={bound.groupName}>
                {/* Background rectangle */}
                <rect
                  x={bound.x}
                  y={bound.y}
                  width={bound.width}
                  height={bound.height}
                  fill={
                    isDark
                      ? isGroupSelected ? 'hsl(246, 45%, 18%)' : 'hsl(246, 40%, 13%)'
                      : isGroupSelected ? 'hsl(246, 68%, 96%)' : 'hsl(246, 68%, 98%)'
                  }
                  stroke={
                    isDark
                      ? isGroupSelected ? 'hsl(246, 68%, 65%)' : 'hsl(246, 40%, 30%)'
                      : isGroupSelected ? 'hsl(246, 68%, 56%)' : 'hsl(246, 60%, 80%)'
                  }
                  strokeWidth={1.5 / zoom}
                  rx="6"
                  style={{ pointerEvents: 'none' }}
                />
              </g>
            );
          })}
        </g>
      </svg>

      {/* Clickable HTML header bars */}
      {groupBounds.map((bound) => {
        const isGroupSelected = groupsWithSelection.has(bound.groupName);
        // The outline scales with zoom, so the header must too: at a fixed 30px it grew past the 80 units of room
        // the outline leaves on top when zoomed out (covering the boxes' own headers) and floated in a big gap when
        // zoomed in. Capped so it doesn't get huge; the label hides once it would be too small to read.
        const hs = Math.min(zoom, 1.2);
        // Zoomed out it takes more of that room, because the names are what is left to go by then.
        const handleHeight = Math.max(6, 30 * hs, Math.min(17, PAD_TOP * 0.75 * zoom));
        const showLabel = handleHeight >= 11;
        const showButton = hs >= 0.45;

        // Convert flow coordinates to screen coordinates
        const screenX = bound.x * zoom + x;
        const screenY = bound.y * zoom + y;
        const screenWidth = bound.width * zoom;

        return (
          <div
            key={`header-${bound.groupName}`}
            style={{
              position: 'absolute',
              left: `${screenX}px`,
              top: `${screenY}px`,
              width: `${screenWidth}px`,
              height: `${handleHeight}px`,
              background: isGroupSelected ? 'hsl(246, 68%, 56%)' : 'hsl(246, 68%, 56%, 0.85)',
              border: '1px solid hsl(246, 60%, 41%)',
              borderRadius: '6px 6px 0 0',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingLeft: `${10 * hs}px`,
              paddingRight: `${4 * hs}px`,
              color: 'white',
              fontSize: `${Math.max(11 * hs, Math.min(11, handleHeight * 0.65))}px`,
              fontWeight: '600',
              letterSpacing: '0.02em',
              textTransform: 'uppercase',
              userSelect: 'none',
              zIndex: 10,
              pointerEvents: 'auto',
            }}
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              dbg('[GroupOverlay] Group header clicked!', bound.groupName);
              handleGroupHeaderClick(bound.groupName, e);
            }}
            // A fast double-click here only stops the *mousedown* above
            // from reaching React Flow -- the resulting native `dblclick`
            // event is a separate event that still bubbles up to React
            // Flow's own zoomOnDoubleClick (on by default, never disabled
            // for this canvas), which zooms way in centered on the click
            // point. Every other group is still there, just now far
            // outside the viewport -- looks exactly like everything else
            // got hidden/filtered, but it's a camera jump, not a filter.
            onDoubleClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, overflow: 'hidden', visibility: showLabel ? 'visible' : 'hidden' }}>
              <span className="truncate">{groupTitle(bound.groupName)}</span>
              {bound.codeLocations.length > 0 && (
                // Inline (not a second line) so the header bar's existing
                // height -- and the -80px top padding the bounding box above
                // already reserves for it -- doesn't need to change per group.
                <span
                  className="truncate"
                  style={{ marginLeft: '8px', fontWeight: 400, textTransform: 'none', opacity: 0.85 }}
                  title={bound.codeLocations.join(', ')}
                >
                  · {bound.codeLocations.join(', ')}
                </span>
              )}
            </div>
            {showButton && (
              <button
                type="button"
                onMouseDown={(e) => {
                  // Stop this reaching the header's own onMouseDown (which
                  // selects the group's nodes instead) and reaching React
                  // Flow's pane behind it.
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onCollapseGroup(bound.groupName);
                }}
                title={`Collapse ${bound.groupName} to a group card`}
                aria-label={`Collapse ${bound.groupName}`}
                style={{
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: `${22 * hs}px`,
                  height: `${22 * hs}px`,
                  marginLeft: `${8 * hs}px`,
                  borderRadius: '4px',
                  border: 'none',
                  background: 'rgba(255, 255, 255, 0.15)',
                  color: 'white',
                  cursor: 'pointer',
                  fontSize: `${14 * hs}px`,
                  lineHeight: 1,
                  textTransform: 'none',
                  letterSpacing: 'normal',
                  fontWeight: 700,
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(255, 255, 255, 0.3)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'rgba(255, 255, 255, 0.15)'; }}
              >
                −
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

function getCategoryFromType(type: string): string {
  if (type === 'dagster.PythonScriptComponent') return 'primitives';
  if (type === 'dagster.TemplatedSqlComponent') return 'primitives';
  // Check for dbt components (not duckdb - use word boundary)
  if (/\bdbt[_\.]|^dbt/i.test(type)) return 'dbt';
  if (type.includes('fivetran')) return 'fivetran';
  if (type.includes('sling')) return 'sling';
  if (type.includes('dlt')) return 'dlt';
  return 'custom';
}

function getIconForCategory(type: string): string {
  // Handle Dagster built-in components first
  if (type === 'dagster.PythonScriptComponent') return 'code';
  if (type === 'dagster.TemplatedSqlComponent') return 'database';

  // Handle other component types by category
  const category = getCategoryFromType(type);
  const iconMap: Record<string, string> = {
    dbt: 'database',
    fivetran: 'sync',
    sling: 'arrow-right',
    dlt: 'download',
  };
  return iconMap[category] || 'cube';
}

// Wrapper component to provide ReactFlow context
export function GraphEditor(props: GraphEditorProps) {
  return (
    <ReactFlowProvider>
      <GraphEditorInner {...props} />
    </ReactFlowProvider>
  );
}
