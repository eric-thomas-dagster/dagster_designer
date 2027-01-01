import { runLive } from '@/lib/liveRun';
import { leftOutNote, rangesOf, stepsForPart, stepsForParts } from '@/lib/partRun';
import { trackRun, useIsRunning } from '@/lib/runningAssets';
import { deleteStep } from '@/lib/stepEdits';
import { materializeFailure } from '@/lib/materializeError';
import { stepAbout, stepTitle, withoutSql } from '@/lib/stepTitle';
import { useState, useEffect, useMemo, useRef, Suspense } from 'react';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { useQuery } from '@tanstack/react-query';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useProjectStore } from '@/hooks/useProject';
import { useComponent } from '@/hooks/useComponentRegistry';
import { X, Save, Settings, Play, Trash2, Plus, Wand2, Database, Search, Package, ChevronDown, FileCode, Calendar, Table, Clock, Radar, CheckCircle, Timer, ShieldCheck, Globe } from 'lucide-react';
import { askWhatGoesIn } from './AgentRun';
import { Launchpad } from './Launchpad';
import { PartitionBackfill } from './PartitionBackfill';
import { PartitionConfig } from './PartitionConfig';
import { Plain } from './Term';
import { lazyComponent } from '../lib/lazyComponent';
// Loaded the first time it is shown, not at startup.
const DataPreviewModal = lazyComponent(() => import('./DataPreviewModal'), 'DataPreviewModal');
import { notify, confirmDialog, promptDialog } from './Notifications';
import { downstreamAssetLabels, summarizeNames } from '@/lib/dependents';
import { assetsApi, pipelinesApi, projectsApi, primitivesApi, partitionsApi, API_BASE, SANDBOX_LOCATION_NAME, type BackfillRequest } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { ScheduleNote } from './ScheduleNote';
import { StepSettings } from './StepSettings';
import { InlineAttributesForm, MAX_INLINE_SETTINGS, inlineSettingCount } from './InlineAttributesForm';
import { pickSpecializedSidebar } from './SpecializedSidebar';
import { AddDbtModelDialog } from './AddDbtModelDialog';
import { GitCommitDialog } from './GitCommitDialog';
import { ColumnLineageOverlay } from './ColumnLineageOverlay';
import { ShareAppDialog } from './ShareAppDialog';
import { dbg } from '@/lib/debug';
import { readable } from '@/lib/agentFlow';
import { changeStep } from '@/lib/changeStep';
import { extractComponentId } from '@/lib/componentId';
import { JobTasks } from './JobTasks';
import { isPipelineComponentType, openRecipeEditor, stepOfAsset } from '@/lib/recipeEditor';
import { usePipelineEditable } from '@/lib/usePipelineEditable';

// Icon mapping for component icons
const iconMap: Record<string, any> = {
  'Wand2': Wand2,
  'Database': Database,
  'Search': Search,
  'Package': Package,
};

// Helper to check if a component is a dbt component (including custom dbt components)
const isDbtComponentType = (componentType: string | undefined): boolean => {
  if (!componentType) return false;
  // Check for standard dbt component
  if (componentType === 'dagster_dbt.DbtProjectComponent') return true;
  // Check for custom dbt components (matches by class name, not full module path)
  if (componentType.includes('DbtProjectWithTranslatorComponent')) return true;
  if (componentType.includes('DbtProjectComponent')) return true;
  // Also check the generic component catalog type
  if (componentType === 'dagster_designer_components.DbtProjectWithTranslatorComponent') return true;
  return false;
};

// Parses "key=value, key2=value2" into a tags dict -- same convention as
// ComponentConfigModal's Common fields tags input. Blank/malformed entries
// (no "=") are skipped rather than erroring, since this is a plain text
// field, not a validated form.
function parseTagsInput(s: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const part of s.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || !trimmed.includes('=')) continue;
    const [k, ...rest] = trimmed.split('=');
    const key = k.trim();
    if (key) tags[key] = rest.join('=').trim();
  }
  return tags;
}

interface ComponentTemplate {
  id: string;
  name: string;
  category: string;
  supports_partitions?: boolean;
  supported_partition_types?: string[];
}

interface TemplateManifest {
  components: ComponentTemplate[];
}

interface PropertyPanelProps {
  nodeId: string;
  onConfigureComponent?: (component: ComponentInstance) => void;
  onOpenFile?: (filePath: string) => void;
  onNewPrimitiveForAsset?: (category: 'schedule' | 'job' | 'sensor' | 'asset_check' | 'freshness_policy', assetKey: string) => void;
  /** Opens the full-screen AssetDetailPage overlay for this node. */
  onOpenDetail?: (nodeId: string, tab?: 'partitions') => void;
  /** Jumps to this check's row in the Monitors tab (status/history), as an
   * alternative to opening its source code. */
  onOpenMonitor?: (assetKey: string, checkName: string) => void;
  /** Saves a step's settings, checking the project still loads. */
  onSaveComponent?: (component: ComponentInstance) => Promise<void>;
}

// Collapsible wrapper for the freshness policy section — collapsed by default
// unless the asset already has one configured. Keeps the panel short when no
// policy is set (users add via the "+ Add" dropdown or by expanding this).
function FreshnessPolicySection({ isConfigured, children }: { isConfigured: boolean; children: React.ReactNode }) {
  const { simple } = useSimpleMode();
  const [open, setOpen] = useState(isConfigured);
  return (
    <div className="border-t border-gray-200 pt-4 mt-4">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between text-left"
      >
        <span className="text-sm font-medium text-gray-700 flex items-center gap-2">
          {simple ? 'Late-data rule' : 'Freshness Policy'}
          {!isConfigured && <span className="text-xs text-gray-400 font-normal">None</span>}
        </span>
        <ChevronDown className={`w-4 h-4 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div className="mt-3">{children}</div>}
    </div>
  );
}

type UnsavedDetails = {
  editableMetadata: { description: string; group_name: string; owners: string[]; tags: string };
  lineageDeps: string[];
  initialLineageDeps: string[];
};
/** Details typed for a step and not saved yet, by project and step. */
const unsavedDetails = new Map<string, UnsavedDetails>();

export function PropertyPanel({ nodeId, onConfigureComponent, onOpenFile, onNewPrimitiveForAsset, onOpenDetail, onOpenMonitor, onSaveComponent }: PropertyPanelProps) {
  // Simple mode: name and description up front, the Dagster details (key, group, owners, tags...) folded away.
  const { simple, advanced } = useSimpleMode();
  const { currentProject, updateGraph, loadProject } = useProjectStore();
  const node = currentProject?.graph.nodes.find((n) => n.id === nodeId);

  // Fetch component templates manifest to check partition support
  // IMPORTANT: All hooks must be called before any conditional returns
  const { data: manifest } = useQuery({
    queryKey: ['community-templates-manifest'],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/templates/manifest`);
      if (!response.ok) {
        throw new Error('Failed to fetch manifest');
      }
      return response.json() as Promise<TemplateManifest>;
    },
    staleTime: Infinity, // Never refetch automatically
    gcTime: Infinity, // Keep in cache forever (formerly cacheTime)
  });

  // Fetch existing schedules + jobs for the "Add to existing" dropdown section.
  const { data: existingPrimitives, refetch: refetchExistingPrimitives } = useQuery({
    queryKey: ['primitives-list-for-panel', currentProject?.id],
    queryFn: () =>
      currentProject
        ? primitivesApi.listAll(currentProject.id)
        : Promise.reject('No project'),
    enabled: !!currentProject,
    // refetchExistingPrimitives() (below) always forces a fresh fetch --
    // this only stops the redundant automatic refetch on every remount.
    staleTime: 60_000,
  });

  const attachAssetToExisting = async (
    category: 'schedule' | 'job',
    primitiveName: string,
    assetKey: string,
  ) => {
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
      const data = await res.json();
      if (!res.ok) {
        notify.error(data.detail || `Failed to add to ${category}`);
        return;
      }
      if (data.updated) {
        // Attaching an asset to a schedule/job can still break the whole
        // project (Dagster's definitions load is all-or-nothing) -- e.g.
        // the attached asset turns out to be partitioned differently than
        // the schedule expects. Validate and undo via the mirrored
        // detach-asset endpoint if so, same pattern applyGeniePicks uses
        // for a newly-added component.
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
          return;
        }
        notify.success(`Added "${assetKey}" to ${category} "${primitiveName}".`);
      } else {
        notify.info(data.message || `Already in ${category}.`);
      }
      refetchExistingPrimitives();
      // Reload project so the graph badges refresh.
      loadProject(currentProject.id);
    } catch (e) {
      console.error(`[PropertyPanel] attach-asset failed:`, e);
      notify.error(`Failed to add to ${category}. See console for details.`);
    }
  };


  // NOTE: do NOT early-return here. There's a "!node" early return further
  // down, but it's after ALL hooks. Returning here would skip the useState /
  // useEffect / useMemo calls below, breaking React's hooks-order rule and
  // producing the "Rendered fewer hooks than expected" crash (blank screen)
  // whenever the selected node vanishes between renders (typical after a
  // Delete Component Instance + project reload).

  // Handle both backend structure (node_kind at top level) and React Flow structure (node_kind in data)
  const nodeKind = (node as any)?.node_kind || node?.data?.node_kind;
  // A graph saved before the backend linked steps on Windows only has the file: its folder is the component's id.
  const sourceComponentId = (node as any)?.source_component || node?.data?.source_component
    || /[\\/]defs[\\/]([^\\/]+)[\\/]defs\.ya?ml/.exec(String(node?.data?.source ?? ''))?.[1];
  const isAssetNode = nodeKind === 'asset';

  // Check if current component supports partitions (memoized for performance)
  const componentType = node?.data.component_type;
  const componentSupportsPartitions = useMemo(() => {
    if (!componentType || !manifest) return false;

    // Extract component ID from component_type
    // Format: "project_name.components.component_id.ComponentClass"
    // We want the second-to-last part (component_id)
    const parts = componentType.split('.');
    const componentId = parts.length > 1 ? parts[parts.length - 2] : null;

    if (!componentId) return false;

    // Find component in manifest
    const template = manifest.components.find(c => c.id === componentId);
    return template?.supports_partitions === true;
  }, [componentType, manifest]);

  // Get supported partition types for the component
  const supportedPartitionTypes = useMemo(() => {
    if (!componentType || !manifest?.components) return undefined;

    // Extract component ID from component_type
    const parts = componentType.split('.');
    const componentId = parts.length > 1 ? parts[parts.length - 2] : null;

    if (!componentId) return undefined;

    // Find component in manifest and return supported_partition_types
    const template = manifest.components.find(c => c.id === componentId);
    return template?.supported_partition_types;
  }, [componentType, manifest]);

  // Handle both regular components and community components
  const [sourceComponent, setSourceComponent] = useState<ComponentInstance | null>(null);
  const [, setLoadingCommunityComponent] = useState(false);

  // Load source component (regular or community)
  useEffect(() => {
    if (!isAssetNode || !sourceComponentId) {
      setSourceComponent(null);
      return;
    }

    // First try to find component in project.components (works for both regular and community)
    // Community components have the 'community_' prefix stripped from their ID in the components list
    const componentId = sourceComponentId.startsWith('community_')
      ? sourceComponentId.replace('community_', '')
      : sourceComponentId;

    const instanceId = (node as any)?.data?.component_id;
    const comp = currentProject?.components.find((c) => c.id === componentId || (!!instanceId && c.id === instanceId));

    if (comp) {
      // Found in components list - use it directly (has correct label)
      setSourceComponent(comp);
      setLoadingCommunityComponent(false);
    } else if (sourceComponentId.includes('.components.')) {
      // Handle case where source_component is a full component type
      // e.g., "project_name.components.dataframe_transformer.DataFrameTransformerComponent"
      // Extract component name from type and use asset's component data
      const parts = sourceComponentId.split('.');
      const componentIdx = parts.indexOf('components');
      const componentName = componentIdx >= 0 && componentIdx + 1 < parts.length
        ? parts[componentIdx + 1]
        : parts[parts.length - 1] || 'Component';
      const displayName = componentName.replace(/_/g, ' ').replace(/\b\w/g, (l: string) => l.toUpperCase());

      // Create a component instance from the asset's component data
      const assetComponentId = (node as any)?.data?.component_id || node?.id;
      setSourceComponent({
        id: assetComponentId,
        component_type: sourceComponentId,
        label: displayName,
        attributes: (node as any)?.data?.component_attributes || {},
        is_asset_factory: false,
      });
      setLoadingCommunityComponent(false);
    } else if (sourceComponentId.startsWith('community_')) {
      // Community component not in list - load from backend as fallback
      const componentName = sourceComponentId.replace('community_', '');
      setLoadingCommunityComponent(true);

      fetch(`${API_BASE}/projects/${currentProject?.id}/community-component/${componentName}`)
        .then(res => res.json())
        .then(data => {
          setSourceComponent({
            id: sourceComponentId,
            component_type: data.component_type,
            label: data.display_name || componentName.replace(/_/g, ' ').replace(/\b\w/g, (l: string) => l.toUpperCase()),
            attributes: data.attributes || {},
            is_asset_factory: false,
          });
        })
        .catch(err => {
          console.error(`[PropertyPanel] Failed to load community component ${componentName}:`, err);
          setSourceComponent(null);
        })
        .finally(() => {
          setLoadingCommunityComponent(false);
        });
    } else if ((node as any)?.data?.component_id && ((node as any)?.data?.component_type || sourceComponentId)) {
      // A component instance that exists on disk (defs/<id>/defs.yaml) but isn't in project.components --
      // e.g. an asset made by the transformer builder, whose type path is `dagster_community_components.X`
      // (no ".components." segment). Without this the panel had NO source component, so it offered neither
      // "Configure" nor "Delete Component Instance" for these assets.
      const assetComponentId = (node as any).data.component_id;
      const type = (node as any).data.component_type || sourceComponentId;
      const displayName = (type.split('.').pop() || 'Component').replace(/Component$/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
      setSourceComponent({
        id: assetComponentId,
        component_type: type,
        label: displayName,
        attributes: (node as any).data.component_attributes || {},
        is_asset_factory: false,
      });
      setLoadingCommunityComponent(false);
    } else {
      setSourceComponent(null);
      setLoadingCommunityComponent(false);
    }
  }, [isAssetNode, sourceComponentId, currentProject?.id, currentProject?.components, nodeId]);

  // Passing currentProject.id lets the backend fall back to asking the
  // project's own `dg` CLI for a schema (dg utils inspect-component) when
  // the type isn't one of Designer's built-in components -- covers
  // project-local custom components and subclasses, not just Designer's
  // own registry.
  const { data: componentSchema } = useComponent(node?.data.component_type || '', currentProject?.id);
  // Schema for the SOURCE component (asset was generated by this component).
  // Passing an empty string keeps the hook stable when there's no source.
  const { data: sourceComponentSchema, isError: sourceComponentSchemaError } = useComponent(sourceComponent?.component_type || '', currentProject?.id);

  // A project-local custom component class (e.g. orchestration_poc.
  // components.DatabricksNotebookComponent) has no schema Designer can
  // introspect -- that lives in the project's OWN venv, not Designer's own
  // (see the 404 on GET /components/{type} for one of these). The
  // "Advanced" button used to always open ComponentConfigModal regardless,
  // which then had no schema to build a form from and rendered nothing
  // useful -- clicking it looked like it just didn't work. Since we
  // already know exactly which defs.yaml this component's instance lives
  // in (the asset's own `source` field, e.g. "src/.../defs/foo/
  // defs.yaml:12"), fall back to opening that file in Designer's own code
  // editor instead of a form we can't build -- onOpenFile (already used a
  // few lines below for the plain "Source Code" link) takes the raw
  // source string, `:line` suffix and all.
  const sourceComponentDefsYamlPath = useMemo(() => {
    const source = (node?.data?.source as string | undefined)?.replace(/\\/g, '/');
    if (!source || !source.includes('/defs/')) return null;
    if (!source.includes('defs.yaml') && !source.includes('defs.yml')) return null;
    return source;
  }, [node?.data?.source]);

  const handleOpenAdvanced = () => {
    if (!sourceComponent) return;
    if (sourceComponentSchemaError && sourceComponentDefsYamlPath) {
      if (!onOpenFile) return;
      onOpenFile(sourceComponentDefsYamlPath);
      return;
    }
    onConfigureComponent?.(sourceComponent);
  };

  // Draft attribute state for inline editing on the sourceComponent. Seeded
  // from the current component's attributes when it loads; changes stay
  // local until the user hits "Save changes" so we don't autosave every
  // keystroke.
  const [inlineAttrs, setInlineAttrs] = useState<Record<string, any>>({});
  const [inlineDirty, setInlineDirty] = useState(false);
  const [savingInline, setSavingInline] = useState(false);

  // By content: the project is reloaded while someone is typing, and that must not undo what they typed.
  const savedAttrs = JSON.stringify(sourceComponent?.attributes || {});
  useEffect(() => {
    setInlineAttrs(JSON.parse(savedAttrs));
    setInlineDirty(false);
  }, [sourceComponent?.id, savedAttrs]);

  // Cache of {asset_key: {columns, dtypes}} — powers column-picker
  // widgets in the inline form. Populated lazily on any successful
  // preview; we fetch on mount and after materializes elsewhere.
  const [knownSchemas, setKnownSchemas] = useState<Record<string, { columns: string[]; dtypes: Record<string, string> }>>({});
  useEffect(() => {
    if (!currentProject) return;
    let cancelled = false;
    assetsApi.knownSchemas(currentProject.id).then((s) => {
      if (!cancelled) setKnownSchemas(s || {});
    }).catch(() => { /* empty is fine */ });
    return () => { cancelled = true; };
  }, [currentProject?.id, nodeId]);

  const [, setFormData] = useState<Record<string, any>>({});
  const [, setLabel] = useState('');
  const [, setTranslation] = useState<Record<string, any>>({});
  // Only this step: another one can be run while the first is still going.
  const isMaterializing = useIsRunning(currentProject?.id, (currentProject?.graph.nodes.find((n) => n.id === nodeId)?.data as any)?.asset_key || nodeId || '');
  const editKey = `${currentProject?.id} ${nodeId}`;
  const editKeyRef = useRef(editKey);
  editKeyRef.current = editKey;
  const [savingFor, setSavingFor] = useState<string | null>(null);
  const isSaving = savingFor === editKey;
  const [materializeResult, setMaterializeResult] = useState<{ of: string | null; success: boolean; message: string } | null>(null);
  const [startingJob, setStartingJob] = useState(false);
  const [saveResult, setSaveResult] = useState<{ success: boolean; message: string } | null>(null);
  const [showMaterializeMenu, setShowMaterializeMenu] = useState(false);
  const [showLaunchpad, setShowLaunchpad] = useState(false);
  const [simpleLaunchpad, setSimpleLaunchpad] = useState(false);
  // Stable array reference for Launchpad's assetKeys prop -- see the
  // identical fix in GraphEditor.tsx for why an inline [assetKey] literal
  // here breaks the picker: Launchpad's own partition-fetch effect depends
  // on this array by reference, and a fresh one on every render restarts
  // that fetch before it can ever finish long enough to render the picker.
  const launchpadAssetKeys = useMemo(
    () => [node?.data.asset_key || node?.id || ''],
    [node?.data.asset_key, node?.id],
  );
  const [showBackfillModal, setShowBackfillModal] = useState(false);
  const [showAddDbtModel, setShowAddDbtModel] = useState(false);
  const [showGitCommit, setShowGitCommit] = useState(false);
  const [showColumnLineage, setShowColumnLineage] = useState(false);
  const [sharing, setSharing] = useState<string | null>(null);
  const [showDataPreview, setShowDataPreview] = useState(false);
  const [isPartitioned, setIsPartitioned] = useState(false);

  // Compute asset key for API calls
  const assetKey = node?.data?.asset_key || node?.id || '';
  const [, setCheckingPartitions] = useState(false);
  const [assetConfigSchema, setAssetConfigSchema] = useState<any>(null);
  const [assetDefaultConfig, setAssetDefaultConfig] = useState<any>(null);
  const [editableMetadata, setEditableMetadata] = useState({
    description: '',
    group_name: '',
    owners: [] as string[],
    tags: '', // comma-separated key=value pairs, same convention as ComponentConfigModal's Common fields
  });
  const [hasEdited, setHasEdited] = useState(false);
  // Custom-lineage-backed "Dependencies", same mechanism as
  // ComponentConfigModal's -- PropertyPanel operates per-ASSET-node (not
  // per-component-instance), so unlike that modal this needs no
  // is_asset_factory gating: every node here already names exactly one
  // real asset.
  const [lineageDeps, setLineageDeps] = useState<string[]>([]);
  const [initialLineageDeps, setInitialLineageDeps] = useState<string[]>([]);
  // The panel stays while another step is picked. What was typed for this one is kept for it, never shown on (or saved to) the next.
  const typed = useRef<UnsavedDetails | null>(null);
  typed.current = hasEdited ? { editableMetadata, lineageDeps, initialLineageDeps } : null;
  useEffect(() => {
    const kept = unsavedDetails.get(editKey);
    setSaveResult(null);
    if (kept) {
      setEditableMetadata(kept.editableMetadata);
      setLineageDeps(kept.lineageDeps);
      setInitialLineageDeps(kept.initialLineageDeps);
    }
    setHasEdited(!!kept);
    return () => { if (typed.current) unsavedDetails.set(editKey, typed.current); };
  }, [editKey]);
  useEffect(() => {
    // Only reset form when switching to a different node (nodeId changes)
    // Don't reset while user is editing or saving
    if (node && !hasEdited && !isSaving && !unsavedDetails.has(editKey)) {
      setFormData(node.data.attributes || {});
      setLabel(node.data.label || '');
      setTranslation(node.data.translation || {});

      // Initialize editable metadata for assets. Prefer a saved
      // asset_field_overrides entry (the real, persisted source for a
      // non-dbt asset now) over node.data, which previously was the ONLY
      // thing the non-dbt save path touched -- confirmed that was purely
      // cosmetic, never affecting the real Dagster asset.
      if (isAssetNode) {
        const existingAssetKey = node.data.asset_key || node.id;
        const overrides = (currentProject?.asset_field_overrides || {})[existingAssetKey];
        setEditableMetadata({
          // A text that comes with the component isn't about this step, and saving would have made it the person's own.
          description: overrides?.description || (node.data.kinds?.includes('dbt') ? withoutSql(node.data.description || '') : stepAbout(node.data) === (node.data.description || '') ? node.data.description : '') || '',
          group_name: overrides?.group_name || node.data.group_name || '',
          owners: overrides?.owners || node.data.owners || [],
          tags: Object.entries(overrides?.tags || {}).map(([k, v]) => `${k}=${v}`).join(', '),
        });

        const existingDeps = (currentProject?.custom_lineage || [])
          .filter((e: any) => e.target === existingAssetKey)
          .map((e: any) => e.source);
        setLineageDeps(existingDeps);
        setInitialLineageDeps(existingDeps);
      }
    }
  }, [nodeId, node, isAssetNode, hasEdited, isSaving, currentProject, editKey]);

  // Check if asset is partitioned
  useEffect(() => {
    if (isAssetNode && currentProject && node) {
      const assetKey = node.data.asset_key || node.id;
      setCheckingPartitions(true);
      setIsPartitioned(false);

      partitionsApi
        .getPartitionInfo(currentProject.id, assetKey)
        .then((response) => {
          setIsPartitioned(response.is_partitioned);
        })
        .catch((err) => {
          console.error('[PropertyPanel] Failed to check partitions:', err);
          setIsPartitioned(false);
        })
        .finally(() => {
          setCheckingPartitions(false);
        });
    } else {
      setIsPartitioned(false);
    }
  }, [isAssetNode, currentProject?.id, nodeId, node]);

  // A pandas_pipeline / polars_pipeline / warehouse_pipeline behind this asset: its steps open in the Transform editor. Library
  // components often have no source_component on the node, so fall back to the component naming this asset. The
  // button shows only when the editor can open one of its steps.
  const assetKeyForPipeline = node ? (node.data.asset_key || node.id) : undefined;
  const pipelineComponent = !isAssetNode || !node ? undefined
    : (sourceComponent && isPipelineComponentType(sourceComponent.component_type))
      ? sourceComponent
      : currentProject?.components.find((c) => isPipelineComponentType(c.component_type)
          && (c.attributes?.asset_name === assetKeyForPipeline || c.id === assetKeyForPipeline));
  const pipelineEditable = usePipelineEditable(currentProject?.id, pipelineComponent?.id, pipelineComponent?.attributes);
  const pipelineComponentId = pipelineEditable ? pipelineComponent?.id : undefined;

  if (!node) {
    return null;
  }

  // Handle asset nodes differently
  if (isAssetNode) {
    const handleSaveMetadata = async () => {
      if (!currentProject) return;

      const typedHere = typed.current;
      const stillHere = () => editKeyRef.current === editKey;
      setSavingFor(editKey);
      setSaveResult(null);

      try {
        // Persist via asset_field_overrides (the defs.yaml post_processing
        // mechanism), identically for dbt and non-dbt assets -- this only
        // needs a real asset key, not a specific producing component, so
        // there's no per-model component sprawl and no dead
        // `translation.by_key`/split-DbtProjectComponent dance.
        const assetKey = node.data.asset_key || node.id;
        const previousOverrides = (currentProject.asset_field_overrides || {})[assetKey] || null;
        const tags = editableMetadata.tags.trim() ? parseTagsInput(editableMetadata.tags) : null;
        await projectsApi.setAssetFieldOverrides(currentProject.id, assetKey, {
          description: editableMetadata.description.trim() || null,
          group_name: editableMetadata.group_name.trim() || null,
          owners: editableMetadata.owners.length > 0 ? editableMetadata.owners : null,
          tags,
        });

        // Dependencies: apply the add/remove delta against custom lineage,
        // same mechanism ComponentConfigModal's Dependencies field uses.
        const addedDeps = lineageDeps.filter((d) => !initialLineageDeps.includes(d));
        const removedDeps = initialLineageDeps.filter((d) => !lineageDeps.includes(d));
        for (const source of addedDeps) {
          await projectsApi.addCustomLineage(currentProject.id, source, assetKey);
        }
        for (const source of removedDeps) {
          await projectsApi.removeCustomLineage(currentProject.id, source, assetKey);
        }

        // Always save the graph to persist any partition config changes
        await projectsApi.update(currentProject.id, {
          graph: currentProject.graph,
        });

        const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
        const result = await validateProjectOrRollback(currentProject.id, async () => {
          await projectsApi.setAssetFieldOverrides(currentProject.id, assetKey, {
            description: previousOverrides?.description ?? null,
            group_name: previousOverrides?.group_name ?? null,
            owners: previousOverrides?.owners ?? null,
            tags: previousOverrides?.tags ?? null,
          });
          for (const source of addedDeps) {
            await projectsApi.removeCustomLineage(currentProject.id, source, assetKey);
          }
          for (const source of removedDeps) {
            await projectsApi.addCustomLineage(currentProject.id, source, assetKey);
          }
        });
        if (!result.ok) {
          await loadProject(currentProject.id);
          if (stillHere()) setSaveResult({ success: false, message: `This change would have broken the project, so it isn't saved:\n${result.error}` });
          else notify.problem(`This change would have broken the project, so it isn't saved:\n${result.error}`, { title: `${assetKey} was not changed` });
          return;
        }

        await loadProject(currentProject.id);
        // Saved: nothing is waiting here any more, unless more was typed meanwhile.
        unsavedDetails.delete(editKey);
        if (!stillHere()) {
          notify.success(`Saved ${assetKey}.`);
          return;
        }
        if (JSON.stringify(typed.current) === JSON.stringify(typedHere)) setHasEdited(false);
        else setInitialLineageDeps(lineageDeps);
        setSaveResult({ success: true, message: 'Saved.' });
      } catch (error) {
        console.error('Failed to save metadata:', error);
        // What was typed stays, to try again.
        if (stillHere()) setSaveResult({ success: false, message: "Your changes weren't saved. Try again in a moment." });
        notify.problem(error, { title: `Could not save ${node.data.asset_key || node.id}` });
      } finally {
        setSavingFor((now) => (now === editKey ? null : now));
      }
    };

    const handleAddOwner = async () => {
      const owner = await promptDialog('Email or team name', { title: 'Add an owner', confirmLabel: 'Add' });
      if (owner && owner.trim()) {
        setEditableMetadata((now) => ({ ...now, owners: [...now.owners, owner.trim()] }));
        setHasEdited(true);
      }
    };

    const handleRemoveOwner = (index: number) => {
      setEditableMetadata({
        ...editableMetadata,
        owners: editableMetadata.owners.filter((_, i) => i !== index),
      });
      setHasEdited(true);
    };

    const live = !!(currentProject as any)?.is_dagster_plus;
    // A task of a job writes it, so that job is what there is to run and to change.
    const ofJob = !live && sourceComponent && extractComponentId(sourceComponent.component_type) === 'task_graph_job' ? String(sourceComponent.attributes?.job_name ?? '') : '';
    const runJob = async () => {
      if (!currentProject) return;
      setStartingJob(true);
      try {
        const r = await pipelinesApi.launch(currentProject.id, ofJob);
        if (r.success) notify.success(`${readable(ofJob)} is starting. You can follow it in Runs.`); else notify.error(`${readable(ofJob)} didn't start.`);
      } catch (e) { notify.problem(e, { title: `${readable(ofJob)} didn't start` }); } finally { setStartingJob(false); }
    };
    const filledElsewhere = live && (node.data as any).is_materializable === false;
    const handleMaterialize = async () => {
      if (!currentProject) return;
      if (live) {
        await runLive(currentProject, { ...node.data, asset_key: node.data.asset_key || node.id }, { pickPart: () => onOpenDetail?.(node.id, 'partitions'), done: () => void useProjectStore.getState().loadProject(currentProject.id) });
        return;
      }

      // isPartitioned is already kept in sync for the selected node (see
      // the effect above) -- materialize() with no partition fails
      // outright for a partitioned asset ("Asset has partitions, but no
      // '--partition' option was provided"), so route to the Launchpad
      // (which already handles picking one) instead of failing blind.
      if (isPartitioned) {
        await handleOpenLaunchpad(true);
        return;
      }

      const tags = await askWhatGoesIn(currentProject.components, [node.data.asset_key || node.id]);
      if (tags === null) return;
      setMaterializeResult(null);

      try {
        const assetKey = node.data.asset_key || node.id;
        const result = await projectsApi.materialize(currentProject.id, [assetKey], undefined, tags);

        setMaterializeResult({
          of: nodeId,
          success: result.success,
          message: result.message,
        });

        if (result.success) {
          dbg('Materialization output:', result.stdout);
        } else {
          console.error('Materialization failed:', result.stderr);
          const { excerpt, details } = materializeFailure(result);
          notify.problem(excerpt, { title: `${stepTitle(assetKey, node.data.source_component as string | undefined)} didn’t finish`, details });
        }
      } catch (error) {
        console.error('Materialize failed:', error);
        setMaterializeResult({
          of: nodeId,
          success: false,
          message: `It didn’t start: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    };

    const handleOpenLaunchpad = async (simple = false) => {
      setSimpleLaunchpad(simple);
      setShowMaterializeMenu(false);

      // Fetch config schema before opening
      if (currentProject && node) {
        const assetKey = node.data.asset_key || node.id;
        try {
          const configInfo = await partitionsApi.getConfigSchema(currentProject.id, assetKey);
          if (configInfo.has_config) {
            setAssetConfigSchema(configInfo.config_schema);
            setAssetDefaultConfig(configInfo.default_config);
          } else {
            setAssetConfigSchema(null);
            setAssetDefaultConfig(null);
          }
        } catch (err) {
          console.error('[PropertyPanel] Failed to fetch config schema:', err);
          setAssetConfigSchema(null);
          setAssetDefaultConfig(null);
        }
      }

      setShowLaunchpad(true);
    };

    const handleLaunchpadSubmit = async (config?: Record<string, any>, tags?: Record<string, string>, partition?: string) => {
      if (!currentProject) return;

      setMaterializeResult(null);

      try {
        const assetKey = node.data.asset_key || node.id;
        const { keys, leftOut } = partition ? await stepsForPart(currentProject.id, currentProject.graph, assetKey, partition, 'missing') : { keys: [assetKey], leftOut: [] };
        if (leftOut.length) notify.info(leftOutNote(leftOut, assetKey));
        const result = await projectsApi.materialize(currentProject.id, keys, config, tags, partition);

        setMaterializeResult({
          of: nodeId,
          success: result.success,
          message: result.message,
        });

        if (result.success) {
          dbg('Materialization output:', result.stdout);
        } else {
          console.error('Materialization failed:', result.stderr);
          const { excerpt, details } = materializeFailure(result);
          notify.problem(excerpt, { title: `${stepTitle(assetKey, node.data.source_component as string | undefined)} didn’t finish`, details });
        }
      } catch (error) {
        console.error('Materialize failed:', error);
        setMaterializeResult({
          of: nodeId,
          success: false,
          message: `It didn’t start: ${error instanceof Error ? error.message : String(error)}`,
        });
        throw error;
      }
    };

    const handleOpenBackfill = () => {
      setShowMaterializeMenu(false);
      setShowBackfillModal(true);
    };

    const handleBackfillSubmit = async (request: BackfillRequest) => {
      if (!currentProject) return;

      setMaterializeResult(null);

      try {
        const assetKey = node.data.asset_key || node.id;
        const { keys, leftOut, only } = await stepsForParts(currentProject.id, currentProject.graph, assetKey, rangesOf(request), 'missing');
        if (leftOut.length) notify.info(leftOutNote(leftOut, assetKey));
        const finished = trackRun(currentProject.id, keys);
        const result = await partitionsApi.launchBackfill(currentProject.id, { ...request, asset_keys: keys, asset_ranges: only }).finally(finished);

        setMaterializeResult({
          of: nodeId,
          success: result.success,
          message: result.message,
        });

        if (result.success) {
          dbg('Backfill output:', result.stdout);
        } else {
          console.error('Backfill failed:', result.stderr);
        }
      } catch (error) {
        console.error('Backfill failed:', error);
        setMaterializeResult({
          of: nodeId,
          success: false,
          message: `It didn’t start: ${error instanceof Error ? error.message : String(error)}`,
        });
        throw error;
      }
    };

    // Get component icon from node data
    const componentIconName = node.data.component_icon;
    const ComponentIcon = componentIconName ? iconMap[componentIconName] || Package : Package;

    return (
      <div className="h-full flex flex-col">
        <div className="p-4 border-b border-gray-200">
          {/* Title row */}
          <div className="flex items-center gap-2 mb-3 min-w-0">
            {componentIconName && <ComponentIcon className="w-5 h-5 text-primary flex-shrink-0" />}
            <h2 className="text-lg font-semibold text-gray-900 truncate" title={node.data.asset_key || node.id}>
              {stepTitle(String(node.data.label || node.data.asset_key || node.id), node.data.source_component as string | undefined)}
            </h2>
            {!simple && <span className="text-xs text-gray-400 flex-shrink-0">asset</span>}
          </div>
          {/* Actions row */}
          <div className="mb-2">
            <div className="flex flex-wrap items-center gap-2">
              {/* Split button: the big part runs it (the obvious click used to only open a menu, so nothing ran);
                  the arrow holds Launchpad, View Data and the rest. Partitioned assets open the backfill picker. */}
              {ofJob && (
                <button type="button" disabled={startingJob} onClick={() => void runJob()} title={`Runs every task of ${readable(ofJob)}`}
                  className="flex items-center space-x-1 rounded-md bg-emerald-600 px-3 py-1.5 text-sm text-white hover:bg-emerald-700 disabled:bg-gray-400">
                  <Play className="h-4 w-4" /><span>{startingJob ? 'Starting…' : 'Run its job'}</span>
                </button>
              )}
              {!ofJob && <DropdownMenu.Root open={showMaterializeMenu} onOpenChange={setShowMaterializeMenu}>
                <div className="flex items-stretch">
                  <button
                    onClick={isPartitioned && !live ? handleOpenBackfill : handleMaterialize}
                    disabled={isMaterializing || filledElsewhere}
                    title={filledElsewhere ? 'Filled outside Dagster, so there is nothing to run' : live ? `Runs this step in ${currentProject?.dagster_plus_deployment || 'Dagster+'}` : undefined}
                    className={`flex items-center space-x-1 pl-3 py-1.5 text-sm bg-emerald-600 text-white ${live ? 'rounded-md pr-3' : 'rounded-l-md pr-2'} hover:bg-emerald-700 disabled:bg-gray-400 disabled:cursor-not-allowed`}
                  >
                    <Play className="w-4 h-4" />
                    <span><Plain text={isMaterializing ? 'Materializing' : 'Materialize'} />{isMaterializing ? '...' : ''}</span>
                  </button>
                  {!live && <DropdownMenu.Trigger asChild>
                    <button
                      aria-label="More ways to run"
                      disabled={isMaterializing}
                      className="flex items-center px-1.5 text-white bg-emerald-600 border-l border-emerald-500 rounded-r-md hover:bg-emerald-700 disabled:bg-gray-400 disabled:cursor-not-allowed"
                    >
                      <ChevronDown className="w-3 h-3" />
                    </button>
                  </DropdownMenu.Trigger>}
                </div>
                <DropdownMenu.Portal>
                  {/* Was a hand-rolled `absolute right-0` div with no
                      viewport-collision handling — reported rendering
                      off-screen when this panel's Materialize button sits
                      near a window edge. Radix's DropdownMenu.Content
                      auto-flips/shifts to stay in view (same mechanism
                      already used for the "+ Add" dropdown above), so
                      switching to it fixes this for free instead of
                      hand-rolling collision detection. */}
                  <DropdownMenu.Content
                    className="min-w-[192px] bg-white border border-gray-200 rounded-md shadow-lg z-20 p-1"
                    sideOffset={4}
                    align="end"
                  >
                    {!isPartitioned && (
                      <DropdownMenu.Item
                        onSelect={handleMaterialize}
                        className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                      >
                        <Play className="w-4 h-4" />
                        <Plain text="Materialize" />
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item
                      onSelect={() => void handleOpenLaunchpad()}
                      className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                    >
                      <FileCode className="w-4 h-4" />
                      Run with settings
                    </DropdownMenu.Item>
                    {isPartitioned && (
                      <DropdownMenu.Item
                        onSelect={handleOpenBackfill}
                        className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                      >
                        <Calendar className="w-4 h-4" />
                        Launch Backfill
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item
                      onSelect={() => setShowDataPreview(true)}
                      className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                    >
                      <Table className="w-4 h-4" />
                      View Data
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      onSelect={() => setShowColumnLineage(true)}
                      className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                    >
                      <Radar className="w-4 h-4" />
                      Column lineage
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>}
              {pipelineComponentId && (
                <button
                  onClick={() => openRecipeEditor(pipelineComponentId, stepOfAsset(assetKeyForPipeline, pipelineComponent?.attributes))}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50"
                  title="Open this asset's steps in the Transform editor, on its upstream data"
                >
                  <Wand2 className="w-4 h-4" />
                  <span>Edit steps</span>
                </button>
              )}
              {/* Prominent Add dropdown for attaching automation to this asset */}
              {onNewPrimitiveForAsset && (
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button
                      className="ml-auto inline-flex items-center gap-0.5 px-2 py-1.5 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50"
                      title="Add a schedule, job, sensor, check, freshness policy or app for this asset"
                      aria-label="Add a schedule, job, sensor, check, freshness policy or app"
                    >
                      <Plus className="w-4 h-4" />
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      className="min-w-[200px] bg-white rounded-md shadow-lg border border-gray-200 p-1 z-50"
                      sideOffset={4}
                      align="end"
                    >
                      <DropdownMenu.Label className="px-2.5 py-1 text-[10px] uppercase tracking-wider text-gray-400 font-semibold">
                        New
                      </DropdownMenu.Label>
                      {([
                        { category: 'schedule' as const, label: 'Schedule', Icon: Clock },
                        { category: 'job' as const, label: simple ? 'Group of steps' : 'Job', Icon: Play },
                        { category: 'sensor' as const, label: simple ? 'Trigger' : 'Sensor', Icon: Radar },
                        { category: 'asset_check' as const, label: simple ? 'Check' : 'Asset Check', Icon: CheckCircle },
                        { category: 'freshness_policy' as const, label: simple ? 'Late-data rule' : 'Freshness Policy', Icon: Timer },
                      ]).map(({ category, label, Icon }) => (
                        <DropdownMenu.Item
                          key={category}
                          onSelect={() => onNewPrimitiveForAsset(category, node.data.asset_key || node.id)}
                          className="flex items-center gap-2 px-2.5 py-1.5 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                        >
                          <Icon className="w-3.5 h-3.5 text-gray-500" />
                          <span>{label}</span>
                        </DropdownMenu.Item>
                      ))}
                      {isAssetNode && currentProject && !currentProject.is_dagster_plus && (
                        <DropdownMenu.Item
                          onSelect={() => setSharing(node.data.asset_key || node.id)}
                          className="flex items-center gap-2 px-2.5 py-1.5 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                        >
                          <Globe className="w-3.5 h-3.5 text-gray-500" />
                          <span>App for colleagues</span>
                        </DropdownMenu.Item>
                      )}
                      {existingPrimitives && (
                        (existingPrimitives.primitives.schedules?.length ?? 0) +
                          (existingPrimitives.primitives.jobs?.length ?? 0) > 0
                      ) && (
                        <>
                          <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />
                          <DropdownMenu.Label className="px-2.5 py-1 text-[10px] uppercase tracking-wider text-gray-400 font-semibold">
                            Add to existing
                          </DropdownMenu.Label>
                          {(existingPrimitives.primitives.schedules || []).map((s) => (
                            <DropdownMenu.Item
                              key={`schedule-${s.name}`}
                              onSelect={() => attachAssetToExisting('schedule', s.name, node.data.asset_key || node.id)}
                              className="flex items-center gap-2 px-2.5 py-1.5 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                            >
                              <Clock className="w-3.5 h-3.5 text-sky-500" />
                              <span className="truncate">{s.name}</span>
                              <span className="ml-auto text-[10px] text-gray-400">schedule</span>
                            </DropdownMenu.Item>
                          ))}
                          {(existingPrimitives.primitives.jobs || []).map((j) => (
                            <DropdownMenu.Item
                              key={`job-${j.name}`}
                              onSelect={() => attachAssetToExisting('job', j.name, node.data.asset_key || node.id)}
                              className="flex items-center gap-2 px-2.5 py-1.5 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                            >
                              <Play className="w-3.5 h-3.5 text-indigo-500" />
                              <span className="truncate">{j.name}</span>
                              <span className="ml-auto text-[10px] text-gray-400">job</span>
                            </DropdownMenu.Item>
                          ))}
                        </>
                      )}
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              )}
            </div>
          </div>
          {materializeResult && materializeResult.of === nodeId && (
            <div className={`text-xs px-3 py-2 rounded-md ${materializeResult.success ? 'bg-green-50 text-green-800 border border-green-200' : 'bg-red-50 text-red-800 border border-red-200'}`}>
              {materializeResult.message}
            </div>
          )}
          {saveResult && (
            <div className={`text-xs px-3 py-2 rounded-md ${saveResult.success ? 'bg-green-50 text-green-800 border border-green-200' : 'bg-red-50 text-red-800 border border-red-200'}`}>
              {saveResult.message}
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* Simple mode: what this step reads or does comes first. The full view keeps its "Generated By Component" card. */}
          {ofJob && sourceComponent && (
            <section aria-label="The job that writes it" className="space-y-2">
              <p className="text-sm text-gray-700">Written by the job <strong className="font-medium">{readable(ofJob)}</strong>.</p>
              <JobTasks steps={sourceComponent.attributes?.steps} tallest={240} onChange={currentProject ? (steps) => { void changeStep(currentProject.id, sourceComponent.id, { steps }); } : undefined} />
            </section>
          )}
          {!advanced && !ofJob && sourceComponent && onConfigureComponent && onSaveComponent && (
            <StepSettings
              key={sourceComponent.id}
              component={sourceComponent}
              schema={sourceComponentSchema?.schema}
              unreadable={sourceComponentSchemaError}
              canOpenAll={!sourceComponentSchemaError || !!sourceComponentDefsYamlPath}
              onOpenAll={handleOpenAdvanced}
              onSave={onSaveComponent}
              knownSchemas={knownSchemas}
              availableAssets={
                currentProject?.graph.nodes
                  .filter((n: any) => n.node_kind === 'asset' || n.type === 'asset')
                  .map((n: any) => n.data?.asset_key || n.id)
                  .filter(Boolean) ?? []
              }
            />
          )}
          {isAssetNode && currentProject && <ScheduleNote project={currentProject} assetKey={String(node.data?.asset_key || node.id)} />}
          {/* Full-page details escape hatch. The sidebar is intentionally
              compact; users clicking here get the Dagster-style asset
              page (status KPIs, columns, automation, freshness, etc.). */}
          {onOpenDetail && (
            <button
              onClick={() => onOpenDetail(node.id)}
              className="w-full flex items-center justify-between gap-2 px-3 py-2 text-sm font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 transition"
            >
              <span>{simple ? 'See everything about this step' : 'View full asset details'}</span>
              <span className="text-blue-500">↗</span>
            </button>
          )}
          {/* dbt Asset Notice + authoring actions */}
          {isDbtComponentType(sourceComponent?.component_type) && (
            <div className="text-xs bg-blue-50 border border-blue-200 rounded-md p-3 space-y-3">
              <div className="flex items-start space-x-2">
                <div className="flex-shrink-0 mt-0.5">
                  <svg className="w-4 h-4 text-blue-600" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
                  </svg>
                </div>
                <div>
                  <strong className="text-blue-900">dbt Asset Customization</strong>
                  <p className="mt-1 text-blue-800">
                    Customizing this dbt asset will create a new dbt component with <code className="bg-blue-100 px-1 rounded">select</code> for this model and exclude it from the original component.
                    Changes will be applied via <code className="bg-blue-100 px-1 rounded">translation</code>.
                  </p>
                </div>
              </div>
              {/* Author actions — scaffold a new model, commit the repo. */}
              <div className="flex flex-wrap gap-2 pt-2 border-t border-blue-200">
                <button
                  onClick={() => setShowAddDbtModel(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-white border border-blue-300 text-blue-700 rounded hover:bg-blue-100"
                >
                  <FileCode className="w-3.5 h-3.5" /> New dbt model…
                </button>
                <button
                  onClick={() => setShowGitCommit(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-white border border-blue-300 text-blue-700 rounded hover:bg-blue-100"
                >
                  <Save className="w-3.5 h-3.5" /> Commit & push…
                </button>
              </div>
            </div>
          )}

          {/* Label (Read-only) */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {simple ? 'Name' : 'Label'}
            </label>
            <div className="px-3 py-2 text-sm bg-gray-50 border border-gray-200 rounded-md text-gray-900">
              {node.data.label}
            </div>
          </div>

          {/* Description (Editable) */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Description
            </label>
            <textarea
              aria-label="Description"
              value={editableMetadata.description}
              onChange={(e) => {
                setEditableMetadata({ ...editableMetadata, description: e.target.value });
                setHasEdited(true);
              }}
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder={simple ? stepAbout(node.data) || 'What is this step for?' : 'Add a description for this asset...'}
              rows={4}
            />
          </div>

          <MoreDetails collapsed={!advanced}>
          {/* Asset Key (Read-only) */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Asset Key
            </label>
            <div className="px-3 py-2 text-sm bg-gray-50 border border-gray-200 rounded-md text-gray-900 font-mono">
              {node.data.asset_key || node.id}
            </div>
          </div>


          {/* dbt Model Source - Link to SQL file */}
          {node.data.source && node.data.kinds?.includes('dbt') && isDbtComponentType(sourceComponent?.component_type) && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                dbt Model
              </label>
              <button
                onClick={() => {
                  if (!onOpenFile || !sourceComponent) return;
                  // The source for dbt models is like "dbt_project/models/marts/customer_metrics.sql"
                  // The project_path is like "/path/to/project/dbt_project"
                  // We need to go up one level and append the source
                  const dbtProjectPath = sourceComponent.attributes.project_path || sourceComponent.attributes.project;
                  const modelPath = node.data.source;

                  // Get the parent directory of dbt_project
                  const pathParts = dbtProjectPath.split('/');
                  pathParts.pop(); // Remove "dbt_project"
                  const projectRoot = pathParts.join('/');

                  // Construct full path: project_root + / + model_path
                  const fullPath = `${projectRoot}/${modelPath}`;
                  onOpenFile(fullPath);
                }}
                className="w-full px-3 py-2 text-sm bg-orange-50 border border-orange-200 rounded-md text-orange-700 font-mono hover:bg-orange-100 transition-colors text-left flex items-center justify-between group"
              >
                <span className="truncate">{node.data.source}</span>
                <svg className="w-4 h-4 flex-shrink-0 ml-2 opacity-50 group-hover:opacity-100" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
              </button>
              <p className="text-xs text-gray-500 mt-1">
                Click to open dbt model in code editor
              </p>
            </div>
          )}

          {/* Source Code (Read-only with link) - Only for Python assets, not dbt */}
          {node.data.source && !node.data.kinds?.includes('dbt') && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Source Code
              </label>
              <button
                onClick={() => {
                  if (!onOpenFile || !node.data.source) return;
                  // Navigate to code editor and open the file
                  onOpenFile(node.data.source);
                }}
                className="w-full px-3 py-2 text-sm bg-blue-50 border border-blue-200 rounded-md text-blue-700 font-mono hover:bg-blue-100 transition-colors text-left flex items-center justify-between group"
              >
                <span className="truncate">{node.data.source}</span>
                <svg className="w-4 h-4 flex-shrink-0 ml-2 opacity-50 group-hover:opacity-100" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
              </button>
              <p className="text-xs text-gray-500 mt-1">
                Click to open in code editor
              </p>
            </div>
          )}

          {/* Group Name (Editable) */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Group Name
            </label>
            <input
              type="text"
              value={editableMetadata.group_name}
              onChange={(e) => {
                setEditableMetadata({ ...editableMetadata, group_name: e.target.value });
                setHasEdited(true);
              }}
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="e.g., analytics, raw_data, staging"
            />
            <p className="text-xs text-gray-500 mt-1">
              Assets with the same group will be visually grouped together
            </p>
          </div>

          {/* Owners (Editable) */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Owners
            </label>
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                {editableMetadata.owners.map((owner: string, idx: number) => (
                  <span
                    key={idx}
                    className="inline-flex items-center gap-1 px-2 py-1 text-xs bg-purple-50 border border-purple-200 rounded text-purple-700"
                  >
                    {owner}
                    <button
                      onClick={() => handleRemoveOwner(idx)}
                      className="hover:text-purple-900"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
              <button
                onClick={handleAddOwner}
                className="text-xs text-blue-600 hover:text-blue-700 font-medium"
              >
                + Add Owner
              </button>
            </div>
          </div>

          {/* Tags (Editable) -- same post_processing mechanism as
              description/group_name/owners above. */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Tags
            </label>
            <input
              type="text"
              value={editableMetadata.tags}
              onChange={(e) => {
                setEditableMetadata({ ...editableMetadata, tags: e.target.value });
                setHasEdited(true);
              }}
              placeholder="tier=prod, team=analytics"
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <p className="text-xs text-gray-500 mt-1">
              Comma-separated key=value pairs
            </p>
          </div>

          {/* Dependencies (Editable) -- backed by custom lineage, same
              mechanism as ComponentConfigModal's Dependencies field. This
              is the one place a multi-asset component's (dbt, fivetran,
              ...) individual assets can get this at all, since
              ComponentConfigModal operates per component INSTANCE, not
              per asset. */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Dependencies
            </label>
            <p className="text-xs text-gray-500 mb-2">
              Other assets this one depends on, beyond what its own component declares.
            </p>
            <select
              multiple
              value={lineageDeps}
              onChange={(e) => {
                const selected = Array.from(e.target.selectedOptions, (option) => option.value);
                setLineageDeps(selected);
                setHasEdited(true);
              }}
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              size={Math.min(6, Math.max(3, (currentProject?.graph.nodes || []).filter((n) => n.node_kind === 'asset' && (n.data.asset_key || n.id) !== assetKey).length))}
            >
              {(currentProject?.graph.nodes || [])
                .filter((n) => n.node_kind === 'asset' && (n.data.asset_key || n.id) !== assetKey)
                .map((n) => {
                  const key = n.data.asset_key || n.id;
                  return (
                    <option key={key} value={key}>
                      {key}
                    </option>
                  );
                })}
            </select>
            <p className="text-xs text-gray-500 mt-1">
              Hold Cmd/Ctrl to select multiple assets
            </p>
            {lineageDeps.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-2">
                {lineageDeps.map((dep) => (
                  <span
                    key={dep}
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-xs bg-blue-50 border border-blue-200 rounded text-blue-700"
                  >
                    {dep}
                    <button
                      type="button"
                      onClick={() => {
                        setLineageDeps(lineageDeps.filter((d) => d !== dep));
                        setHasEdited(true);
                      }}
                      className="hover:text-blue-900"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Additional Metadata */}
          {node.data.metadata && Object.keys(node.data.metadata).length > 0 && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Additional Metadata
              </label>
              <div className="px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-md text-gray-700 font-mono">
                <pre>{JSON.stringify(node.data.metadata, null, 2)}</pre>
              </div>
            </div>
          )}

          </MoreDetails>

          {/* Configure Component Node */}
          {node?.type === 'component' && onConfigureComponent && (
            <div className="border-t border-gray-200 pt-4 mt-4">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Component Configuration
              </label>
              <button
                onClick={() => {
                  // Find the component in the project or create one from node data
                  const existingComponent = currentProject?.components.find((c) => c.id === node.id);
                  const componentToEdit = existingComponent ? {
                    ...existingComponent,
                    // Merge in the latest data from the node (e.g., updated deps from edges)
                    attributes: {
                      ...existingComponent.attributes,
                      ...node.data,
                      deps: node.data.deps || existingComponent.attributes.deps || [],
                    },
                  } : {
                    // Create a new component from node data
                    id: node.id,
                    component_type: node.data.componentType || node.data.component_type || 'dagster.PythonScriptComponent',
                    type: node.data.componentType || node.data.component_type || 'dagster.PythonScriptComponent',
                    label: node.data.label || 'New Component',
                    attributes: {
                      deps: node.data.deps || [],
                      ...node.data.attributes,
                    },
                    is_asset_factory: false,
                  };
                  onConfigureComponent(componentToEdit);
                }}
                className="w-full flex items-center justify-between p-3 bg-green-50 border border-green-200 rounded-lg hover:bg-green-100 transition-colors group"
              >
                <div className="flex items-center space-x-2">
                  <Settings className="w-4 h-4 text-green-600" />
                  <div className="text-left">
                    <div className="text-sm font-medium text-green-900">
                      {node.data.label || 'Component'}
                    </div>
                    <div className="text-xs text-green-600">
                      {node.data.componentType || node.data.component_type || 'Component'}
                    </div>
                  </div>
                </div>
                <span className="text-xs text-green-600 group-hover:text-green-700">
                  Configure →
                </span>
              </button>
              <p className="text-xs text-gray-500 mt-2">
                Click to configure this component's properties and dependencies
              </p>

              {/* Partition Configuration for Components */}
              {componentSupportsPartitions && (
                <PartitionConfig
                  config={(node.data.partition_config as any) || null}
                  onChange={(partitionConfig) => {
                    if (!currentProject) return;

                    // Update the node with partition config
                    const updatedNodes = currentProject.graph.nodes.map((n) =>
                      n.id === nodeId
                        ? {
                            ...n,
                            data: {
                              ...n.data,
                              partition_config: partitionConfig,
                            },
                          }
                        : n
                    );

                    // Save to backend
                    updateGraph(updatedNodes as any, currentProject.graph.edges);
                  }}
                  supportedPartitionTypes={supportedPartitionTypes}
                />
              )}
            </div>
          )}

          {/* Source Component */}
          {sourceComponent && onConfigureComponent && (
            <div className={advanced ? 'border-t border-gray-200 pt-4 mt-4' : ''}>
              {advanced && (<>
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Generated By Component
              </label>
              <button
                onClick={handleOpenAdvanced}
                disabled={!!sourceComponentSchemaError && !sourceComponentDefsYamlPath}
                className="w-full flex items-center justify-between p-3 bg-purple-50 border border-purple-200 rounded-lg hover:bg-purple-100 transition-colors group disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-purple-50"
              >
                <div className="flex items-center space-x-2">
                  <Settings className="w-4 h-4 text-purple-600" />
                  <div className="text-left">
                    <div className="text-sm font-medium text-purple-900">
                      {sourceComponent.label}
                    </div>
                    <div className="text-xs text-purple-600">
                      {sourceComponent.component_type.split('.').pop()}
                    </div>
                  </div>
                </div>
                <span className="text-xs text-purple-600 group-hover:text-purple-700">
                  {sourceComponentSchemaError ? (sourceComponentDefsYamlPath ? 'Open YAML →' : 'No schema, no file found') : 'Advanced →'}
                </span>
              </button>
              <p className="text-xs text-gray-500 mt-2">
                {sourceComponentSchemaError ? (
                  sourceComponentDefsYamlPath
                    ? <>This is a project-local custom component -- Designer can't introspect its config schema, so click <strong>Open YAML</strong> to edit its <code>defs.yaml</code> directly in the code editor instead.</>
                    : <>This is a project-local custom component with no config schema Designer can read, and no source file found to open either.</>
                ) : (
                  <>Click <strong>Advanced</strong> for the full config modal (SQL editor, translation rules, etc.){sourceComponentSchema?.schema?.properties && inlineSettingCount(sourceComponentSchema.schema.properties) > MAX_INLINE_SETTINGS && !pickSpecializedSidebar(sourceComponent.component_type) ? '.' : ', or edit the common fields directly below.'}</>
                )}
              </p>

              {/* Inline attributes editor — most fields the user cares about
                  are simple string/number/column/date inputs. Rendering
                  them here saves a modal round-trip. Falls back to the
                  Advanced modal for special widgets (sql_template,
                  upstream_asset_keys, translation, etc.). */}
              {sourceComponentSchema?.schema?.properties
                && inlineSettingCount(sourceComponentSchema.schema.properties) > MAX_INLINE_SETTINGS
                && !pickSpecializedSidebar(sourceComponent.component_type) && (
                <p className="mt-2 text-xs text-gray-500">
                  This component has {inlineSettingCount(sourceComponentSchema.schema.properties)} settings, so they live
                  in <strong>Advanced</strong> rather than here.
                </p>
              )}
              {sourceComponentSchema?.schema?.properties
                && (inlineSettingCount(sourceComponentSchema.schema.properties) <= MAX_INLINE_SETTINGS
                    || !!pickSpecializedSidebar(sourceComponent.component_type)) && (() => {
                // If we have a hand-tuned sidebar for this component
                // (join, filter, etc.), render it instead of the
                // schema-driven generic form. Users still get the
                // Advanced escape hatch to reach less-common fields.
                const Specialized = pickSpecializedSidebar(sourceComponent.component_type);
                return (
                <div className="mt-3 p-3 bg-white border border-gray-200 rounded-lg">
                  {Specialized ? (
                    <Suspense fallback={<div className="text-xs text-gray-500">Loading…</div>}>
                      <Specialized
                        attributes={inlineAttrs}
                        onChange={(name, val) => {
                          setInlineAttrs((prev) => ({ ...prev, [name]: val }));
                          setInlineDirty(true);
                        }}
                        onOpenAdvanced={() => onConfigureComponent(sourceComponent)}
                        componentType={sourceComponent.component_type}
                        properties={sourceComponentSchema.schema.properties}
                      />
                    </Suspense>
                  ) : (
                  <InlineAttributesForm
                    properties={sourceComponentSchema.schema.properties}
                    required={sourceComponentSchema.schema.required}
                    values={inlineAttrs}
                    onChange={(name, val) => {
                      setInlineAttrs((prev) => ({ ...prev, [name]: val }));
                      setInlineDirty(true);
                    }}
                    knownSchemas={knownSchemas}
                    availableAssets={
                      currentProject?.graph.nodes
                        .filter((n: any) => n.node_kind === 'asset' || n.type === 'asset')
                        .map((n: any) => n.data?.asset_key || n.data?.label || n.id)
                        .filter(Boolean) ?? []
                    }
                  />
                  )}
                  {inlineDirty && (
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        disabled={savingInline}
                        onClick={async () => {
                          if (!currentProject || !sourceComponent) return;
                          setSavingInline(true);
                          try {
                            // The same way the full form saves: it also works for an imported project, checks that the
                            // project still loads, and says how it went.
                            if (onSaveComponent) { await onSaveComponent({ ...sourceComponent, attributes: inlineAttrs }); return; }
                            const updated = currentProject.components.map((c) =>
                              c.id === sourceComponent.id
                                ? { ...c, attributes: inlineAttrs }
                                : c,
                            );
                            await projectsApi.update(currentProject.id, { components: updated });
                            setInlineDirty(false);
                            notify.success('Component config saved.');
                          } catch (e: any) {
                            notify.error(`Save failed: ${e?.message ?? e}`);
                          } finally {
                            setSavingInline(false);
                          }
                        }}
                        className="px-3 py-1 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700 disabled:opacity-60"
                      >
                        {savingInline ? 'Saving…' : 'Save changes'}
                      </button>
                      <button
                        onClick={() => {
                          setInlineAttrs(sourceComponent.attributes || {});
                          setInlineDirty(false);
                        }}
                        className="px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 rounded"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
                );
              })()}
              </>)}

              {/* Partition Configuration for Component-Generated Assets */}
              {componentSupportsPartitions && (
                <PartitionConfig
                  config={(node.data.partition_config as any) || null}
                  onChange={(partitionConfig) => {
                    if (!currentProject) return;

                    // Update the node with partition config
                    const updatedNodes = currentProject.graph.nodes.map((n) =>
                      n.id === nodeId
                        ? {
                            ...n,
                            data: {
                              ...n.data,
                              partition_config: partitionConfig,
                            },
                          }
                        : n
                    );

                    updateGraph(updatedNodes as any, currentProject.graph.edges);
                  }}
                  supportedPartitionTypes={supportedPartitionTypes}
                />
              )}

              {/* Freshness Policy Configuration — collapsed by default when 'none' */}
              <FreshnessPolicySection
                isConfigured={
                  node.data.freshness_policy?.mode === 'template' ||
                  node.data.freshness_policy?.mode === 'inline' ||
                  (!node.data.freshness_policy?.mode && !!node.data.freshness_policy?.enabled)
                }
              >
                {/* Mode Selection - Three Radio Buttons */}
                <div className="space-y-3">
                  {/* Mode: None */}
                  <div className="flex items-start space-x-2">
                    <input
                      type="radio"
                      id={`${nodeId}-freshness-none`}
                      name={`${nodeId}-freshness-mode`}
                      checked={node.data.freshness_policy?.mode === 'none' || !node.data.freshness_policy?.mode && !node.data.freshness_policy?.enabled}
                      onChange={() => {
                        if (!currentProject) return;

                        const updatedNodes = currentProject.graph.nodes.map((n) =>
                          n.id === nodeId
                            ? {
                                ...n,
                                data: {
                                  ...n.data,
                                  freshness_policy: {
                                    mode: 'none',
                                    enabled: false,
                                  },
                                },
                              }
                            : n
                        );

                        updateGraph(updatedNodes, currentProject.graph.edges);
                      }}
                      className="w-4 h-4 text-blue-600 mt-0.5"
                    />
                    <label htmlFor={`${nodeId}-freshness-none`} className="text-sm text-gray-700 cursor-pointer">
                      None
                    </label>
                  </div>

                  {/* Mode: Template */}
                  <div className="space-y-2">
                    <div className="flex items-start space-x-2">
                      <input
                        type="radio"
                        id={`${nodeId}-freshness-template`}
                        name={`${nodeId}-freshness-mode`}
                        checked={node.data.freshness_policy?.mode === 'template'}
                        onChange={() => {
                          if (!currentProject) return;

                          const updatedNodes = currentProject.graph.nodes.map((n) =>
                            n.id === nodeId
                              ? {
                                  ...n,
                                  data: {
                                    ...n.data,
                                    freshness_policy: {
                                      mode: 'template',
                                      template_name: n.data.freshness_policy?.template_name || '',
                                      enabled: true,
                                    },
                                  },
                                }
                              : n
                          );

                          updateGraph(updatedNodes, currentProject.graph.edges);
                        }}
                        className="w-4 h-4 text-blue-600 mt-0.5"
                      />
                      <div className="flex-1">
                        <label htmlFor={`${nodeId}-freshness-template`} className="text-sm text-gray-700 cursor-pointer">
                          Use Template
                        </label>
                        {node.data.freshness_policy?.mode === 'template' && (
                          <input
                            type="text"
                            value={node.data.freshness_policy?.template_name || ''}
                            onChange={(e) => {
                              if (!currentProject) return;

                              const updatedNodes = currentProject.graph.nodes.map((n) =>
                                n.id === nodeId
                                  ? {
                                      ...n,
                                      data: {
                                        ...n.data,
                                        freshness_policy: {
                                          ...n.data.freshness_policy,
                                          template_name: e.target.value,
                                        },
                                      },
                                    }
                                  : n
                              );

                              updateGraph(updatedNodes, currentProject.graph.edges);
                            }}
                            className="w-full mt-1 px-2 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                            placeholder="Select or enter template name..."
                          />
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Mode: Inline */}
                  <div className="space-y-2">
                    <div className="flex items-start space-x-2">
                      <input
                        type="radio"
                        id={`${nodeId}-freshness-inline`}
                        name={`${nodeId}-freshness-mode`}
                        checked={node.data.freshness_policy?.mode === 'inline' || !node.data.freshness_policy?.mode && node.data.freshness_policy?.enabled}
                        onChange={() => {
                          if (!currentProject) return;

                          const updatedNodes = currentProject.graph.nodes.map((n) =>
                            n.id === nodeId
                              ? {
                                  ...n,
                                  data: {
                                    ...n.data,
                                    freshness_policy: {
                                      mode: 'inline',
                                      enabled: true,
                                      maximum_lag_minutes: n.data.freshness_policy?.maximum_lag_minutes || 60,
                                      maximum_lag_env_var: n.data.freshness_policy?.maximum_lag_env_var || null,
                                      cron_schedule: n.data.freshness_policy?.cron_schedule || '',
                                      cron_env_var: n.data.freshness_policy?.cron_env_var || null,
                                    },
                                  },
                                }
                              : n
                          );

                          updateGraph(updatedNodes, currentProject.graph.edges);
                        }}
                        className="w-4 h-4 text-blue-600 mt-0.5"
                      />
                      <label htmlFor={`${nodeId}-freshness-inline`} className="text-sm text-gray-700 cursor-pointer">
                        Define Inline
                      </label>
                    </div>

                    {/* Inline Configuration - Only show when mode is 'inline' or backwards compatibility */}
                    {(node.data.freshness_policy?.mode === 'inline' || (!node.data.freshness_policy?.mode && node.data.freshness_policy?.enabled)) && (
                      <div className="ml-6 space-y-4 mt-3 pl-4 border-l-2 border-gray-200">
                        {/* Maximum Data Age Section */}
                        <div className="space-y-2">
                          <label className="block text-sm font-medium text-gray-700">
                            Maximum Data Age
                          </label>

                          {/* Radio: Static Value */}
                          <div className="flex items-start space-x-2">
                            <input
                              type="radio"
                              id={`${nodeId}-lag-static`}
                              name={`${nodeId}-lag-mode`}
                              checked={node.data.freshness_policy?.maximum_lag_env_var === null}
                              onChange={() => {
                                if (!currentProject) return;

                                const updatedNodes = currentProject.graph.nodes.map((n) =>
                                  n.id === nodeId
                                    ? {
                                        ...n,
                                        data: {
                                          ...n.data,
                                          freshness_policy: {
                                            ...n.data.freshness_policy,
                                            maximum_lag_env_var: null,
                                          },
                                        },
                                      }
                                    : n
                                );

                                updateGraph(updatedNodes, currentProject.graph.edges);
                              }}
                              className="w-4 h-4 text-blue-600 mt-0.5"
                            />
                            <div className="flex-1">
                              <label htmlFor={`${nodeId}-lag-static`} className="text-sm text-gray-700 cursor-pointer">
                                Static value (minutes)
                              </label>
                              <input
                                type="number"
                                min="1"
                                value={node.data.freshness_policy?.maximum_lag_minutes || 60}
                                disabled={node.data.freshness_policy?.maximum_lag_env_var !== null}
                                onChange={(e) => {
                                  if (!currentProject) return;

                                  const updatedNodes = currentProject.graph.nodes.map((n) =>
                                    n.id === nodeId
                                      ? {
                                          ...n,
                                          data: {
                                            ...n.data,
                                            freshness_policy: {
                                              ...n.data.freshness_policy,
                                              maximum_lag_minutes: parseInt(e.target.value) || 60,
                                            },
                                          },
                                        }
                                      : n
                                  );

                                  updateGraph(updatedNodes, currentProject.graph.edges);
                                }}
                                className="w-full mt-1 px-2 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed"
                              />
                            </div>
                          </div>

                          {/* Radio: Environment Variable */}
                          <div className="flex items-start space-x-2">
                            <input
                              type="radio"
                              id={`${nodeId}-lag-env`}
                              name={`${nodeId}-lag-mode`}
                              checked={node.data.freshness_policy?.maximum_lag_env_var !== null}
                              onChange={() => {
                                if (!currentProject) return;

                                const updatedNodes = currentProject.graph.nodes.map((n) =>
                                  n.id === nodeId
                                    ? {
                                        ...n,
                                        data: {
                                          ...n.data,
                                          freshness_policy: {
                                            ...n.data.freshness_policy,
                                            maximum_lag_env_var: n.data.freshness_policy?.maximum_lag_env_var || 'FRESHNESS_LAG_MINUTES',
                                          },
                                        },
                                      }
                                    : n
                                );

                                updateGraph(updatedNodes, currentProject.graph.edges);
                              }}
                              className="w-4 h-4 text-blue-600 mt-0.5"
                            />
                            <div className="flex-1">
                              <label htmlFor={`${nodeId}-lag-env`} className="text-sm text-gray-700 cursor-pointer">
                                Environment variable
                              </label>
                              <input
                                type="text"
                                value={node.data.freshness_policy?.maximum_lag_env_var || ''}
                                disabled={node.data.freshness_policy?.maximum_lag_env_var === null}
                                onChange={(e) => {
                                  if (!currentProject) return;

                                  const updatedNodes = currentProject.graph.nodes.map((n) =>
                                    n.id === nodeId
                                      ? {
                                          ...n,
                                          data: {
                                            ...n.data,
                                            freshness_policy: {
                                              ...n.data.freshness_policy,
                                              maximum_lag_env_var: e.target.value,
                                            },
                                          },
                                        }
                                      : n
                                  );

                                  updateGraph(updatedNodes, currentProject.graph.edges);
                                }}
                                className="w-full mt-1 px-2 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed"
                                placeholder="FRESHNESS_LAG_MINUTES"
                              />
                            </div>
                          </div>
                        </div>

                        {/* Expected Update Schedule Section */}
                        <div className="space-y-2">
                          <label className="block text-sm font-medium text-gray-700">
                            Expected Update Schedule
                          </label>

                          {/* Radio: Static Value (cron) */}
                          <div className="flex items-start space-x-2">
                            <input
                              type="radio"
                              id={`${nodeId}-cron-static`}
                              name={`${nodeId}-cron-mode`}
                              checked={node.data.freshness_policy?.cron_env_var === null}
                              onChange={() => {
                                if (!currentProject) return;

                                const updatedNodes = currentProject.graph.nodes.map((n) =>
                                  n.id === nodeId
                                    ? {
                                        ...n,
                                        data: {
                                          ...n.data,
                                          freshness_policy: {
                                            ...n.data.freshness_policy,
                                            cron_env_var: null,
                                          },
                                        },
                                      }
                                    : n
                                );

                                updateGraph(updatedNodes, currentProject.graph.edges);
                              }}
                              className="w-4 h-4 text-blue-600 mt-0.5"
                            />
                            <div className="flex-1">
                              <label htmlFor={`${nodeId}-cron-static`} className="text-sm text-gray-700 cursor-pointer">
                                Static value (cron)
                              </label>
                              <input
                                type="text"
                                value={node.data.freshness_policy?.cron_schedule || ''}
                                disabled={node.data.freshness_policy?.cron_env_var !== null}
                                onChange={(e) => {
                                  if (!currentProject) return;

                                  const updatedNodes = currentProject.graph.nodes.map((n) =>
                                    n.id === nodeId
                                      ? {
                                          ...n,
                                          data: {
                                            ...n.data,
                                            freshness_policy: {
                                              ...n.data.freshness_policy,
                                              cron_schedule: e.target.value,
                                            },
                                          },
                                        }
                                      : n
                                  );

                                  updateGraph(updatedNodes, currentProject.graph.edges);
                                }}
                                className="w-full mt-1 px-2 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed"
                                placeholder="0 */6 * * *"
                              />
                            </div>
                          </div>

                          {/* Radio: Environment Variable */}
                          <div className="flex items-start space-x-2">
                            <input
                              type="radio"
                              id={`${nodeId}-cron-env`}
                              name={`${nodeId}-cron-mode`}
                              checked={node.data.freshness_policy?.cron_env_var !== null}
                              onChange={() => {
                                if (!currentProject) return;

                                const updatedNodes = currentProject.graph.nodes.map((n) =>
                                  n.id === nodeId
                                    ? {
                                        ...n,
                                        data: {
                                          ...n.data,
                                          freshness_policy: {
                                            ...n.data.freshness_policy,
                                            cron_env_var: n.data.freshness_policy?.cron_env_var || 'FRESHNESS_CRON_SCHEDULE',
                                          },
                                        },
                                      }
                                    : n
                                );

                                updateGraph(updatedNodes, currentProject.graph.edges);
                              }}
                              className="w-4 h-4 text-blue-600 mt-0.5"
                            />
                            <div className="flex-1">
                              <label htmlFor={`${nodeId}-cron-env`} className="text-sm text-gray-700 cursor-pointer">
                                Environment variable
                              </label>
                              <input
                                type="text"
                                value={node.data.freshness_policy?.cron_env_var || ''}
                                disabled={node.data.freshness_policy?.cron_env_var === null}
                                onChange={(e) => {
                                  if (!currentProject) return;

                                  const updatedNodes = currentProject.graph.nodes.map((n) =>
                                    n.id === nodeId
                                      ? {
                                          ...n,
                                          data: {
                                            ...n.data,
                                            freshness_policy: {
                                              ...n.data.freshness_policy,
                                              cron_env_var: e.target.value,
                                            },
                                          },
                                        }
                                      : n
                                  );

                                  updateGraph(updatedNodes, currentProject.graph.edges);
                                }}
                                className="w-full mt-1 px-2 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed"
                                placeholder="FRESHNESS_CRON_SCHEDULE"
                              />
                            </div>
                          </div>
                        </div>

                        {/* Help Text */}
                        <div className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded-md p-2">
                          Freshness policies define SLAs for data freshness. Dagster will alert if data becomes stale.
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </FreshnessPolicySection>

              {/* Delete Component Instance Button - only for non-factory components */}
              {/* What is live on Dagster+ is taken away in its code, not from here. */}
              {!sourceComponent.is_asset_factory && (!(currentProject as any)?.is_dagster_plus || (node.data as any).code_location === SANDBOX_LOCATION_NAME) && (
                <div className="border-t border-red-200 pt-4 mt-4">
                  <button
                    onClick={async () => {
                      if (!currentProject) return;

                      // Use the component_id from node.data, which contains the actual folder name
                      const componentId = node.data.component_id;
                      if (!componentId) return;
                      // Warn when other assets build on this one: removing it leaves them with a missing
                      // upstream and can stop the whole project from loading.
                      const dependents = downstreamAssetLabels(currentProject, nodeId);
                      // Jobs / schedules / sensors / checks that name this asset are updated or removed with it (otherwise
                      // they stop the whole project loading) -- list them.
                      // Bounded wait: the UI has only a handful of connections to the backend, and slow background requests (a dev server
                      // start, schema loads) can hold them all -- the confirmation must not wait on this lookup. The server
                      // applies the same cleanup when it deletes, so skipping the note only means a less detailed dialog.
                      const refInfo = await Promise.race([
                        projectsApi.assetReferences(currentProject.id, componentId).catch(() => null),
                        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
                      ]);
                      const goneWith = (refInfo?.references ?? []).filter((r) => r.removed_with_it).map((r) => r.component);
                      const updatedWith = (refInfo?.references ?? []).filter((r) => r.automation && !r.removed_with_it).map((r) => r.component);
                      const cascadeNote = goneWith.length + updatedWith.length > 0
                        ? `\n\nThis will also ${goneWith.length ? `remove ${summarizeNames(goneWith)}` : ''}${goneWith.length && updatedWith.length ? ' and ' : ''}${updatedWith.length ? `update ${summarizeNames(updatedWith)}` : ''} (they reference this asset).`
                        : '';
                      const confirmed = await confirmDialog(
                        (dependents.length > 0
                          ? `"${node.data.asset_key || node.data.label}" is used by ${dependents.length} other asset${dependents.length === 1 ? '' : 's'}: ${summarizeNames(dependents)}.\n\nIf ${dependents.length === 1 ? 'that one' : 'one of those'} can’t work without it, it is put back.\n\nUndo on the map brings it back too.`
                          : `Are you sure you want to delete "${node.data.asset_key || node.data.label}"?\n\nUndo on the map brings it back.`) + cascadeNote,
                        { title: dependents.length > 0 ? 'Delete a step others depend on?' : 'Delete this step', destructive: true }
                      );

                      if (!confirmed) return;

                      deleteStep(currentProject.id, componentId).catch((error) => {
                        console.error('Failed to delete component instance:', error);
                        loadProject(currentProject.id);
                        notify.problem(error, { title: 'Could not delete the step' });
                      });
                    }}
                    className="w-full p-3 bg-red-50 border-2 border-red-300 hover:border-red-500 hover:bg-red-100 rounded-lg transition-all group"
                  >
                    <div className="flex items-center justify-center space-x-2">
                      <Trash2 className="w-5 h-5 text-red-600 group-hover:text-red-700" />
                      <div className="text-sm font-semibold text-red-900 group-hover:text-red-950">
                        {simple ? 'Delete this step' : 'Delete Component Instance'}
                      </div>
                    </div>
                  </button>
                  <p className="text-xs text-gray-600 mt-2 text-center">
                    {simple ? 'Removes the step and its settings. Your source data is not touched.' : 'Remove this asset and its configuration permanently'}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Asset Checks Section */}
          <div className="border-t border-gray-200 pt-4 mt-4">
            <div className="flex items-center justify-between mb-2">
              <label className="block text-sm font-medium text-gray-700">
                {/* Grey, not orange: having checks is good news, and orange read as "1 problem". */}
                {simple ? 'Checks' : 'Asset Checks'} {(node.data.checks?.length ?? 0) > 0 && <span className="text-gray-500">({node.data.checks!.length})</span>}
              </label>
              {onNewPrimitiveForAsset && (
                <button
                  onClick={() => onNewPrimitiveForAsset('asset_check', node.data.asset_key || node.id)}
                  className="flex items-center space-x-1 px-2 py-1 text-xs bg-green-600 text-white rounded hover:bg-green-700"
                >
                  <Plus className="w-3 h-3" />
                  <span>Add Check</span>
                </button>
              )}
            </div>

            {node.data.checks && node.data.checks.length > 0 ? (
              <div className="space-y-2">
                {node.data.checks.map((check: any, idx: number) => {
                  const isDbtTest = check.key && (
                    check.key.includes('dbt_utils') ||
                    check.key.includes('not_null') ||
                    check.key.includes('unique') ||
                    check.key.includes('relationships') ||
                    check.key.includes('accepted_values')
                  );

                  return (
                    <div
                      key={idx}
                      className="bg-gray-50 border border-gray-200 rounded-md p-3 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="font-semibold text-gray-900 mb-1 break-words">
                            {simple ? plainCheckName(check.name) : check.name}
                          </div>
                          {check.description && (
                            <div className="text-gray-600 mb-2 break-words">
                              {(simple && plainCheckDescription(check.name)) || check.description}
                            </div>
                          )}
                          {isDbtTest && (
                            <div className="inline-flex items-center gap-1 px-2 py-0.5 bg-orange-100 text-orange-800 rounded text-xs font-medium">
                              <span>dbt test</span>
                            </div>
                          )}
                        </div>
                        <div className="flex-shrink-0 flex items-center gap-1">
                          {onOpenMonitor && (
                            <button
                              onClick={() => onOpenMonitor(node.data.asset_key || node.id, check.name)}
                              className="p-1.5 text-orange-600 hover:bg-orange-100 rounded transition-colors"
                              title="Open in Monitors"
                            >
                              <ShieldCheck className="w-4 h-4" />
                            </button>
                          )}
                          {check.source && (
                            <button
                              onClick={async () => {
                                if (!onOpenFile || !currentProject) return;

                                // For dbt tests and other primitives, use the search API to find the actual definition
                                if (isDbtTest) {
                                  try {
                                    const searchResult = await primitivesApi.searchPrimitiveDefinition(
                                      currentProject.id,
                                      'asset_check',
                                      check.name
                                    );

                                    if (searchResult.found) {
                                      // Open the file at the specific line number
                                      const filePath = searchResult.file_path;
                                      const lineNumber = searchResult.line_number;
                                      onOpenFile(`${filePath}:${lineNumber}`);
                                      return;
                                    }
                                  } catch (error) {
                                    console.error('Failed to search for primitive definition:', error);
                                    // Fall through to fallback
                                  }
                                }

                                // Fallback: open the component YAML
                                const sourcePath = check.source.split(':')[0]; // Remove line number
                                onOpenFile(sourcePath);
                              }}
                              className="p-1.5 text-orange-600 hover:bg-orange-100 rounded transition-colors"
                              title={isDbtTest ? "Open dbt test definition" : "Open source file"}
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                              </svg>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded-md p-3">
                <p>
                  Nothing is checked yet. Add a check, such as “no empty values”, and it looks at every new result.
                </p>
              </div>
            )}
          </div>

          {/* Asset Info - only show for dbt assets */}
          {sourceComponent?.component_type === 'dagster_dbt.DbtProjectComponent' && (
            <div className="text-xs text-gray-500 bg-blue-50 border border-blue-200 rounded-md p-3">
              <strong>About dbt assets:</strong> This asset is generated from a dbt model.
              Most metadata comes from your dbt project. You can add custom descriptions,
              groups, and owners here.
            </div>
          )}
        </div>

        {/* Save shows only once a field here has changed: a Save button sitting in the header all the time read as if
            something needed saving, and crowded the actions that matter (Run, Edit steps). */}
        {hasEdited && (
          <div className="flex items-center gap-2 px-4 py-3 border-t border-gray-200 bg-amber-50">
            <span className="text-xs text-amber-800 flex-1 whitespace-nowrap">Unsaved changes</span>
            <button
              onClick={() => { unsavedDetails.delete(editKey); setHasEdited(false); }}
              disabled={isSaving}
              className="px-3 py-1.5 text-sm text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50"
            >
              Discard
            </button>
            <button
              onClick={handleSaveMetadata}
              disabled={isSaving}
              className="flex items-center gap-1 px-3 py-1.5 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed"
            >
              <Save className="w-4 h-4" />
              <span>{isSaving ? 'Saving...' : 'Save changes'}</span>
            </button>
          </div>
        )}

        {/* Launchpad for asset materialization */}
        {currentProject && (
          <Launchpad
            open={showLaunchpad}
            onOpenChange={setShowLaunchpad}
            projectId={currentProject.id}
            mode="materialize"
            assetKeys={launchpadAssetKeys}
            simple={simpleLaunchpad}
            onLaunch={handleLaunchpadSubmit}
            defaultConfig={assetDefaultConfig || {}}
            configSchema={assetConfigSchema || {}}
          />
        )}

        {/* Partition Backfill modal */}
        {currentProject && isPartitioned && (
          <PartitionBackfill
            open={showBackfillModal}
            onOpenChange={setShowBackfillModal}
            projectId={currentProject.id}
            assetKey={node.data.asset_key || node.id}
            onLaunch={handleBackfillSubmit}
          />
        )}

        {/* Column-lineage overlay — universal (works for any previewed
            asset, no per-component code). Opens from the "Column
            lineage" item in the asset actions menu. */}
        {showColumnLineage && currentProject && (
          <ColumnLineageOverlay
            projectId={currentProject.id}
            assetKey={node.data.asset_key || node.id}
            onClose={() => setShowColumnLineage(false)}
          />
        )}

        {sharing && currentProject && <ShareAppDialog open onClose={() => setSharing(null)} projectId={currentProject.id} assetKey={sharing} />}

        {/* dbt authoring dialogs — only rendered for dbt assets, but
            live at the panel root so they overlay everything else. */}
        {currentProject && isDbtComponentType(sourceComponent?.component_type) && (
          <>
            <AddDbtModelDialog
              open={showAddDbtModel}
              onOpenChange={setShowAddDbtModel}
              projectId={currentProject.id}
              onCreated={async (sqlPath) => {
                // Open the newly-written SQL file in the code editor so
                // the user can keep iterating on it right away, then
                // regenerate assets so the new dbt model shows up in
                // the graph without a manual refresh.
                if (onOpenFile) onOpenFile(sqlPath);
                try {
                  await projectsApi.regenerateAssets(currentProject.id, false);
                } catch (e) {
                  console.warn('[PropertyPanel] regenerate after new dbt model failed:', e);
                }
              }}
            />
            <GitCommitDialog
              open={showGitCommit}
              onOpenChange={setShowGitCommit}
              projectId={currentProject.id}
              defaultMessage="Add new dbt model"
            />
          </>
        )}

        {/* Data Preview Modal */}
        {showDataPreview && currentProject && (
          <DataPreviewModal
            isOpen={showDataPreview}
            onClose={() => setShowDataPreview(false)}
            projectId={currentProject.id}
            assetKey={assetKey}
            assetName={node.data.label || node.id}
            onTransformerCreated={(updatedProject) => {
              // Use the updated project data from the API response
              // This avoids a race condition from reloading the project
              if (updatedProject) {
                updateGraph(updatedProject.graph.nodes, updatedProject.graph.edges);
              }
            }}
          />
        )}
      </div>
    );
  }

  // For component nodes, show a simplified view with a prominent button to open the full config modal
  if (node?.type === 'component' && onConfigureComponent) {
    const componentType = node.data.componentType || node.data.component_type || '';
    const componentName = componentType.split('.').pop() || 'Component';

    const handleDeleteNode = async () => {
      if (!currentProject) return;

      const confirmed = await confirmDialog(`Are you sure you want to delete "${node.data.label}"?`, { title: 'Delete node', destructive: true });
      if (!confirmed) return;

      // Delete the on-disk `defs/<id>/defs.yaml` first — otherwise the
      // component file lingers and the next regenerate creates `<name>_2`
      // duplicates that collide with the leftover on load. Best-effort;
      // if there's nothing to delete we still want the JSON cleanup to run.
      const componentId = node.data?.component_id || nodeId;
      try {
        await projectsApi.deleteComponentInstance(currentProject.id, componentId);
      } catch (e: any) {
        if (e?.response?.status !== 404) {
          console.error('Failed to delete component instance:', e);
        }
      }

      // Remove the node from the graph
      const updatedNodes = currentProject.graph.nodes.filter((n) => n.id !== nodeId);
      // Remove all edges connected to this node
      const updatedEdges = currentProject.graph.edges.filter(
        (edge) => edge.source !== nodeId && edge.target !== nodeId
      );

      updateGraph(updatedNodes, updatedEdges);

      // Also remove from components list if it exists
      const updatedComponents = currentProject.components.filter((c) => c.id !== nodeId);
      if (updatedComponents.length !== currentProject.components.length) {
        // Component was in the list, update it
        projectsApi.updateProject(currentProject.id, {
          components: updatedComponents,
        });
      }
    };

    return (
      <div className="h-full flex flex-col">
        <div className="p-4 border-b border-gray-200">
          <h2 className="text-lg font-semibold text-gray-900">Component Node</h2>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* Component Info */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Label
            </label>
            <div className="px-3 py-2 text-sm bg-gray-50 border border-gray-200 rounded-md text-gray-900">
              {node.data.label}
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Component Type
            </label>
            <div className="px-3 py-2 text-sm bg-gray-50 border border-gray-200 rounded-md text-gray-900 font-mono">
              {componentType}
            </div>
          </div>

          {/* Dependencies */}
          {node.data.deps && node.data.deps.length > 0 && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Dependencies
              </label>
              <div className="space-y-1">
                {node.data.deps.map((dep: string, idx: number) => (
                  <div
                    key={idx}
                    className="px-2 py-1 text-xs bg-blue-50 border border-blue-200 rounded text-blue-700 font-mono"
                  >
                    {dep}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Prominent Configure Button */}
          <div className="border-t border-gray-200 pt-4 mt-6">
            <button
              onClick={() => {
                // Find the component in the project or create one from node data
                const existingComponent = currentProject?.components.find((c) => c.id === node.id);
                const componentToEdit = existingComponent ? {
                  ...existingComponent,
                  // Merge in the latest data from the node (e.g., updated deps from edges)
                  attributes: {
                    ...existingComponent.attributes,
                    ...node.data,
                    deps: node.data.deps || existingComponent.attributes.deps || [],
                  },
                } : {
                  // Create a new component from node data
                  id: node.id,
                  component_type: node.data.componentType || node.data.component_type || 'dagster.PythonScriptComponent',
                  type: node.data.componentType || node.data.component_type || 'dagster.PythonScriptComponent',
                  label: node.data.label || 'New Component',
                  attributes: {
                    deps: node.data.deps || [],
                    ...node.data.attributes,
                  },
                  is_asset_factory: false,
                };
                onConfigureComponent(componentToEdit);
              }}
              className="w-full p-4 bg-gradient-to-br from-blue-50 to-purple-50 border-2 border-blue-300 hover:border-blue-500 rounded-lg transition-all group"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-3">
                  <div className="p-2 bg-blue-500 rounded-lg group-hover:bg-blue-600 transition-colors">
                    <Settings className="w-5 h-5 text-white" />
                  </div>
                  <div className="text-left">
                    <div className="text-base font-semibold text-blue-900">
                      Configure Component
                    </div>
                    <div className="text-xs text-blue-600 mt-0.5">
                      Set properties, dependencies, and advanced options
                    </div>
                  </div>
                </div>
                <div className="text-blue-600 group-hover:text-blue-700">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                </div>
              </div>
            </button>
            <p className="text-xs text-gray-600 mt-3 text-center">
              The configuration modal provides access to all component settings including nested object fields and advanced options
            </p>
          </div>

          {/* Info about the component */}
          {componentSchema && componentSchema.description && (
            <div className="text-sm text-gray-600 bg-blue-50 border border-blue-200 rounded-md p-3 mt-4">
              <strong className="text-blue-900">About {componentName}:</strong>
              <p className="mt-1">{componentSchema.description}</p>
            </div>
          )}

          {/* Delete Button -- suppressed for Dagster+ cloud projects.
              Deleting a cloud-derived asset here would remove it from
              the local graph copy but the next hydrate would bring it
              back (source of truth is the deployment). Better to hide
              the option than mislead. */}
          {!(currentProject as any)?.is_dagster_plus && (
            <div className="border-t border-red-200 pt-4 mt-6">
              <button
                onClick={handleDeleteNode}
                className="w-full p-3 bg-red-50 border-2 border-red-300 hover:border-red-500 hover:bg-red-100 rounded-lg transition-all group"
              >
                <div className="flex items-center justify-center space-x-2">
                  <Trash2 className="w-5 h-5 text-red-600 group-hover:text-red-700" />
                  <div className="text-sm font-semibold text-red-900 group-hover:text-red-950">
                    Delete Component
                  </div>
                </div>
              </button>
              <p className="text-xs text-gray-600 mt-2 text-center">
                Remove from canvas and delete all connections (or press Delete/Backspace key)
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }

  // If not a component node or no configure callback, show nothing
  return null;
}

/** Folds its children under "More details" (closed) when collapsed; otherwise renders them as they are. */
function MoreDetails({ collapsed, children }: { collapsed: boolean; children: React.ReactNode }) {
  if (!collapsed) return <>{children}</>;
  return (
    <details className="group rounded-md border border-gray-200">
      <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">More details</summary>
      <div className="space-y-4 px-3 pb-3 pt-1">{children}</div>
    </details>
  );
}

/** Plain descriptions for the same built-in checks; undefined keeps the original. */
function plainCheckDescription(name: string): string | undefined {
  if (/column_schema_change/.test(name)) return 'After each run, compares the columns with the previous run and warns if any were added, removed or changed type.';
  return undefined;
}

/** Plain names for checks Dagster or Eric's component library add by themselves. */
function plainCheckName(name: string): string {
  if (/column_schema_change/.test(name)) return 'Tells you if the columns change';
  if (/freshness/.test(name)) return 'Tells you if the data gets out of date';
  return name.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}
