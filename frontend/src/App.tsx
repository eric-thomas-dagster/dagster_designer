import { packagesReady } from '@/lib/installViaCli';
import { dropNewStep, expectSteps, readNewStep } from '@/lib/stepEdits';
import { showOnMap, withNewStep } from '@/lib/newStep';
import { setUpOn } from '@/lib/componentGroups';
import { getMapDrop, setMapDrop } from './lib/mapEdits';
import { movesLines } from './lib/movesLines';
import { useState, useEffect, useRef, useMemo, lazy, Suspense } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Tooltip from '@radix-ui/react-tooltip';
import { useQueryClient, useQuery } from '@tanstack/react-query';
import { GraphEditor } from './components/GraphEditor';
import { Library } from './components/Library';
import { ComponentPalette } from './components/ComponentPalette';
import { ProjectComponentsList } from './components/ProjectComponentsList';
import { useDeletedProject } from './hooks/useDeletedProject';
import type { IngestionPrefill } from './lib/ingestionWizardFlow';
import { isReplicationType } from './lib/replicationWizardFlow';
import { ClassifierConfigStep, CLASSIFIER_TYPE_CONFIG } from './components/ClassifierConfigStep';
// Lazy: pulls in ModelMetricsView -> recharts (5.2MB package) via its own
// eager import, a second path into the main bundle alongside
// AssetDetailPage's inline "Model" tab. Only opened as a modal from a
// specific action, never on first paint.
const ModelEvaluationPanel = lazy(() =>
  import('./components/ModelEvaluationPanel').then((m) => ({ default: m.ModelEvaluationPanel }))
);
import { extractComponentId } from '@/lib/componentId';
import { fitsKnowledgeBaseForm } from '@/lib/guidedEdit';
import { PropertyPanel } from './components/PropertyPanel';
import { ProjectManager } from './components/ProjectManager';
import { WelcomeScreen } from './components/WelcomeScreen';
// Lazy: pulls in Monaco (+ the embedded terminal's xterm) -- together a
// large chunk of the app's single eager bundle, for a tab most sessions
// never open. Loaded on first visit to the Code tab instead of on every
// app launch.
const CodeEditor = lazy(() =>
  import('./components/CodeEditor').then((m) => ({ default: m.CodeEditor }))
);
import { DagsterStartupModal } from './components/DagsterStartupModal';
import type { Tab as AssetDetailTab } from './components/AssetDetailPage';
import { AiFixPanel } from './components/AiFixPanel';
import { registerRunOpener, registerRunsListOpener } from './lib/runLink';
import { DagsterCloudChip } from './components/DagsterCloudChip';
import { SandboxStatusPill, pillLabel as sandboxPillLabel } from './components/SandboxStatusPill';
import { useDesignerLoc } from './hooks/useDesignerLoc';
import type { ConfigureAuthoringPayload } from './components/AddComponentModal';
import { useDrafts } from './hooks/useDrafts';
import { NotificationHost, notify, confirmDialog, ExplainErrorButton } from './components/Notifications';
import { QuickScheduleDialog, type QuickSchedulePlan } from './components/QuickScheduleDialog';
import { SANDBOX_LOCATION, type PickableAsset } from './lib/quickSchedule';
import { friendlyError } from '@/lib/friendlyError';
import { SettingsHost, openSettings } from './components/SettingsDialog';
import { HelpHost, HelpMenuButton } from './components/HelpHost';
import { TourHost } from './components/TourHost';
import { pickTourAsset } from './lib/tour';
import { cycleTab } from './lib/shortcuts';
import { PreferencesHost, openPreferences } from './components/PreferencesDialog';
import { useProjectStore } from './hooks/useProject';
import { useRunNotifications } from './hooks/useRunNotifications';
import { useBackgroundMode } from './hooks/useBackgroundMode';
import { useSimpleMode } from './hooks/useSimpleMode';
import { Term } from './components/Term';
import { buildNavGroups, navDescription } from './lib/simpleMode';
import { setActiveTabGlobal } from './services/activeTab';
import { onMenuAction, onQuitRequested, onBackendReady, confirmQuit, openExternalUrl, getPlatform, isTauri } from './services/tauri';
import { WindowsCaptionButtons } from './components/WindowsCaptionButtons';
import { hasUnsavedChanges } from './hooks/useUnsavedChanges';
import { Bot, Network, Plug, FileCode, Zap, Package, ExternalLink, Settings, SlidersHorizontal, Workflow, ChevronDown, Skull, AlertTriangle, X, Loader2, CheckCircle, XCircle, PanelLeftClose, PanelLeft, Clock, Play, Radar, Timer, Download, Database, ShieldCheck, Cloud, Bell, BarChart3, Sparkles, Send } from 'lucide-react';
import { projectsApi as _projectsApi } from './services/api';
import { dagsterUIApi, projectsApi, filesApi, primitivesApi, dagsterPlusOrgBaseUrl, assetsApi } from './services/api';
import { subscribeRecipeEditor, type ExistingPipeline } from './lib/recipeEditor';
import type { WarehouseDialect } from './lib/recipeOps';
import type { ComponentInstance } from './types';
import { API_BASE } from '@/services/api';
import { dbg } from '@/lib/debug';
import { lazyComponent, lazyPage } from './lib/lazyComponent';
import { DropImportOverlay } from './components/DropImportOverlay';
import { DeepLinkHost } from './components/DeepLinkHost';
import { LiveRefreshHost } from './components/LiveRefreshHost';
import { AgentWatch } from './components/AgentWatch';
import { AskWhatGoesIn } from './components/AgentRun';
import { OpenFromOsHost } from './components/OpenFromOsHost';
import { PROJECT_SYNCED_EVENT, type ProjectSyncedDetail } from './lib/liveRefresh';

// Screens and dialogs load their code the first time they open, which keeps the first load small.
const ComponentConfigModal = lazyComponent(() => import('./components/ComponentConfigModal'), 'ComponentConfigModal');
const AgentPipelineBuilder = lazyComponent(() => import('./components/AgentPipelineBuilder'), 'AgentPipelineBuilder');
const DocumentExtractionReview = lazyComponent(() => import('./components/DocumentExtractionReview'), 'DocumentExtractionReview');
const DocumentExtractorConfigStep = lazyComponent(() => import('./components/DocumentExtractorConfigStep'), 'DocumentExtractorConfigStep');
const OcrExtractorConfigStep = lazyComponent(() => import('./components/OcrExtractorConfigStep'), 'OcrExtractorConfigStep');
const IngestionWizard = lazyComponent(() => import('./components/IngestionWizard'), 'IngestionWizard');
const ReplicationWizard = lazyComponent(() => import('./components/ReplicationWizard'), 'ReplicationWizard');
const ClassificationReview = lazyComponent(() => import('./components/ClassificationReview'), 'ClassificationReview');
const JoinConfigStep = lazyComponent(() => import('./components/JoinConfigStep'), 'JoinConfigStep');
const VideoSceneConfigStep = lazyComponent(() => import('./components/VideoSceneConfigStep'), 'VideoSceneConfigStep');
const VideoFrameExtractConfigStep = lazyComponent(() => import('./components/VideoFrameExtractConfigStep'), 'VideoFrameExtractConfigStep');
const VideoAudioExtractConfigStep = lazyComponent(() => import('./components/VideoAudioExtractConfigStep'), 'VideoAudioExtractConfigStep');
const VideoMetadataConfigStep = lazyComponent(() => import('./components/VideoMetadataConfigStep'), 'VideoMetadataConfigStep');
const AudioDiarizedConfigStep = lazyComponent(() => import('./components/AudioDiarizedConfigStep'), 'AudioDiarizedConfigStep');
const AudioTranscriberConfigStep = lazyComponent(() => import('./components/AudioTranscriberConfigStep'), 'AudioTranscriberConfigStep');
const MlflowInferenceConfigStep = lazyComponent(() => import('./components/MlflowInferenceConfigStep'), 'MlflowInferenceConfigStep');
const AutoMLConfigStep = lazyComponent(() => import('./components/AutoMLConfigStep'), 'AutoMLConfigStep');
const LlmJudgeConfigStep = lazyComponent(() => import('./components/LlmJudgeConfigStep'), 'LlmJudgeConfigStep');
const ContextEngineeringConfigStep = lazyComponent(() => import('./components/ContextEngineeringConfigStep'), 'ContextEngineeringConfigStep');
const AgentsPage = lazyPage(() => import('./components/AgentsPage'), 'AgentsPage');
const AiMlHub = lazyPage(() => import('./components/AiMlHub'), 'AiMlHub');
const ActivatePanel = lazyPage(() => import('./components/ActivatePanel'), 'ActivatePanel');
const TemplateBuilder = lazyPage(() => import('./components/TemplateBuilder'), 'TemplateBuilder');
const PrimitivesManager = lazyPage(() => import('./components/PrimitivesManager'), 'PrimitivesManager');
const ResourcesManager = lazyPage(() => import('./components/ResourcesManager'), 'ResourcesManager');
const PipelineBuilder = lazyPage(() => import('./components/PipelineBuilder'), 'PipelineBuilder');
const AssetDetailPage = lazyPage(() => import('./components/AssetDetailPage'), 'AssetDetailPage');
const AlertsPanel = lazyPage(() => import('./components/AlertsPanel'), 'AlertsPanel');
const RunsPanel = lazyPage(() => import('./components/RunsPanel'), 'RunsPanel');
const DataPreviewModal = lazyComponent(() => import('./components/DataPreviewModal'), 'DataPreviewModal');
const GitCommitDialog = lazyComponent(() => import('./components/GitCommitDialog'), 'GitCommitDialog');
const PublishServerlessDialog = lazyComponent(() => import('./components/PublishServerlessDialog'), 'PublishServerlessDialog');
const AddMonitorDialog = lazyComponent(() => import('./components/AddMonitorDialog'), 'AddMonitorDialog');
const AddComponentModal = lazyComponent(() => import('./components/AddComponentModal'), 'AddComponentModal');
const DraftsPanel = lazyComponent(() => import('./components/DraftsPanel'), 'DraftsPanel');
const IngestionsPanel = lazyPage(() => import('./components/IngestionsPanel'), 'IngestionsPanel');
const InsightsPanel = lazyPage(() => import('./components/InsightsPanel'), 'InsightsPanel');
const DbtPanel = lazyPage(() => import('./components/DbtPanel'), 'DbtPanel');
const MonitorsPanel = lazyPage(() => import('./components/MonitorsPanel'), 'MonitorsPanel');
const AiAssistantPanel = lazyComponent(() => import('./components/AiAssistantPanel'), 'AiAssistantPanel');

function BrandMark() {
  const [failed, setFailed] = useState(false);
  if (!failed) {
    return (
      <img
        src="/dagster-logo.svg"
        alt="Dagster"
        className="w-7 h-7 flex-shrink-0"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <svg
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      className="w-7 h-7 rounded bg-primary p-1 flex-shrink-0"
      aria-label="Dagster"
    >
      <rect x="3" y="4" width="12" height="3" rx="1" fill="white" />
      <rect x="6" y="10.5" width="12" height="3" rx="1" fill="white" opacity="0.85" />
      <rect x="3" y="17" width="12" height="3" rx="1" fill="white" opacity="0.7" />
    </svg>
  );
}

interface StatusStripProps {
  dependencyInstallStatus: string;
  dependencyInstallError: string | null;
  dependencyInstallOutput: string | null;
  onViewDependencyDetails: () => void;
  onDismissDependency: () => void;
  assetGenerationStatus: string;
  assetGenerationError: string | null;
  onDismissAssetGen: () => void;
  devServerStartStatus: string;
  devServerStartError: string | null;
  onDismissDevServerStart: () => void;
  validationStatus: string;
  validationError: string | null;
  onDismissValidation: () => void;
  validationFallback: boolean;
  onViewValidationDetails: () => void;
  onDismissValidationFallback: () => void;
  isValidating: boolean;
}

/** A status-strip error's raw text as one plain sentence + next step (the raw text stays in the hover title). */
function friendlyDetail(raw?: string | null): { detail?: string | null; rawDetail?: string } {
  if (!raw) return { detail: raw };
  const f = friendlyError(raw);
  return { detail: f.kind === 'unknown' ? f.summary : `${f.summary} ${f.hint}`, rawDetail: raw };
}

function StatusStrip(props: StatusStripProps) {
  const items: Array<{
    key: string;
    kind: 'progress' | 'success' | 'error' | 'warning';
    label: string;
    detail?: string | null;
    /** Raw error text behind `detail`: shown on hover and offered to "Explain this error". */
    rawDetail?: string;
    actionLabel?: string;
    onAction?: () => void;
    onDismiss?: () => void;
    dismissable: boolean;
  }> = [];

  if (props.dependencyInstallStatus === 'installing') {
    items.push({
      key: 'dep-install',
      kind: 'progress',
      label: 'Installing what this project needs',
      detail: 'In the background; you can carry on',
      actionLabel: props.dependencyInstallOutput ? 'Details' : undefined,
      onAction: props.dependencyInstallOutput ? props.onViewDependencyDetails : undefined,
      dismissable: false,
    });
  } else if (props.dependencyInstallStatus === 'success') {
    items.push({
      key: 'dep-install',
      kind: 'success',
      label: 'Everything is installed',
      actionLabel: props.dependencyInstallOutput ? 'Details' : undefined,
      onAction: props.dependencyInstallOutput ? props.onViewDependencyDetails : undefined,
      onDismiss: props.onDismissDependency,
      dismissable: true,
    });
  } else if (props.dependencyInstallStatus === 'error') {
    items.push({
      key: 'dep-install',
      kind: 'error',
      label: 'Installing what this project needs failed',
      ...friendlyDetail(props.dependencyInstallError),
      actionLabel: props.dependencyInstallOutput ? 'Details' : undefined,
      onAction: props.dependencyInstallOutput ? props.onViewDependencyDetails : undefined,
      onDismiss: props.onDismissDependency,
      dismissable: true,
    });
  }

  if (props.assetGenerationStatus === 'generating') {
    items.push({
      key: 'asset-gen',
      kind: 'progress',
      label: 'Reading your steps',
      detail: 'Usually under a minute; larger projects can take a few',
      dismissable: false,
    });
  } else if (props.assetGenerationStatus === 'success') {
    items.push({
      key: 'asset-gen',
      kind: 'success',
      label: 'Your steps are ready',
      onDismiss: props.onDismissAssetGen,
      dismissable: true,
    });
  } else if (props.assetGenerationStatus === 'error') {
    items.push({
      key: 'asset-gen',
      kind: 'error',
      label: 'Reading your steps failed',
      ...friendlyDetail(props.assetGenerationError),
      onDismiss: props.onDismissAssetGen,
      dismissable: true,
    });
  }

  if (props.devServerStartStatus === 'starting') {
    items.push({
      key: 'dev-server',
      kind: 'progress',
      label: 'Starting Dagster in the background',
      detail: 'Needed to run your pipeline and see its history. Usually 5-15 seconds, longer for a big project.',
      dismissable: false,
    });
  } else if (props.devServerStartStatus === 'success') {
    items.push({
      key: 'dev-server',
      kind: 'success',
      label: 'Dagster is running',
      onDismiss: props.onDismissDevServerStart,
      dismissable: true,
    });
  } else if (props.devServerStartStatus === 'error') {
    items.push({
      key: 'dev-server',
      kind: 'error',
      label: 'The local Dagster server did not start',
      ...friendlyDetail(props.devServerStartError),
      onDismiss: props.onDismissDevServerStart,
      dismissable: true,
    });
  }

  if (props.validationStatus === 'validating') {
    items.push({ key: 'validate', kind: 'progress', label: 'Validating project', dismissable: false });
  } else if (props.validationStatus === 'error') {
    items.push({
      key: 'validate',
      kind: 'error',
      label: 'Validation failed',
      detail: props.validationError,
      onDismiss: props.onDismissValidation,
      dismissable: true,
    });
  }

  if (props.validationFallback) {
    items.push({
      key: 'validation-fallback',
      kind: 'warning',
      label: 'Project validation failed',
      actionLabel: props.isValidating ? 'Loading…' : 'View details',
      onAction: props.isValidating ? undefined : props.onViewValidationDetails,
      onDismiss: props.onDismissValidationFallback,
      dismissable: true,
    });
  }

  if (items.length === 0) return null;

  const kindStyles: Record<'progress' | 'success' | 'error' | 'warning', { icon: typeof Loader2; iconClass: string; badgeClass: string }> = {
    progress: { icon: Loader2, iconClass: 'text-primary animate-spin', badgeClass: 'bg-primary/5 border-primary/20 text-gray-800' },
    success: { icon: CheckCircle, iconClass: 'text-emerald-600', badgeClass: 'bg-emerald-50 border-emerald-200 text-emerald-900' },
    error: { icon: XCircle, iconClass: 'text-red-600', badgeClass: 'bg-red-50 border-red-200 text-red-900' },
    warning: { icon: AlertTriangle, iconClass: 'text-amber-600', badgeClass: 'bg-amber-50 border-amber-200 text-amber-900' },
  };

  return (
    <div data-notice className="flex-shrink-0 border-t border-gray-200 bg-white px-4 py-1.5 flex items-center gap-2 overflow-x-auto">
      {items.map((item) => {
        const s = kindStyles[item.kind];
        const Icon = s.icon;
        return (
          <div
            key={item.key}
            className={`flex items-center gap-2 px-2.5 py-1 rounded-md border text-xs ${s.badgeClass}`}
          >
            <Icon className={`w-3.5 h-3.5 flex-shrink-0 ${s.iconClass}`} />
            <span className="font-medium whitespace-nowrap">{item.label}</span>
            {item.detail && (
              <span className="text-gray-500 truncate max-w-xs" title={item.rawDetail ? `${item.detail}\n\n${item.rawDetail}` : undefined}>{item.detail}</span>
            )}
            {item.rawDetail && item.kind === 'error' && <ExplainErrorButton text={`${item.label}\n\n${item.rawDetail}`} />}
            {item.actionLabel && item.onAction && (
              <button
                onClick={item.onAction}
                className="underline hover:no-underline font-medium"
              >
                {item.actionLabel}
              </button>
            )}
            {item.dismissable && item.onDismiss && (
              <button
                onClick={item.onDismiss}
                className="text-gray-400 hover:text-gray-600"
                aria-label="Dismiss"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Left-to-right order of the nav rail, for Cmd/Ctrl+Alt+Arrow section cycling. Tabs a project doesn't show are skipped.
const SECTION_ORDER = ['assets', 'ingestions', 'agents', 'ai-ml', 'activate', 'dbt', 'monitors', 'alerts', 'runs', 'pipelines', 'primitives', 'library', 'code', 'resources'] as const;

// A dismissed "Project validation failed" notice stays dismissed, across reloads, until the project's error changes.
const validationDismissKey = (projectId: string) => `validationDismissed.${projectId}`;
function rememberValidationDismissal(projectId: string | undefined, error: string | undefined) {
  if (!projectId) return;
  try { localStorage.setItem(validationDismissKey(projectId), error ?? ''); } catch { /* ignore */ }
}
function validationErrorWasDismissed(projectId: string | undefined, error: string | undefined): boolean {
  if (!projectId) return false;
  try { return localStorage.getItem(validationDismissKey(projectId)) === (error ?? ''); } catch { return false; }
}

function App() {
  useRunNotifications();
  useBackgroundMode();
  const { simple: simpleMode, showAdvanced, advanced: showAdvancedFeatures, setShowAdvanced: setShowAdvancedPref } = useSimpleMode();
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [editingComponent, setEditingComponent] = useState<ComponentInstance | null>(null);
  // Bumped to remount the open component form with the values now on disk (live refresh, see LiveRefreshHost).
  const [editingFormVersion, setEditingFormVersion] = useState(0);
  const editingComponentRef = useRef(editingComponent);
  editingComponentRef.current = editingComponent;
  useEffect(() => {
    const onSynced = (event: Event) => {
      const { updated, removed } = (event as CustomEvent<ProjectSyncedDetail>).detail;
      const open = editingComponentRef.current;
      if (!open) return;
      if (removed.includes(open.id)) {
        notify.warning(`"${open.label || open.id}" was deleted outside Designer while its form is open. Saving would add it back.`, 10_000);
      } else if (updated.includes(open.id)) {
        notify.info(`"${open.label || open.id}" changed outside Designer while its form is open. Saving keeps what's in the form.`, {
          durationMs: 15_000,
          action: {
            label: 'Load the new values',
            onClick: () => {
              const fresh = useProjectStore.getState().currentProject?.components.find((c) => c.id === open.id);
              if (fresh) {
                setEditingComponent(fresh);
                setEditingFormVersion((v) => v + 1);
              }
            },
          },
        });
      }
    };
    window.addEventListener(PROJECT_SYNCED_EVENT, onSynced);
    return () => window.removeEventListener(PROJECT_SYNCED_EVENT, onSynced);
  }, []);
  // Schedules/sensors/jobs opened for editing from the Automations tab have
  // no asset-graph node for handleSaveComponent's usual source-path lookup
  // (component_id -> node.data.source) -- ComponentConfigModal's onSave
  // rebuilds a brand-new ComponentInstance from scratch (confirmed reading
  // its own save handler: only `id` survives the round-trip, nothing else
  // on the object passed in), so this keyed-by-id ref is the one thing
  // that DOES survive to let handleSaveComponent find the real file and a
  // same-shape "before" snapshot to diff against.
  const primitiveSourceRef = useRef<Map<string, { sourceFile: string; originalAttributes: Record<string, any> }>>(new Map());
  // Bridge from ComponentConfigModal's "Edit with Genie" button (shown
  // only for AGENTIC_PIPELINE_FAMILY components) to AgentPipelineBuilder
  // in edit mode -- see editingComponent prop there.
  const [genieEditTarget, setGenieEditTarget] = useState<ComponentInstance | null>(null);
  // Bridge from ComponentConfigModal's "Review extractions" button (shown
  // only for DOCUMENT_EXTRACTOR_FAMILY components) to
  // DocumentExtractionReview -- reviews THIS instance's own output asset.
  const [reviewExtractionsTarget, setReviewExtractionsTarget] = useState<ComponentInstance | null>(null);
  const [reviewClassificationTarget, setReviewClassificationTarget] = useState<ComponentInstance | null>(null);
  const [reviewScenesTarget, setReviewScenesTarget] = useState<ComponentInstance | null>(null);
  const [reviewTranscriptsTarget, setReviewTranscriptsTarget] = useState<ComponentInstance | null>(null);
  const [reviewPredictionsTarget, setReviewPredictionsTarget] = useState<ComponentInstance | null>(null);
  const [evaluationTarget, setEvaluationTarget] = useState<ComponentInstance | null>(null);
  // Set when the graph toolbar's Transform UI hands off a just-created
  // transformer asset to "train a model on this" -- opens AutoMLConfigStep
  // fresh (not editing an existing component) pre-seeded with the new
  // asset as its upstream.
  const [pendingAutoMLUpstreamAssetKey, setPendingAutoMLUpstreamAssetKey] = useState<string | null>(null);
  // Same idea as the AutoML handoff above, for the Transform UI's "Join
  // in another asset" prompt.
  const [pendingJoinLeftAssetKey, setPendingJoinLeftAssetKey] = useState<string | null>(null);
  const [reviewJudgmentsTarget, setReviewJudgmentsTarget] = useState<ComponentInstance | null>(null);
  const [reviewKnowledgeBaseTarget, setReviewKnowledgeBaseTarget] = useState<ComponentInstance | null>(null);
  const [addingComponentType, setAddingComponentTypeRaw] = useState<string | null>(null);
  const [addingAttributes, setAddingAttributes] = useState<Record<string, any> | undefined>();
  const setAddingComponentType = (type: string | null, attributes?: Record<string, any>) => {
    setAddingAttributes(type ? attributes : undefined);
    setAddingComponentTypeRaw(type);
  };
  // A source just picked in "Add data": opens the guided ingestion wizard (which can hand off to the full form).
  const [ingestionWizardType, setIngestionWizardTypeRaw] = useState<string | null>(null);
  // Starting values from describe-to-fill, carried to the wizard that opens next.
  const [ingestionPrefill, setIngestionPrefill] = useState<IngestionPrefill | null>(null);
  const setIngestionWizardType = (type: string | null, prefill?: IngestionPrefill) => {
    setIngestionPrefill(type ? prefill ?? null : null);
    setIngestionWizardTypeRaw(type);
  };
  const [sideTab, setSideTab] = useState<'add' | 'steps'>('add');
  // GraphEditor's graph/catalog toggle is lifted here so App can hide
  // the Project Components sidebar in catalog mode (it only applies to
  // the DAG view -- catalog is a searchable table with no drop zone).
  const [assetsViewMode, setAssetsViewMode] = useState<'graph' | 'catalog'>('graph');
  // Ribbon host node -- GraphEditor portals its ribbon here so it spans
  // full width above the sidebar + graph + property panel (i.e. stops
  // shifting position when the property panel opens on the right).
  const [assetsRibbonHost, setAssetsRibbonHost] = useState<HTMLDivElement | null>(null);
  // Node id currently opened in the full-screen AssetDetailPage.
  // Triggered from catalog rows and the "View full details" button in
  // the PropertyPanel; null means the overlay is closed.
  const [detailNodeId, setDetailNodeId] = useState<string | null>(null);
  // Which tab AssetDetailPage should open on -- set alongside detailNodeId
  // when a caller wants to land somewhere other than Overview (e.g.
  // drilling into an asset's Insights tab from the deployment-level
  // Insights page). Cleared whenever the overlay closes.
  const [detailInitialTab, setDetailInitialTab] = useState<AssetDetailTab | undefined>(undefined);
  const [activeMainTab, setActiveMainTabState] = useState('assets');
  // Also broadcasts to the module-level activeTab store so page components
  // can tell whether they're the one currently visible (for usePageActions)
  // without this being threaded through as a prop everywhere.
  const activeMainTabRef = useRef(activeMainTab);
  activeMainTabRef.current = activeMainTab;
  const setActiveMainTab = (tab: string) => {
    setActiveMainTabState(tab);
    setActiveTabGlobal(tab);
  };
  // Deep-link into the Runs tab from elsewhere (e.g. a materialization
  // event in AssetDetailPage's Events tab) -- seeds RunsPanel's initial
  // selection so it opens straight to that run instead of the list.
  const [runToOpen, setRunToOpen] = useState<string | null>(null);
  // The installed build's real version (stamped per release), not a hard-coded label.
  const [appVersion, setAppVersion] = useState('0.1');
  useEffect(() => {
    import('@tauri-apps/api/app').then((m) => m.getVersion()).then(setAppVersion).catch(() => { /* browser dev: keep the default */ });
  }, []);
  const [runsFilter, setRunsFilter] = useState<{ tagKey?: string; tagValue?: string } | null>(null);
  const handleOpenRun = (runId: string) => {
    setRunToOpen(runId);
    setActiveMainTab('runs');
  };
  // Let the API layer open a run too (the "View run" action on the toast shown when
  // a materialization starts) -- see lib/runLink.ts.
  useEffect(() => registerRunOpener(handleOpenRun), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const open = (e: Event) => setActiveMainTab((e as CustomEvent<string>).detail);
    window.addEventListener('designer:open-tab', open);
    return () => window.removeEventListener('designer:open-tab', open);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setActiveMainTab only sets state
  }, []);
  useEffect(
    () => registerRunsListOpener((filter) => { setRunToOpen(null); setRunsFilter(filter ?? null); setActiveMainTab('runs'); }),
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // Same idea, for jumping from an asset's checks list (Property Panel) to
  // that check's row in the Monitors tab instead of just opening its code.
  const [monitorToOpen, setMonitorToOpen] = useState<{ assetKey: string; checkName: string } | null>(null);
  const handleOpenMonitor = (assetKey: string, checkName: string) => {
    setMonitorToOpen({ assetKey, checkName });
    setActiveMainTab('monitors');
  };
  // Radix's Tabs.onValueChange only fires when the clicked trigger's value
  // differs from the current one -- re-clicking the already-active nav item
  // is a no-op by default, so a user drilled into a detail view (a specific
  // run, a specific monitor) who clicks that same nav item again to "go
  // back to the list" saw nothing happen. Each nav trigger's onClick bumps
  // this counter unconditionally; panels with no lifted-up "selected item"
  // state key off it to force a remount back to their default/list view.
  const [tabResetNonce, setTabResetNonce] = useState<Record<string, number>>({});
  const handleNavClick = (value: string) => {
    if (value !== activeMainTab) return;
    if (value === 'assets') {
      setDetailNodeId(null);
      setDetailInitialTab(undefined);
      return;
    }
    if (value === 'runs') setRunToOpen(null);
    setTabResetNonce((prev) => ({ ...prev, [value]: (prev[value] || 0) + 1 }));
  };
  const [templateBuilderTab, setTemplateBuilderTab] = useState<string | null>(null);
  // Windows gets its own drawn caption buttons (see WindowsCaptionButtons)
  // since it has no macOS-style overlay title bar mode -- null until this
  // resolves means they simply don't render for a tick on launch rather
  // than flashing the wrong platform's chrome.
  const [platform, setPlatform] = useState<string | null>(null);
  useEffect(() => { getPlatform().then(setPlatform); }, []);
  // On desktop, the Python backend starts asynchronously after the window
  // opens (see main.rs). Track readiness so we can show a startup splash
  // rather than a blank/broken UI while uv/Python initialises.
  const [backendReady, setBackendReady] = useState(!isTauri);
  useEffect(() => {
    if (!isTauri) return;
    const unlistenPromise = onBackendReady(() => setBackendReady(true));
    return () => { unlistenPromise.then((fn) => fn()); };
  }, []);
  const [templateBuilderAssetKey, setTemplateBuilderAssetKey] = useState<string | null>(null);
  // "New asset check" routes to the Monitors wizard instead of
  // TemplateBuilder's own asset-check generator -- that generator writes
  // a much weaker check (see AssetCheckComponent) and the two flows can
  // silently create duplicate/conflicting checks on the same asset with
  // no cross-linking between them.
  const [addMonitorOpen, setAddMonitorOpen] = useState(false);
  const [addMonitorInitialAsset, setAddMonitorInitialAsset] = useState<string | undefined>(undefined);
  const openNewPrimitive = (category: string, assetKey?: string) => {
    if (category === 'asset_check') {
      setAddMonitorInitialAsset(assetKey);
      setAddMonitorOpen(true);
      return;
    }
    if (assetKey) setTemplateBuilderAssetKey(assetKey);
    setTemplateBuilderTab(category);
  };
  const [primitiveToOpen, setPrimitiveToOpen] = useState<{ category: string; name: string; assetKey?: string } | null>(null);
  const [addComponentOpen, setAddComponentOpen] = useState(false);
  const [quickScheduleOpen, setQuickScheduleOpen] = useState(false);
  const [sandboxAssetKeys, setSandboxAssetKeys] = useState<string[]>([]);
  const [addComponentProducesFilter, setAddComponentProducesFilter] = useState<any[] | undefined>(undefined);
  const [draftsPanelOpen, setDraftsPanelOpen] = useState(false);
  // Header-level "Deploy"/"Push to GitHub" — reported as hidden when
  // buried in ProjectManager's "..." Actions menu (local projects) and
  // inside the Sandbox pill's popover (Dagster+ serverless publish).
  // Surfaced as its own always-visible header control instead.
  const [headerGitCommitOpen, setHeaderGitCommitOpen] = useState(false);
  const [publishingServerless, setPublishingServerless] = useState(false);
  // Local-project "Publish to Dagster+" — was reported as simply not
  // existing anywhere for a project that isn't already Dagster+-connected.
  const [localPublishOpen, setLocalPublishOpen] = useState(false);
  // Set when the user clicks "Continue" in the picker — triggers
  // ComponentConfigModal to open in draft mode with the picked schema
  // and target. Reused across sandbox + cloud-loc paths.
  const [draftAuthoring, setDraftAuthoring] = useState<ConfigureAuthoringPayload | null>(null);
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('nav.collapsed') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('nav.collapsed', navCollapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [navCollapsed]);
  // The Project Components / Add Component sidebar on the Assets graph --
  // a fixed 256px that eats a lot of a non-maximized window. Collapses to
  // a thin strip, same pattern as the outer nav rail above.
  const [componentsSidebarCollapsed, setComponentsSidebarCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('componentsSidebar.collapsed') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('componentsSidebar.collapsed', componentsSidebarCollapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [componentsSidebarCollapsed]);
  // On a small window, opening an asset's details folds the components sidebar away so the graph keeps a usable
  // width (the person can open it again; this only runs when a selection starts).
  const hadSelectionRef = useRef(false);
  useEffect(() => {
    const has = !!selectedNodeId;
    if (has && !hadSelectionRef.current && window.innerWidth < 1440) setComponentsSidebarCollapsed(true);
    hadSelectionRef.current = has;
  }, [selectedNodeId]);

  // Clear the selection whenever the currently-selected node disappears from
  // the graph (typically after a delete + project reload). Without this the
  // PropertyPanel + downstream consumers keep pointing at a ghost node id
  // and can crash when they try to look up attributes that no longer exist.
  // Uses useProjectStore subscription rather than a hook here so we don't
  // couple the whole App re-render to every graph edit.
  const [dagsterUILoading, setDagsterUILoading] = useState(false);
  const [showDagsterStartupModal, setShowDagsterStartupModal] = useState(false);
  const [fileToOpen, setFileToOpen] = useState<string | null>(null);
  const [showValidationDialog, setShowValidationDialog] = useState(false);
  const [validationResult, setValidationResult] = useState<any>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [dismissedValidationError, setDismissedValidationError] = useState(false);
  const [enableValidationCheck, setEnableValidationCheck] = useState(false);
  const [showDependencyOutputDialog, setShowDependencyOutputDialog] = useState(false);
  const [showDataPreview, setShowDataPreview] = useState(false);
  const [dataPreviewAssetKey, setDataPreviewAssetKey] = useState<string>('');
  const [dataPreviewAssetName, setDataPreviewAssetName] = useState<string>('');
  const [dataPreviewComponentAttributes, setDataPreviewComponentAttributes] = useState<Record<string, any> | undefined>(undefined);
  const [dataPreviewComponentId, setDataPreviewComponentId] = useState<string | undefined>(undefined);
  // "Edit steps" on a pandas_pipeline / polars_pipeline / warehouse_pipeline: the editor opens on one step's input (an upstream asset, its
  // own file or URL, or the earlier steps it reads) with that step's ops as saved steps.
  const [dataPreviewPipeline, setDataPreviewPipeline] = useState<ExistingPipeline | undefined>(undefined);
  useEffect(() => subscribeRecipeEditor(async (componentId, step) => {
    const project = useProjectStore.getState().currentProject;
    if (!project) return;
    try {
      const recipe = await assetsApi.getPipelineRecipe(project.id, componentId, step);
      const chosen = recipe.step_index !== null ? recipe.steps[recipe.step_index] : undefined;
      if (!recipe.editable || !recipe.engine || !chosen) {
        notify.info(recipe.reason || "This component's steps can't be opened in the editor.");
        return;
      }
      if (!chosen.editable) {
        notify.info(chosen.reason || `Step ${chosen.id} can't be opened in the editor.`);
        return;
      }
      // A warehouse_pipeline reads a table; with no single upstream asset in `deps` the table names the data.
      const upstreamKey = recipe.upstream_asset_key || recipe.upstream_table || null;
      const upstreamNode = upstreamKey
        ? project.graph.nodes.find((n) => n.data?.asset_key === upstreamKey || n.id === upstreamKey)
        : undefined;
      setEditingComponent(null);
      setAddingComponentType(null);
      // The asset the input comes from, when there is one ("Run to here" materializes it); else the pipeline itself.
      setDataPreviewAssetKey(upstreamKey || recipe.asset_name || componentId);
      setDataPreviewAssetName(upstreamNode?.data?.label || upstreamKey || recipe.source_label || componentId);
      setDataPreviewComponentAttributes(undefined);
      setDataPreviewComponentId(undefined);
      setDataPreviewPipeline({
        componentId, engine: recipe.engine, operations: recipe.operations,
        dialect: (recipe.dialect === 'postgresql' ? 'postgres' : recipe.dialect) as WarehouseDialect | null,
        stepIndex: chosen.index, steps: recipe.shape === 'steps' ? recipe.steps : [], sourceLabel: chosen.source_label,
      });
      setShowDataPreview(true);
    } catch (e: any) {
      notify.error(`Couldn't open the steps of ${componentId}: ${e?.response?.data?.detail || e?.message || e}`);
    }
  }), []);
  const {
    currentProject,
    assetGenerationStatus,
    assetGenerationError,
    dismissAssetGenerationStatus,
    validationStatus,
    validationError,
    dismissValidationStatus,
    dependencyInstallStatus,
    dependencyInstallError,
    dependencyInstallOutput,
    dismissDependencyInstallStatus,
    devServerStartStatus,
    devServerStartError,
    dismissDevServerStartStatus,
    isLoading: isProjectLoading,
  } = useProjectStore();
  // Loading target — tracks which project id is currently in flight
  // so the cloud-specific "connecting to <org>…" copy can appear.
  // Reads the last isLoading toggle target; may be null on cold load.
  const loadingCloudLabel = isProjectLoading && currentProject && (currentProject as any).is_dagster_plus
    ? `Fetching lineage + checks from ${(currentProject as any).dagster_plus_org}${(currentProject as any).dagster_plus_deployment ? '/' + (currentProject as any).dagster_plus_deployment : ''}…`
    : isProjectLoading
      ? 'Loading project…'
      : null;
  // Lifted here (rather than left inside SandboxStatusPill, which used to
  // own this poll itself) so the loading overlay just below can also react
  // to it -- the pill alone was the ONLY feedback while the local sandbox
  // subprocess (create-dagster scaffold + uv sync + dg dev boot) comes up,
  // easy to miss, confirmed live: connecting to a real Dagster+ org looked
  // like nothing was happening for the ~30-60s that can take.
  const isDagsterPlusProject = !!(currentProject as any)?.is_dagster_plus;
  const { status: sandboxStatus } = useDesignerLoc(currentProject?.id ?? null, isDagsterPlusProject);

  // Come back to the window (after dinner, another app, sleep) and the
  // per-asset run statuses can be hours stale -- they're derived from run
  // history and only re-read on a project load. Refresh when the window
  // becomes visible again, at most once a minute so alt-tabbing is cheap.
  const lastStatusRefresh = useRef(Date.now());
  useEffect(() => {
    if (!currentProject?.id) return;
    const id = currentProject.id;
    const onVisible = () => {
      if (document.hidden || Date.now() - lastStatusRefresh.current < 60_000) return;
      lastStatusRefresh.current = Date.now();
      useProjectStore.getState().loadProject(id, { silent: true });
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [currentProject?.id]);
  const sandboxProvisioning =
    isDagsterPlusProject &&
    !!sandboxStatus?.status &&
    sandboxStatus.status !== 'ready' &&
    sandboxStatus.status !== 'error';
  // Only fills in once the project itself has finished loading (the cloud
  // fetch above takes priority) -- both can briefly overlap right after a
  // fresh connect, and the project-loading copy should win until it clears.
  const sandboxLoadingLabel = !loadingCloudLabel && sandboxProvisioning
    ? `Local sandbox: ${sandboxPillLabel(sandboxStatus!.status)}…`
    : null;
  // With no project on screen the page itself already says "Loading project".
  const overlayLabel = (currentProject ? loadingCloudLabel : null) ?? sandboxLoadingLabel;
  const overlayTitle = loadingCloudLabel ? 'One moment' : 'Setting up Dagster+ sandbox';
  const queryClient = useQueryClient();
  useDeletedProject();

  // Clear the selection whenever the currently-selected node vanishes from
  // the graph (typical after Delete Component Instance + project reload).
  useEffect(() => {
    if (!selectedNodeId || !currentProject) return;
    const exists = currentProject.graph.nodes.some((n) => n.id === selectedNodeId);
    if (!exists) setSelectedNodeId(null);
  }, [currentProject, selectedNodeId]);

  // Native "View" menu (Cmd+1-9, see src-tauri/src/main.rs) mirrors the
  // left-nav rail. "Code" isn't in navItems for Dagster+ projects (no local
  // codebase to edit), so ignore it rather than switching to a dead tab.
  // No-op outside Tauri.
  useEffect(() => {
    const isCloudProject = !!currentProject && !!(currentProject as any).is_dagster_plus;
    const unlistenPromise = onMenuAction((id) => {
      if (id.startsWith('tour:')) {
        if (id === 'tour:view-graph' || id === 'tour:view-catalog') {
          window.dispatchEvent(new CustomEvent('designer:tour-view', { detail: id === 'tour:view-catalog' ? 'catalog' : 'graph' }));
        } else if (id === 'tour:close-asset') {
          setDetailNodeId(null); setDetailInitialTab(undefined); setSelectedNodeId(null);
        } else if (id === 'tour:select-asset') {
          const g = useProjectStore.getState().currentProject?.graph;
          const pick = g ? pickTourAsset(g.nodes as any, g.edges as any) : null;
          if (pick) setSelectedNodeId(pick);
        }
        return;
      }
      if (id === 'ai:focus') {
        // The AI bar lives on the Assets canvas: get there first, then let it mount before focusing.
        setActiveMainTab('assets');
        setTimeout(() => window.dispatchEvent(new Event('designer:focus-ai')), 80);
        return;
      }
      if (!id.startsWith('view:')) return;
      const tab = id.slice('view:'.length);
      if (tab === 'next' || tab === 'prev') {
        setActiveMainTab(cycleTab(SECTION_ORDER, activeMainTabRef.current, tab === 'next' ? 1 : -1, isCloudProject ? new Set(['code']) : new Set()));
        return;
      }
      if (tab === 'code' && isCloudProject) return;
      setActiveMainTab(tab);
    });
    return () => { unlistenPromise.then((unlisten) => unlisten()); };
  }, [currentProject]);

  // Quitting (red button, Cmd+Q, Dock > Quit) is intercepted on the Rust
  // side so it can ask first when there's unsaved work in the Code Editor,
  // Env Vars panel, or a graph edit still in its autosave debounce window --
  // otherwise it quits immediately, matching the old (nag-free) behavior.
  useEffect(() => {
    const unlistenPromise = onQuitRequested(async () => {
      if (!hasUnsavedChanges()) {
        confirmQuit();
        return;
      }
      const ok = await confirmDialog(
        'You have unsaved changes. Quit anyway?',
        { title: 'Quit Dagster Designer', destructive: true }
      );
      if (ok) confirmQuit();
    });
    return () => { unlistenPromise.then((unlisten) => unlisten()); };
  }, []);

  // Delay validation check by 2 seconds after project loads to avoid blocking UI
  useEffect(() => {
    if (currentProject) {
      const timer = setTimeout(() => {
        setEnableValidationCheck(true);
      }, 2000); // 2 second delay
      return () => clearTimeout(timer);
    } else {
      setEnableValidationCheck(false);
    }
  }, [currentProject?.id]);

  // Auto-start the project's `dg dev` server on load -- Runs no longer
  // needs it (direct instance reads), but Partitions and re-execution
  // still do, and the position taken here is that needing it is fine as
  // long as it's transparent: the user shouldn't have to know or care,
  // it should just be running by the time anything asks for it. Safe to
  // do unconditionally now that start/stop lifecycle is solid (dedup
  // check that's no longer port-range-limited, cleanup on every quit
  // path, reconciliation on every backend startup) -- this exact
  // sequence used to risk orphaned/duplicate processes, confirmed fixed
  // earlier this session. getStatus first so an already-running server
  // (started in a prior session, or by this same effect already) doesn't
  // trigger a redundant start call or a needless status-strip flicker.
  // One-shot per project id via the ref -- a project's own re-renders
  // (graph edits, tab switches) must never retrigger this.
  const autoStartedProjectRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentProject || (currentProject as any).is_dagster_plus) return;
    if (autoStartedProjectRef.current === currentProject.id) return;
    // Wait for dependency install and asset generation to finish first --
    // `dg dev` loads the project's definitions, so starting it earlier
    // just competes with `dg list defs` for CPU and loads a stale
    // (pre-generation) code location. The effect re-runs when either
    // status settles; the ref is only claimed once we actually proceed.
    if (dependencyInstallStatus === 'installing' || assetGenerationStatus === 'generating') return;
    const projectId = currentProject.id;

    const timer = setTimeout(async () => {
      // Claim the one-shot only when the timer actually fires, so a
      // status change that cancels this timer doesn't burn the attempt.
      autoStartedProjectRef.current = projectId;
      try {
        const status = await dagsterUIApi.getStatus(projectId);
        if (status.running) return;
        useProjectStore.setState({ devServerStartStatus: 'starting', devServerStartError: null });
        try {
          await dagsterUIApi.start(projectId);
        } catch (startErr: any) {
          // 409 = another request (e.g. the Runs page) is already starting it. That's not a failure: wait for that
          // start to finish instead of showing "did not start" while it's still on its way up.
          if (startErr?.response?.status !== 409) throw startErr;
          let up = false;
          for (let i = 0; i < 90 && !up; i++) {
            await new Promise((r) => setTimeout(r, 2000));
            up = !!(await dagsterUIApi.getStatus(projectId).catch(() => null))?.running;
          }
          if (!up) throw startErr;
        }
        useProjectStore.setState({ devServerStartStatus: 'success' });
        // Auto-dismiss like the other success messages in the strip.
        setTimeout(() => {
          if (useProjectStore.getState().devServerStartStatus === 'success') {
            useProjectStore.setState({ devServerStartStatus: 'idle' });
          }
        }, 3000);
      } catch (e: any) {
        const detail = e?.response?.data?.detail;
        const message = typeof detail === 'string' ? detail : detail?.message || detail?.error || e?.message;
        useProjectStore.setState({ devServerStartStatus: 'error', devServerStartError: message || 'Failed to auto-start dg dev.' });
      }
    }, 1500);
    return () => clearTimeout(timer);
  }, [currentProject?.id, dependencyInstallStatus, assetGenerationStatus]);

  // Fetch validation status globally (checks if project validates)
  // This is intentionally delayed to not block initial page load
  // Only runs after dependencies are installed to avoid premature validation errors
  const { data: backgroundValidationStatus } = useQuery({
    queryKey: ['validation-status', currentProject?.id],
    queryFn: async () => {
      if (!currentProject) return Promise.reject('No project');
      const result = await primitivesApi.getAllDefinitions(currentProject.id);
      dbg('[Validation] Project:', currentProject.name, 'using_fallback:', result.using_fallback, 'jobs:', result.jobs?.length, 'schedules:', result.schedules?.length);
      return result;
    },
    // Skip validation entirely for Dagster+ projects — they don't
    // have a local codebase to install deps for or `dg list defs` to
    // run, so the fallback path always triggers and shows a false-
    // positive validation banner.
    enabled: !!currentProject && !(currentProject as any).is_dagster_plus && enableValidationCheck && !dismissedValidationError && dependencyInstallStatus !== 'installing' && assetGenerationStatus !== 'generating',
    staleTime: 60000, // Consider fresh for 1 minute (matches backend cache)
    // Recheck every minute; every 5s while the project is still installing (not_ready), so the real answer shows soon.
    refetchInterval: (query) => ((query.state.data as any)?.not_ready ? 5000 : 60000),
    refetchOnWindowFocus: false, // Don't refetch on window focus
    retry: false, // Don't retry on failure
  });

  // Debug: Log when addingComponentType changes
  useEffect(() => {
    dbg('[App] addingComponentType changed:', addingComponentType, 'currentProject:', currentProject?.id);
  }, [addingComponentType, currentProject]);

  // Debug: Log when validation banner should be shown
  useEffect(() => {
    if (currentProject && backgroundValidationStatus) {
      const shouldShowBanner = backgroundValidationStatus.using_fallback && !(backgroundValidationStatus as any).not_ready && !dismissedValidationError;
      dbg('[Validation Banner]', {
        shouldShow: shouldShowBanner,
        using_fallback: backgroundValidationStatus.using_fallback,
        dismissed: dismissedValidationError,
        project: currentProject.name
      });
    }
  }, [currentProject, backgroundValidationStatus, dismissedValidationError]);

  // Reset dismissed validation error when project changes
  useEffect(() => {
    setDismissedValidationError(false);
  }, [currentProject?.id]);

  const [isDeletingBroken, setIsDeletingBroken] = useState(false);

  // Delete a list of component IDs from the project. Used from the validation
  // dialog as an escape hatch when defs won't load (the graph is empty in that
  // state, so users can't click nodes to delete them). After delete, re-run
  // validation so the user sees whether the project now loads.
  const handleDeleteBrokenComponents = async (componentIds: string[]) => {
    if (!currentProject || !componentIds.length) return;
    const label = componentIds.length === 1
      ? `Delete component "${componentIds[0]}"?`
      : `Delete ${componentIds.length} broken components?`;
    const confirmed = await confirmDialog(
      `${label}\n\nThis removes the component instance and its defs.yaml. You can add it back later.`,
      { title: 'Delete broken components', destructive: true }
    );
    if (!confirmed) return;

    setIsDeletingBroken(true);
    let deleted = 0;
    let failed: string[] = [];
    for (const cid of componentIds) {
      try {
        await projectsApi.deleteComponentInstance(currentProject.id, cid);
        deleted++;
      } catch (e) {
        console.error(`[Validation] Failed to delete ${cid}:`, e);
        failed.push(cid);
      }
    }

    try {
      await useProjectStore.getState().loadProject(currentProject.id);
    } catch (e) {
      console.warn('Reload after delete failed:', e);
    }

    if (failed.length === 0) {
      notify.success(`Deleted ${deleted} component${deleted === 1 ? '' : 's'}. Re-validating…`);
    } else {
      notify.warning(`Deleted ${deleted}; ${failed.length} failed: ${failed.join(', ')}`);
    }

    // Immediately re-validate so the dialog reflects the new state.
    try {
      const result = await projectsApi.validate(currentProject.id);
      setValidationResult(result);
      if (result.valid) {
        setShowValidationDialog(false);
        setDismissedValidationError(false);
        notify.success('Project validates cleanly now.');
      }
    } catch (e) {
      console.warn('Re-validate failed:', e);
    } finally {
      setIsDeletingBroken(false);
    }
  };

  const [isResolvingMissing, setIsResolvingMissing] = useState(false);

  // The project won't load because something (a schedule, job, check, dependency) still names an asset that was deleted.
  // Preview what would change, ask, then clean those references up and re-validate.
  const handleResolveMissingAssets = async () => {
    if (!currentProject) return;
    setIsResolvingMissing(true);
    try {
      const preview = await projectsApi.resolveMissingAssets(currentProject.id, true);
      const lines: string[] = [];
      for (const [key, h] of Object.entries(preview.healed)) {
        lines.push(`"${key}" no longer exists.`);
        if (h.removed.length) lines.push(`  • remove: ${h.removed.join(', ')}`);
        if (h.edited.length) lines.push(`  • drop the reference from: ${h.edited.join(', ')}`);
        if (h.left.length) lines.push(`  • still needs you (builds on it): ${h.left.join(', ')}`);
      }
      if (!lines.length) {
        notify.warning('Could not find which asset is missing from the error. Use "Fix with Claude Code" or delete the broken component.');
        return;
      }
      const ok = await confirmDialog(
        `${lines.join('\n')}\n\nOnly these references change; no other assets are touched.`,
        { title: 'Remove references to missing assets?', destructive: true }
      );
      if (!ok) return;
      const result = await projectsApi.resolveMissingAssets(currentProject.id, false);
      await useProjectStore.getState().loadProject(currentProject.id, { silent: true });
      const fresh = await projectsApi.validate(currentProject.id);
      setValidationResult(fresh);
      if (fresh.valid) {
        setShowValidationDialog(false);
        setDismissedValidationError(false);
        notify.success('References cleaned up -- the project loads again.');
      } else {
        notify.warning(result.ok ? 'References cleaned up, but the project still has other errors.' : 'Cleaned up what I could; the project still has errors.');
      }
    } catch (e) {
      console.error('[Validation] resolve missing assets failed:', e);
      notify.problem(e, { title: 'Could not clean up the references' });
    } finally {
      setIsResolvingMissing(false);
    }
  };

  // Handler to run validation and show detailed results
  const handleViewValidationDetails = async () => {
    if (!currentProject) return;

    setIsValidating(true);
    try {
      const result = await projectsApi.validate(currentProject.id);
      setValidationResult(result);
      setShowValidationDialog(true);
    } catch (error) {
      console.error('Failed to validate project:', error);
      notify.problem(error, { title: 'Could not check the project' });
    } finally {
      setIsValidating(false);
    }
  };

  // A "pending" validation (valid === null) isn't an answer yet -- retry on its own
  // every 3s (up to ~2 min) so the dialog resolves to a real pass/fail.
  const pendingValidationRetries = useRef(0);
  useEffect(() => {
    if (!showValidationDialog || !validationResult || validationResult.valid != null) {
      pendingValidationRetries.current = 0;
      return;
    }
    if (isValidating || pendingValidationRetries.current >= 40) return;
    const t = setTimeout(() => {
      pendingValidationRetries.current += 1;
      handleViewValidationDetails();
    }, 3000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showValidationDialog, validationResult, isValidating]);

  // Handler to navigate to code tab and open a file
  const handleOpenFile = (filePath: string) => {
    setActiveMainTab('code');
    setFileToOpen(filePath);
  };

  // Handler to open visual editor (data preview) for an asset
  const [dataPreviewToTransform, setDataPreviewToTransform] = useState(false);
  const stepMade = useRef(false);
  const handleOpenVisualEditor = (upstreamAssetKey: string) => {
    setDataPreviewToTransform(true);
    stepMade.current = false;
    // Find the upstream node in the graph to get the display name
    const upstreamNode = currentProject?.graph.nodes.find(n =>
      n.data.asset_key === upstreamAssetKey || n.id === upstreamAssetKey
    );

    // Get the component being edited to pass its attributes to the visual editor
    // This allows the user to edit existing transformations
    let componentAttributes: Record<string, any> | undefined = undefined;
    let componentId: string | undefined = undefined;
    if (editingComponent) {
      // Find the node for the component being edited
      const editingNode = currentProject?.graph.nodes.find(n => n.id === editingComponent.id);
      if (editingNode?.data?.component_attributes) {
        componentAttributes = editingNode.data.component_attributes;
        componentId = editingComponent.id;
        dbg('[App] Opening visual editor for editing component:', componentId, componentAttributes);
      }
    }

    setDataPreviewAssetKey(upstreamAssetKey);
    setDataPreviewAssetName(upstreamNode?.data?.label || upstreamAssetKey);
    setDataPreviewComponentAttributes(componentAttributes);
    setDataPreviewComponentId(componentId);
    setDataPreviewPipeline(undefined);
    setShowDataPreview(true);

    // Close the component config modal
    setEditingComponent(null);
    setAddingComponentType(null);
  };

  // Prefetch file tree when hovering over Code tab
  const handleCodeTabHover = () => {
    if (currentProject?.id) {
      queryClient.prefetchQuery({
        queryKey: ['files', currentProject.id],
        queryFn: () => filesApi.list(currentProject.id),
      });
    }
  };

  /**
   * Saving a new step only writes it. Reading the project again loads all of it (~10 s), so the form closes and the box
   * shows before that; the same read says whether the project still works, and the step is taken out again if it doesn't.
   */
  const addNewStep = async (component: ComponentInstance) => {
    const before = useProjectStore.getState().currentProject;
    if (!before) return;
    const id = before.id;
    const name = String((component.attributes as any)?.asset_name || component.label || component.id);
    const drop = getMapDrop();
    const catalog = await queryClient.fetchQuery({ queryKey: ['community-templates-manifest'], staleTime: Infinity, queryFn: async () => (await fetch(`${API_BASE}/templates/manifest`)).json() }).catch(() => null);
    const entry = catalog?.components?.find((c: any) => c.component_type === component.component_type);
    const graph = withNewStep(before, component, !!entry && setUpOn(entry) === 'map' && entry.category !== 'check' && !entry.produces?.includes('multi_asset'));
    try {
      const saved = await projectsApi.update(id, { components: [...before.components, component], ...(graph ? { graph } : {}) });
      if (useProjectStore.getState().currentProject?.id === id) {
        if (graph) showOnMap(name);
        useProjectStore.getState().setCurrentProject(saved);
      }
    } catch (error) {
      notify.problem(error, { title: 'Could not save the component' });
      return;
    }
    setEditingComponent(null);
    setAddingComponentType(null);
    if (!graph) notify.info(`Saved ${name}. Reading what it makes…`);

    const current = () => { const p = useProjectStore.getState().currentProject; return p?.id === id ? p : null; };
    // Undo, or another project, while it was being read.
    const stillHere = () => !!current()?.components.some((c) => c.id === component.id);
    try {
      const read = await readNewStep(id, name, !!graph && !!(drop?.after || drop?.before));
      if (!stillHere()) return;
      showOnMap(name);
      useProjectStore.getState().setCurrentProject(read);
      const made = read.graph.nodes.some((n: any) => n.data?.component_id === component.id || String(n.data?.source ?? '').replace(/\\/g, '/').includes(`/${component.id}/`));
      const said = !!graph && !!(drop?.after || drop?.before);
      if (made && said) return; // the map says where it went
      if (made || read.graph.nodes.length > before.graph.nodes.length) notify.success(`Added ${name}. It's on the canvas.`);
      else notify.warning(`Saved ${name}, but it hasn't produced anything on the canvas yet. Open it to check its settings.`);
    } catch (error) {
      if (!stillHere()) return;
      // Only what is known to break the project is taken out again.
      const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
      const result = await validateProjectOrRollback(id, () => dropNewStep(id, component.id));
      if (!result.ok) notify.problem(`This change would have broken the project, so it was undone:\n${result.error}`, { title: 'Change undone' });
      else notify.warning(`Saved ${name}. Refresh the canvas to see it.`);
    }
  };

  const handleSaveComponent = async (component: ComponentInstance) => {
    if (!currentProject) return;
    // A wizard can be done before the packages its step needs are in.
    await packagesReady(currentProject.id);
    if (!currentProject.components.some((c) => c.id === component.id)) expectSteps();

    // update_project's component-save path (dependency update/install, YAML
    // generation, definitions.py regeneration) is a no-op for the WHOLE
    // project once it's imported (backend/app/services/project_service.py --
    // every one of those steps skips on project.is_imported, confirmed by
    // tracing it live), not just for components Designer didn't generate
    // itself. Route imported-project saves through a narrower endpoint that
    // patches just the changed attributes directly into the component's own
    // defs.yaml (ruamel.yaml round-trip -- preserves comments/formatting on
    // everything it doesn't touch) instead of silently no-op'ing.
    if (currentProject.is_imported) {
      const isNewInstance =
        !currentProject.components.some((c) => c.id === component.id) &&
        !currentProject.graph.nodes.some((n) => n.data?.component_id === component.id);
      if (isNewInstance) {
        // A NEW instance has no defs.yaml to patch, and PUT /projects writes nothing for an imported project (yet
        // still reports success), so create the file through the installer, which writes defs/<name>/defs.yaml.
        const { installViaCli } = await import('@/lib/installViaCli');
        const { componentIdFromType } = await import('@/lib/ingestionSources');
        const attrs = (component.attributes ?? {}) as Record<string, unknown>;
        const instanceName = String(attrs.asset_name || component.label || component.id).replace(/[^A-Za-z0-9_]/g, '_');
        try {
          const res = await installViaCli(componentIdFromType(component.component_type), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ project_id: currentProject.id, attributes: attrs, instance_name: instanceName }),
          });
          const body = await res.json().catch(() => ({} as any));
          if (!res.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'Install failed');
          const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
          const result = await validateProjectOrRollback(currentProject.id, async () => {
            await fetch(`${API_BASE}/projects/${currentProject.id}/component-instances/${instanceName}`, { method: 'DELETE' });
          });
          await projectsApi.regenerateAssets(currentProject.id, false);
          await useProjectStore.getState().loadProject(currentProject.id);
          if (!result.ok) {
            notify.problem(`This change would have broken the project, so it was undone:\n${result.error}`, { title: 'Change undone' });
          } else {
            notify.success(`Added ${instanceName}`);
          }
        } catch (error) {
          notify.problem(error, { title: 'Could not add the component' });
        }
        setEditingComponent(null);
        setAddingComponentType(null);
        return;
      }
      const sourceNode = currentProject.graph.nodes.find((n) => n.data?.component_id === component.id);
      const primitiveSource = primitiveSourceRef.current.get(component.id);
      const sourcePath = sourceNode?.data?.source ?? primitiveSource?.sourceFile;
      if (!sourcePath) {
        notify.error("Can't find this component's source defs.yaml to save changes.");
        return;
      }
      try {
        const res = await fetch(`${API_BASE}/projects/${currentProject.id}/component-source-yaml`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source_path: sourcePath,
            attributes: component.attributes,
            original_attributes: sourceNode?.data?.component_attributes ?? primitiveSource?.originalAttributes ?? {},
          }),
        });
        const body = await res.json().catch(() => ({} as any));
        if (!res.ok) throw new Error(body.detail || 'Save failed');
        if (body.changed_keys?.length) {
          // A bad attribute edit can break the whole project's load just
          // like any other component write. Validate and, if it broke,
          // re-PUT the same endpoint with the original attributes to
          // restore the file to what it was before this save.
          const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
          const result = await validateProjectOrRollback(currentProject.id, async () => {
            await fetch(`${API_BASE}/projects/${currentProject.id}/component-source-yaml`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                source_path: sourcePath,
                attributes: sourceNode?.data?.component_attributes ?? primitiveSource?.originalAttributes ?? {},
                original_attributes: component.attributes,
              }),
            });
          });
          if (!result.ok) {
            await projectsApi.regenerateAssets(currentProject.id, false);
            const { loadProject } = useProjectStore.getState();
            await loadProject(currentProject.id);
            notify.problem(`This change would have broken the project, so it was undone:\n${result.error}`, { title: 'Change undone' });
            setEditingComponent(null);
            setAddingComponentType(null);
            return;
          }

          notify.success(`Saved ${body.changed_keys.join(', ')} to ${body.path}`);
          // Re-run dg list defs to see the edit reflected -- a plain
          // reload would just re-fetch the same stale graph already on
          // disk. Needed for anything that could change assets themselves
          // (e.g. an assets_by_item_name edit), not just display values.
          await projectsApi.regenerateAssets(currentProject.id, false);
          const { loadProject } = useProjectStore.getState();
          await loadProject(currentProject.id);
        } else {
          notify.info('No changes to save.');
        }
      } catch (error) {
        console.error('Failed to save component to source YAML:', error);
        notify.problem(error, { title: 'Could not save' });
      }
      setEditingComponent(null);
      setAddingComponentType(null);
      return;
    }

    // Check if this is an edit or new component
    const existingIndex = currentProject.components.findIndex((c) => c.id === component.id);

    let updatedComponents;
    if (existingIndex >= 0) {
      // Update existing
      updatedComponents = [...currentProject.components];
      updatedComponents[existingIndex] = component;
    } else {
      // Add new
      updatedComponents = [...currentProject.components, component];
    }

    // Also update the corresponding graph node if it exists
    const nodeIndex = currentProject.graph.nodes.findIndex((n) => n.id === component.id);
    let updatedNodes = currentProject.graph.nodes;

    if (nodeIndex >= 0) {
      updatedNodes = [...currentProject.graph.nodes];
      updatedNodes[nodeIndex] = {
        ...updatedNodes[nodeIndex],
        data: {
          ...updatedNodes[nodeIndex].data,
          label: component.label,
          description: component.description,
          attributes: component.attributes,
          componentType: component.component_type,
          component_type: component.component_type,
        },
      };
    }

    if (existingIndex < 0 && !component.is_asset_factory) {
      await addNewStep(component);
      return;
    }

    // Update project with new components AND graph together
    const previousComponents = currentProject.components;
    const previousNodes = currentProject.graph.nodes;
    try {
      await projectsApi.update(currentProject.id, {
        components: updatedComponents,
        graph: {
          nodes: updatedNodes,
          edges: currentProject.graph.edges,
        },
      });

      // A bad component add/edit can break the whole project's load just
      // like any other write path. Validate and undo by restoring the
      // prior components/graph if so.
      const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
      const result = await validateProjectOrRollback(currentProject.id, async () => {
        await projectsApi.update(currentProject.id, {
          components: previousComponents,
          graph: { nodes: previousNodes, edges: currentProject.graph.edges },
        });
      });

      // Update local state
      const { loadProject } = useProjectStore.getState();
      await loadProject(currentProject.id);

      if (!result.ok) {
        notify.problem(`This change would have broken the project, so it was undone:\n${result.error}`, { title: 'Change undone' });
        setEditingComponent(null);
        setAddingComponentType(null);
        return;
      }
    } catch (error) {
      console.error('Failed to save component:', error);
      notify.problem(error, { title: 'Could not save the component' });
      return;
    }

    // Close modal
    setEditingComponent(null);
    setAddingComponentType(null);

    // An edit that changes what a step makes or reads from moves the lines on the canvas. It's saved and checked by now,
    // and reading the project again takes a while, so the form doesn't wait for it.
    if (existingIndex >= 0 && !component.is_asset_factory && movesLines(previousComponents[existingIndex].attributes, component.attributes)) {
      const id = currentProject.id;
      void projectsApi.regenerateAssets(id, false)
        // Someone may have opened another project by then.
        .then(() => { if (useProjectStore.getState().currentProject?.id === id) return useProjectStore.getState().loadProject(id); })
        .catch((error) => notify.problem(error, { title: 'Saved, but the canvas could not be updated' }));
    }

    if (existingIndex >= 0 && !component.is_asset_factory) {
      notify.success(`Saved ${component.label || component.id}.`);
    }

    // Trigger asset regeneration if it's an asset factory
    if (component.is_asset_factory) {
      try {
        // Clear asset introspection cache to force fresh dg list defs
        try {
          await fetch(`${API_BASE}/projects/${currentProject.id}/regenerate-assets/cache`, {
            method: 'DELETE',
          });
        } catch (error) {
          console.warn('Failed to clear asset introspection cache:', error);
        }

        // Call regenerate-assets API
        const response = await fetch(`${API_BASE}/projects/${currentProject.id}/regenerate-assets`, {
          method: 'POST',
        });
        if (response.ok) {
          const updatedProject = await response.json();
          dbg('Assets regenerated:', updatedProject.graph.nodes.length, 'assets');
          // The project will be updated automatically from the backend response
          // Need to trigger a reload
          window.location.reload();
        }
      } catch (error) {
        console.error('Failed to regenerate assets:', error);
      }
    }
  };

  const handleDeleteComponent = async (component: ComponentInstance) => {
    if (!currentProject) return;

    const confirmed = await confirmDialog(
      `Are you sure you want to delete "${component.label}"? This will remove the component and its definition files.`,
      { title: 'Delete component', destructive: true }
    );
    if (!confirmed) return;

    try {
      // Delete the on-disk `defs/<id>/defs.yaml` first. Without this,
      // updating the project JSON alone leaves orphaned component
      // files on disk — the next regenerate creates `<name>_2` variants
      // that collide with the leftovers and blow up with
      // "Duplicate asset key" errors. Best-effort: if the file is
      // already gone (e.g. the user manually cleaned up), swallow the
      // 404 and continue with the JSON-side cleanup.
      try {
        await projectsApi.deleteComponentInstance(currentProject.id, component.id);
      } catch (e: any) {
        if (e?.response?.status !== 404) throw e;
        console.warn(`[delete] no on-disk defs for ${component.id} — continuing with JSON cleanup`);
      }

      // Scrub the component from the project JSON + graph nodes.
      //
      // Multi-asset components: the graph nodes for an `agentic_pipeline`
      // instance aren't stored under `n.id === component.id` — they're
      // the emitted-asset nodes (`issue_resolution_fetch_issue`, etc.),
      // each carrying `data.component_id === component.id`. Filtering
      // only on `n.id !== component.id` leaves the emitted assets
      // hanging in the graph. So filter on BOTH the top-level id AND
      // the component_id tag. Same for edges — drop any that reference
      // an asset id we just removed.
      const updatedComponents = currentProject.components.filter((c) => c.id !== component.id);
      const removedNodeIds = new Set(
        currentProject.graph.nodes
          .filter((n) => n.id === component.id || (n.data as any)?.component_id === component.id)
          .map((n) => n.id)
      );
      const updatedNodes = currentProject.graph.nodes.filter((n) => !removedNodeIds.has(n.id));
      const updatedEdges = currentProject.graph.edges.filter(
        (e) => !removedNodeIds.has(e.source) && !removedNodeIds.has(e.target)
      );

      await projectsApi.update(currentProject.id, {
        components: updatedComponents,
        graph: { nodes: updatedNodes, edges: updatedEdges },
      });

      // Force re-introspection so the graph reflects what Dagster
      // actually sees on disk after the delete. Skipping this leaves
      // whatever we optimistically filtered above as the source of
      // truth — usually right, but the regenerate catches edge cases
      // (partition defs that get orphaned, downstream lineage that
      // needs to be re-computed, etc.).
      try {
        await projectsApi.regenerateAssets(currentProject.id, false);
      } catch (e) {
        console.warn('[delete] regenerate-assets failed after delete — falling back to loadProject', e);
      }

      const { loadProject } = useProjectStore.getState();
      await loadProject(currentProject.id);
    } catch (error) {
      console.error('Failed to delete component:', error);
      notify.problem(error, { title: 'Could not delete the component' });
    }
  };

  const handleOpenDagsterUI = async () => {
    if (!currentProject) return;

    // Dagster+ (cloud) projects: no local `dagster dev` to spin up.
    // Build the deployment URL directly and open the cloud UI in a
    // new tab. Uses org's default deployment path when the project
    // isn't pinned to a specific one.
    if ((currentProject as any).is_dagster_plus) {
      const base = dagsterPlusOrgBaseUrl(currentProject as any);
      const dep = (currentProject as any).dagster_plus_deployment || '';
      const url = dep ? `${base}/${dep}/home` : `${base}/`;
      openExternalUrl(url);
      return;
    }

    setDagsterUILoading(true);
    try {
      // Check if Dagster UI is running
      const status = await dagsterUIApi.getStatus(currentProject.id);

      if (status.running) {
        // Already running - open in new tab
        openExternalUrl(status.url);
        setDagsterUILoading(false);
      } else {
        // Not running - show startup modal
        setDagsterUILoading(false);
        setShowDagsterStartupModal(true);
      }
    } catch (error) {
      console.error('Failed to check Dagster UI status:', error);
      setDagsterUILoading(false);
      // Show modal anyway to attempt startup
      setShowDagsterStartupModal(true);
    }
  };

  const handleKillAllDagsterProcesses = async () => {
    if (!currentProject) return;

    const confirmed = await confirmDialog(
      'This will kill all running Dagster processes. Are you sure?',
      { title: 'Kill Dagster processes', destructive: true }
    );
    if (!confirmed) return;

    try {
      const response = await fetch(`${API_BASE}/dagster-ui/kill-all`, {
        method: 'POST',
      });

      if (response.ok) {
        notify.success('All Dagster processes have been terminated.');
      } else {
        const error = await response.json();
        throw new Error(error.detail || 'Failed to kill processes');
      }
    } catch (error) {
      console.error('Failed to kill Dagster processes:', error);
      notify.problem(error, { title: 'Could not stop the Dagster processes' });
    }
  };

  const isCloudProject = !!currentProject && !!(currentProject as any).is_dagster_plus;

  // Shared by ComponentPalette (asset components) and ResourcesManager
  // (community resource/IO-manager installs): after a component TEMPLATE
  // installs with no instance yet (install-via-cli's template_only path),
  // open the real configure-and-create step rather than leaving the user
  // with an installed-but-invisible component and no way to finish setting
  // it up.
  const handleAddComponentType = (componentType: string) => {
    stepMade.current = false;
    const drop = getMapDrop();
    if (drop) setMapDrop({ ...drop, type: componentType });
    if (isCloudProject) {
      // Route to sandbox authoring via the same modal + APIs the header
      // "+ Add component" flow uses. Schema is fetched by
      // ComponentConfigModal's useComponent hook.
      setDraftAuthoring({
        componentType,
        displayName: componentType.split('.').pop() || componentType,
        schema: null,
        initialAttributes: {},
        location: '__sandbox__',
        deployment: null,
        target: 'sandbox',
        availableAssets: [],
        availableJobs: [],
        availableSchedules: [],
        availableSensors: [],
      });
    } else if (drop?.after && componentType.endsWith('DataFrameTransformerComponent')) {
      // Its editor works on the data of the step before it, and now there is one.
      handleOpenVisualEditor(drop.after);
    } else {
      setAddingComponentType(componentType);
    }
  };
  /** Added from a page that isn't the map, so nothing dropped earlier is meant. */
  const addFromElsewhere = (componentType: string) => { setMapDrop(null); handleAddComponentType(componentType); };

  // Not gated on whether any pipelines exist yet -- for local projects
  // this tab IS the entry point for creating the first one (its empty
  // state has the "New Pipeline" button), so hiding it whenever the
  // count is zero would remove the only way to ever get to one. Always
  // shown locally, always hidden for cloud: cloud jobs already have a
  // full home with real detail views in the Automation tab, and this
  // tab's canvas-builder UI (a local-only concept -- there's no
  // Designer-authored "Pipeline" for a live Dagster+ connection) has
  // nothing useful to show for a native job beyond "you can run it".
  const hasPipelines = !isCloudProject;
  const { drafts: allDrafts, refresh: refreshDrafts, refreshKey: draftsRefreshKey } = useDrafts(currentProject?.id ?? null);

  // ---- "+ Add → Schedule": pick what and when; deployment assets become drafts (PR), sandbox assets go to the sandbox ----
  useEffect(() => {
    if (!quickScheduleOpen || !currentProject || !isCloudProject) return;
    let alive = true;
    import('./services/api').then(({ authoredApi }) =>
      authoredApi.assets(currentProject.id, undefined, SANDBOX_LOCATION)
        .then((r) => { if (alive) setSandboxAssetKeys(r.asset_keys ?? []); })
        .catch(() => { if (alive) setSandboxAssetKeys([]); }));
    return () => { alive = false; };
  }, [quickScheduleOpen, currentProject?.id, isCloudProject]);

  const schedulableAssets: PickableAsset[] = useMemo(() => {
    const seen = new Set<string>();
    const out: PickableAsset[] = [];
    for (const n of (currentProject?.graph?.nodes ?? []) as any[]) {
      const d = n.data ?? {};
      const key: string | undefined = d.asset_key || d.label;
      if (!key || d.is_materializable === false || d.is_external) continue;
      const location: string = d.code_location || d.location_name || '';
      if (!location || location === SANDBOX_LOCATION) continue;
      const id = `${location}::${key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ key, group: d.group_name || d.group || 'default', location });
    }
    for (const key of sandboxAssetKeys) out.push({ key, group: 'sandbox', location: SANDBOX_LOCATION });
    return out.sort((a, b) => a.location.localeCompare(b.location) || a.group.localeCompare(b.group) || a.key.localeCompare(b.key));
  }, [currentProject?.graph, sandboxAssetKeys]);

  const createQuickSchedule = async (plan: QuickSchedulePlan) => {
    if (!currentProject) return;
    const { default: jsYaml } = await import('js-yaml');
    const { authoredApi, designerLocApi, draftsApi } = await import('./services/api');
    let draftsMade = 0;
    for (const part of plan.parts) {
      if (part.location === SANDBOX_LOCATION) {
        // Use the sandbox's installed cron_schedule, installing it from Eric's component library the first time.
        let componentType: string | null = null;
        try {
          const t = await authoredApi.componentTypes(currentProject.id, SANDBOX_LOCATION);
          // Sandbox type names are full dotted paths, e.g. ds_<id>.components.cron_schedule.component.CronScheduleComponent.
          const hit = t.types.find((x) => x.name.includes('cron_schedule') && x.name.endsWith('.CronScheduleComponent'));
          if (hit) componentType = hit.name;
        } catch { /* install below */ }
        if (!componentType) {
          notify.info('Adding the Cron Schedule component to your sandbox (about 30s)…');
          componentType = (await designerLocApi.installCommunityComponent(currentProject.id, 'cron_schedule')).component_type;
        }
        if (!componentType) throw new Error('Could not add the Cron Schedule component to the sandbox.');
        await designerLocApi.scaffoldComponent(currentProject.id, {
          component_type: componentType,
          attributes_yaml: jsYaml.dump({ type: componentType, attributes: part.attributes }, { lineWidth: 100 }),
          component_id: part.attributes.schedule_name,
        });
        notify.success(`Schedule "${part.attributes.schedule_name}" added to your sandbox`);
      } else {
        // The PR step resolves this to the library's canonical type and sets up its installer in the repo.
        const componentType = 'dagster_component_templates.cron_schedule';
        await draftsApi.create(currentProject.id, {
          location_name: part.location,
          deployment_name: (currentProject as any).dagster_plus_deployment || null,
          component_type: componentType,
          attributes: jsYaml.dump({ type: componentType, attributes: part.attributes }, { lineWidth: 100 }),
          component_id: part.attributes.schedule_name,
        });
        draftsMade += 1;
      }
    }
    if (draftsMade > 0) {
      notify.success(draftsMade === 1
        ? 'Schedule saved as a draft. Open a pull request from the Drafts panel when it looks right.'
        : `${draftsMade} schedule drafts saved. Open pull requests from the Drafts panel when they look right.`);
      refreshDrafts();
      setDraftsPanelOpen(true);
    }
    useProjectStore.getState().loadProject(currentProject.id);
  };
  const navItems = [
    { value: 'assets', label: 'Assets', icon: Network },
    { value: 'ingestions', label: 'Ingestions', icon: Download },
    { value: 'agents', label: 'Agents', icon: Bot },
    { value: 'ai-ml', label: 'AI & ML', icon: Sparkles },
    { value: 'activate', label: 'Activate', icon: Send },
    { value: 'dbt', label: 'dbt', icon: Database },
    { value: 'monitors', label: 'Monitors', icon: ShieldCheck },
    { value: 'alerts', label: 'Alerts', icon: Bell },
    { value: 'runs', label: 'Runs', icon: Play },
    // Insights (usage/cost/reliability metrics) only exists for Dagster+
    // connections -- it's tracked by Dagster+'s own Insights product,
    // nothing local to show for a non-cloud project.
    ...(isCloudProject ? [{ value: 'insights', label: 'Insights', icon: BarChart3 }] : []),
    // hasPipelines is always false for cloud (see above) -- this tab is
    // Designer's own pipeline-builder canvas, a local-only concept, so
    // it's only ever shown when the project actually has one.
    ...(hasPipelines ? [{ value: 'pipelines', label: 'Pipelines', icon: Workflow }] : []),
    { value: 'primitives', label: 'Automation', icon: Zap },
    { value: 'library', label: 'Library', icon: Package },
    // Code tab is meaningless for Dagster+ projects (no local codebase
    // to edit -- deployment is read-only via GraphQL). Hide entirely
    // so users don't hit dead links.
    ...(isCloudProject ? [] : [{ value: 'code', label: 'Code', icon: FileCode, onHover: handleCodeTabHover }]),
    { value: 'resources', label: 'Resources', icon: Plug },
  ];
  // Simple mode regroups and relabels these (plain headings, advanced tabs behind a switch); tab ids never change.
  const navGroups = buildNavGroups(navItems, { simple: simpleMode, showAdvanced });
  const visibleNavItems = navGroups.flatMap((g) => g.items);
  const activeTabHidden = !!currentProject && navItems.some((n) => n.value === activeMainTab) && !visibleNavItems.some((n) => n.value === activeMainTab);
  // Turning Advanced off while on one of its tabs would leave a page with no highlighted tab; go back to the graph instead.
  useEffect(() => {
    if (activeTabHidden) setActiveMainTab('assets');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabHidden]);

  // No bg-background on the root div in the desktop app: it sits directly
  // between the (transparent, vibrancy-backed) window and the nav rail, so
  // an opaque fill here would paint over the vibrancy before the rail's own
  // translucent color ever reaches it. The content pane below carries its
  // own bg-background instead, so it stays opaque either way.
  return (
    <div className={`h-screen flex text-foreground ${isTauri ? '' : 'bg-background'}`}>
      {/* Backend startup splash -- only shown in the desktop app on first
          launch / fresh install while uv downloads Python + packages.
          Disappears as soon as the Rust side emits "backend-ready". */}
      {!backendReady && (
        <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-white">
          <BrandMark />
          <div className="mt-5 text-sm font-medium text-gray-700">Starting up…</div>
          <div className="mt-2 text-xs text-gray-400 text-center max-w-xs">
            First launch may take a minute while the runtime installs.
          </div>
          <div className="mt-4 h-1 w-48 bg-gray-100 rounded overflow-hidden">
            <div className="h-full w-1/3 bg-gradient-to-r from-blue-500 to-cyan-500 rounded" style={{ animation: 'progressSlide 1.4s ease-in-out infinite' }} />
          </div>
        </div>
      )}

      {/* Global project-load overlay — surfaces mostly for Dagster+
          projects since cloud hydration (assets + checks + schedules +
          sensors) takes 2-6s on typical orgs. Local projects blip
          through it. Non-blocking backdrop so users can still hit
          menus if they need to. Also covers the local sandbox subprocess
          (create-dagster scaffold + uv sync + dg dev boot) coming up for a
          Dagster+ project -- that used to have no prominent indicator at
          all, just a small header pill, confirmed live to look like
          nothing was happening for the ~30-60s it can take right after a
          fresh connect. */}
      {overlayLabel && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/20 backdrop-blur-sm pointer-events-none">
          <div className="bg-white border border-gray-200 rounded-xl shadow-2xl px-6 py-5 flex items-center gap-4 pointer-events-auto">
            <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-blue-500 to-cyan-500 flex items-center justify-center flex-shrink-0 relative">
              <Cloud className="w-5 h-5 text-white" />
              <span className="absolute -inset-1 rounded-lg border-2 border-blue-400/40 animate-ping" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-gray-900">{overlayTitle}</div>
              <div className="text-xs text-gray-500 mt-0.5">{overlayLabel}</div>
              <div className="mt-2 h-1 w-64 bg-gray-100 rounded overflow-hidden">
                <div className="h-full w-1/3 bg-gradient-to-r from-blue-500 to-cyan-500 rounded animate-pulse" style={{ animation: 'progressSlide 1.4s ease-in-out infinite' }} />
              </div>
            </div>
          </div>
          <style>{`
            @keyframes progressSlide {
              0%   { transform: translateX(-100%); }
              50%  { transform: translateX(50%); }
              100% { transform: translateX(220%); }
            }
          `}</style>
        </div>
      )}

      {/* Left vertical nav rail. In the desktop app it follows the system
          appearance -- a light, subtly-tinted vibrancy panel in light mode
          and the brand's dark navy in dark mode -- same as a native macOS
          sidebar (Finder's own sidebar does the same). A plain browser tab
          has nothing behind the page to blur, so it stays the original
          always-dark-navy look there. */}
      <nav
        className={`${navCollapsed ? (isTauri ? 'w-20' : 'w-14') : 'w-56'} transition-[width] duration-150 flex flex-col ${
          isTauri
            ? 'text-gray-700/90 dark:text-white/80 border-r border-gray-200/70 dark:border-[hsl(var(--dagster-black))] bg-white/40 dark:bg-[hsl(var(--dagster-black)/0.35)] backdrop-blur-xl'
            : 'text-white/80 border-r border-[hsl(var(--dagster-black))] bg-[hsl(var(--dagster-black))]'
        }`}
      >
        <div
          className={`flex-shrink-0 flex flex-col border-b ${isTauri ? 'border-gray-200/70 dark:border-white/10 titlebar-drag-region' : 'border-white/10'}`}
          {...(isTauri ? { 'data-tauri-drag-region': true } : {})}
        >
          {/* Desktop app: no logo/wordmark here at all -- the Dock icon and
              menu bar already say what app this is, so this is just the
              drag strip under macOS's traffic lights, sized to their
              height and nothing else. The web app has neither of those,
              so it keeps the full icon + wordmark lockup. */}
          {isTauri ? (
            <div className="h-10 w-full" data-tauri-drag-region />
          ) : (
            <div className={`h-14 flex items-center gap-2 px-3 ${navCollapsed ? 'justify-center' : ''}`}>
              {!navCollapsed && (
                <div className="flex items-center gap-2 min-w-0">
                  <BrandMark />
                  <span className="text-sm font-semibold tracking-tight truncate text-white">Dagster Designer</span>
                </div>
              )}
              {navCollapsed && <BrandMark />}
            </div>
          )}
        </div>
        {currentProject && (
          <Tabs.Root value={activeMainTab} onValueChange={setActiveMainTab} orientation="vertical" className="flex-1 flex flex-col overflow-hidden">
            <Tooltip.Provider delayDuration={200}>
              <Tabs.List className="flex-1 flex flex-col gap-0.5 px-2 py-3 overflow-y-auto" aria-label="Main navigation">
                {navGroups.map((group, gi) => (
                  <div key={group.id} role="presentation" className={`flex flex-col gap-0.5 ${gi > 0 && simpleMode ? (navCollapsed ? 'mt-1 pt-1 border-t border-current/10' : 'mt-3') : ''}`}>
                  {group.heading && !navCollapsed && (
                    <div
                      role="presentation"
                      className={`px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider select-none ${isTauri ? 'text-gray-400 dark:text-white/40' : 'text-white/40'}`}
                    >
                      {group.heading}
                    </div>
                  )}
                {group.items.map(({ value, label, icon: Icon, onHover }) => {
                  const description = navDescription(value);
                  const trigger = (
                    <Tabs.Trigger
                      key={value}
                      value={value}
                      onMouseEnter={onHover}
                      onClick={() => handleNavClick(value)}
                      className={`group flex items-center ${navCollapsed ? 'justify-center px-2' : 'gap-3 px-3'} py-2 rounded-md text-sm font-medium transition-colors focus:outline-none ${
                        isTauri
                          ? 'text-gray-600 hover:text-gray-900 hover:bg-black/5 data-[state=active]:bg-indigo-50 data-[state=active]:text-indigo-900 dark:text-white/70 dark:hover:text-white dark:hover:bg-white/5 dark:data-[state=active]:bg-[hsl(var(--selected))] dark:data-[state=active]:text-white'
                          : 'text-white/70 hover:text-white hover:bg-white/5 data-[state=active]:bg-[hsl(var(--selected))] data-[state=active]:text-white'
                      }`}
                    >
                      <Icon className="w-4 h-4 flex-shrink-0" />
                      {!navCollapsed && <span>{label}</span>}
                    </Tabs.Trigger>
                  );
                  if (!navCollapsed && !description) return trigger;
                  return (
                    <Tooltip.Root key={`${value}-tt`}>
                      <Tooltip.Trigger asChild>{trigger}</Tooltip.Trigger>
                      <Tooltip.Portal>
                        <Tooltip.Content
                          side="right"
                          sideOffset={8}
                          className="max-w-[260px] px-2 py-1 rounded-md bg-gray-900 text-white text-xs shadow-lg z-50 select-none"
                        >
                          {navCollapsed && <span className="block font-medium">{label}</span>}
                          {description && <span className={`block ${navCollapsed ? 'text-white/75 mt-0.5' : ''}`}>{description}</span>}
                          <Tooltip.Arrow className="fill-gray-900" width={8} height={4} />
                        </Tooltip.Content>
                      </Tooltip.Portal>
                    </Tooltip.Root>
                  );
                })}
                  </div>
                ))}
              </Tabs.List>
            </Tooltip.Provider>
            {simpleMode && !navCollapsed && (
              <label
                className={`mx-2 mb-2 px-3 py-1.5 flex items-center justify-between gap-2 rounded-md text-xs cursor-pointer select-none ${
                  isTauri ? 'text-gray-500 hover:bg-black/5 dark:text-white/50 dark:hover:bg-white/5' : 'text-white/50 hover:bg-white/5'
                }`}
                title="Show the Code, Resources and dbt tabs and the Dagster+ deployment controls"
              >
                <span>Advanced</span>
                <input
                  type="checkbox"
                  role="switch"
                  aria-label="Show advanced features"
                  checked={showAdvanced}
                  onChange={(e) => setShowAdvancedPref(e.target.checked)}
                />
              </label>
            )}
          </Tabs.Root>
        )}
        <div
          className={`mt-auto border-t flex ${navCollapsed ? 'flex-col items-center py-2 gap-1' : 'items-center justify-between px-3 py-2'} ${
            isTauri ? 'border-gray-200/70 dark:border-white/10' : 'border-white/10'
          }`}
        >
          <div className={`flex items-center ${navCollapsed ? 'flex-col gap-1' : 'gap-1'}`}>
            <button
              onClick={() => setNavCollapsed((v) => !v)}
              className={`p-1.5 rounded transition-colors ${
                isTauri
                  ? 'text-gray-500 hover:text-gray-900 hover:bg-black/5 dark:text-white/50 dark:hover:text-white dark:hover:bg-white/5'
                  : 'text-white/50 hover:text-white hover:bg-white/5'
              }`}
              title={navCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-label={navCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              {navCollapsed ? <PanelLeft className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
            </button>
            {/* On macOS these duplicate the native App menu's Settings…
                and Preferences… items; on Windows/Linux (no menu bar)
                they're the only way in, so they live here unconditionally
                rather than being Windows-only. */}
            <button
              onClick={() => openPreferences()}
              className={`p-1.5 rounded transition-colors ${
                isTauri
                  ? 'text-gray-500 hover:text-gray-900 hover:bg-black/5 dark:text-white/50 dark:hover:text-white dark:hover:bg-white/5'
                  : 'text-white/50 hover:text-white hover:bg-white/5'
              }`}
              title="Preferences"
              aria-label="Preferences"
            >
              <SlidersHorizontal className="w-4 h-4" />
            </button>
            <button
              onClick={() => openSettings()}
              className={`p-1.5 rounded transition-colors ${
                isTauri
                  ? 'text-gray-500 hover:text-gray-900 hover:bg-black/5 dark:text-white/50 dark:hover:text-white dark:hover:bg-white/5'
                  : 'text-white/50 hover:text-white hover:bg-white/5'
              }`}
              title="Settings"
              aria-label="Settings"
            >
              <Settings className="w-4 h-4" />
            </button>
            <HelpMenuButton
              className={`p-1.5 rounded transition-colors ${
                isTauri
                  ? 'text-gray-500 hover:text-gray-900 hover:bg-black/5 dark:text-white/50 dark:hover:text-white dark:hover:bg-white/5'
                  : 'text-white/50 hover:text-white hover:bg-white/5'
              }`}
            />
          </div>
          {!navCollapsed && (
            <span className={`text-[11px] ${isTauri ? 'text-gray-400 dark:text-white/40' : 'text-white/40'}`} title="Dagster Designer version">v{appVersion}</span>
          )}
        </div>
      </nav>

      {/* Right side: header + content + status strip */}
      <div className="flex-1 flex flex-col overflow-hidden bg-background">
        <header
          className={`h-14 flex-shrink-0 bg-white border-b border-gray-200 px-5 flex items-center justify-between gap-4 ${isTauri ? 'titlebar-drag-region' : ''}`}
          {...(isTauri ? { 'data-tauri-drag-region': true } : {})}
        >
          <div className="flex items-center gap-3 min-w-0">
            {currentProject ? (
              <>
                <span className="text-sm font-semibold text-gray-900 truncate min-w-[5rem]" title={currentProject.name}>{currentProject.name}</span>
                {/* A Dagster+ project's header carries more pills: below 2xl its breadcrumb gives way (the sidebar shows the tab anyway). */}
                <span className={`text-xs text-gray-400 ${(currentProject as any)?.is_dagster_plus ? 'hidden 2xl:inline' : ''}`}>/</span>
                <span className={`text-sm text-gray-600 ${(currentProject as any)?.is_dagster_plus ? 'hidden 2xl:inline' : ''}`}>
                  {(() => {
                    const tabLabel = visibleNavItems.find((n) => n.value === activeMainTab)?.label ?? navItems.find((n) => n.value === activeMainTab)?.label ?? activeMainTab;
                    // The graph is where the word asset first shows up, so it gets the plain-words explanation.
                    return activeMainTab === 'assets' ? <Term name="asset" side="bottom" className="whitespace-nowrap">{tabLabel}</Term> : <span className="whitespace-nowrap">{tabLabel}</span>;
                  })()}
                </span>
                {!(currentProject as any)?.is_dagster_plus && (
                  <>
                    <span className="text-xs text-gray-400 ml-2">·</span>
                    {/* dagster_cloud.yaml code locations (what Dagster+ and its branch deployments deploy): Advanced in Simple mode. */}
                    {showAdvancedFeatures && <DagsterCloudChip projectId={currentProject.id} />}
                    <button
                      onClick={() => setHeaderGitCommitOpen(true)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap"
                      title={simpleMode ? 'Save a copy of this project to your GitHub repository' : 'Commit and push this project to GitHub'}
                    >
                      {simpleMode ? 'Save to GitHub' : 'Push'}
                    </button>
                    <button
                      onClick={() => setLocalPublishOpen(true)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100 whitespace-nowrap"
                      title={simpleMode ? 'Run this project in Dagster+ in the cloud, so it keeps running when your computer is off' : 'Publish this project directly to a Dagster+ Serverless deployment, skipping git'}
                    >
                      {simpleMode ? 'Publish to Dagster+' : 'Publish'}
                    </button>
                  </>
                )}
                {!!(currentProject as any)?.is_dagster_plus && (
                  <>
                    <span className="text-xs text-gray-400 ml-2">·</span>
                    <SandboxStatusPill
                      projectId={currentProject.id}
                      isDagsterPlus
                      status={sandboxStatus}
                      onPromoted={() => {
                        refreshDrafts();
                        setDraftsPanelOpen(true);
                      }}
                    />
                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger asChild>
                        <button
                          className="ml-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border border-indigo-200 bg-indigo-50 text-indigo-800 hover:bg-indigo-100 whitespace-nowrap"
                          title="Author a new component draft"
                        >
                          + Add
                          <ChevronDown className="w-3 h-3 opacity-70" />
                        </button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content
                          className="min-w-[200px] bg-white rounded-md shadow-lg border border-gray-200 p-1 z-50"
                          sideOffset={5}
                          align="start"
                        >
                          <QuickAddItem label="Any component" onSelect={() => { setAddComponentProducesFilter(undefined); setAddComponentOpen(true); }} />
                          <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />
                          <QuickAddItem label="Schedule" onSelect={() => setQuickScheduleOpen(true)} />
                          <QuickAddItem label="Job" onSelect={() => { setAddComponentProducesFilter(['job']); setAddComponentOpen(true); }} />
                          <QuickAddItem label="Asset" onSelect={() => { setAddComponentProducesFilter(['asset', 'multi_asset']); setAddComponentOpen(true); }} />
                          <QuickAddItem label="Sensor" onSelect={() => { setAddComponentProducesFilter(['sensor']); setAddComponentOpen(true); }} />
                          <QuickAddItem label="Asset check" onSelect={() => { setAddComponentProducesFilter(['asset_check']); setAddComponentOpen(true); }} />
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                    <button
                      onClick={() => setDraftsPanelOpen(true)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap"
                      title="View drafts pending PR promotion"
                    >
                      Drafts
                      {allDrafts.length > 0 && (
                        <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-gray-800 text-white text-[10px] font-semibold">
                          {allDrafts.length}
                        </span>
                      )}
                    </button>
                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger asChild>
                        <button
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap"
                          title="Land a sandbox component somewhere real"
                        >
                          Publish
                          <ChevronDown className="w-3 h-3 opacity-70" />
                        </button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content
                          className="min-w-[260px] bg-white rounded-md shadow-lg border border-gray-200 p-1 z-50"
                          sideOffset={5}
                          align="start"
                        >
                          <DropdownMenu.Item
                            onSelect={() => setDraftsPanelOpen(true)}
                            className="flex flex-col items-start gap-0.5 px-2.5 py-1.5 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                          >
                            <span className="font-medium">Promote to PR</span>
                            <span className="text-[11px] text-gray-500">Review drafts, open a pull request against your repo — the recommended path.</span>
                          </DropdownMenu.Item>
                          <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />
                          <DropdownMenu.Item
                            disabled={publishingServerless}
                            onSelect={async () => {
                              const ok = await confirmDialog(
                                'Pushes the sandbox straight to a Serverless deployment — no commit, no PR, no review. Anyone else on this deployment will see it immediately.',
                                { title: 'Publish directly to Serverless?', destructive: true },
                              );
                              if (!ok) return;
                              setPublishingServerless(true);
                              try {
                                const { designerLocApi } = await import('./services/api');
                                const r = await designerLocApi.publishServerless(currentProject.id);
                                notify.success(`Published to Serverless location "${r.location_name}" on ${r.deployment}.`);
                              } catch (e: any) {
                                notify.problem(e, { title: 'Publish failed' });
                              } finally {
                                setPublishingServerless(false);
                              }
                            }}
                            className="flex flex-col items-start gap-0.5 px-2.5 py-1.5 text-sm text-amber-800 rounded hover:bg-amber-50 cursor-pointer outline-none data-[disabled]:opacity-50 data-[disabled]:cursor-not-allowed"
                          >
                            <span className="font-medium">{publishingServerless ? 'Publishing…' : 'Publish sandbox directly to Serverless'}</span>
                            <span className="text-[11px] text-amber-700">Skips git entirely — no review, no history. For a demo you'll throw away.</span>
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                  </>
                )}
              </>
            ) : (
              <span className="text-sm text-gray-500">No project selected</span>
            )}
          </div>
          <div className={`flex items-center gap-2 ${isTauri ? 'titlebar-no-drag' : ''}`}>
            {currentProject && (
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    disabled={dagsterUILoading}
                    aria-label="Dagster UI"
                    title="Dagster UI"
                    className="flex items-center gap-2 px-3.5 py-1.5 bg-primary text-primary-foreground text-sm font-medium rounded-md hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                  >
                    <ExternalLink className="w-4 h-4" />
                    <span className={(currentProject as any)?.is_dagster_plus ? 'hidden 2xl:inline' : ''}>{dagsterUILoading ? 'Starting…' : 'Dagster UI'}</span>
                    <ChevronDown className="w-3.5 h-3.5" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    className="min-w-[220px] bg-white rounded-md shadow-lg border border-gray-200 p-1"
                    sideOffset={5}
                    align="end"
                  >
                    <DropdownMenu.Item
                      className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded cursor-pointer outline-none"
                      onSelect={handleOpenDagsterUI}
                    >
                      <ExternalLink className="w-4 h-4" />
                      <span>Open Dagster UI</span>
                    </DropdownMenu.Item>
                    {/* Killing local Dagster processes is meaningless
                        for Dagster+ (cloud) projects -- nothing runs
                        locally, so hide the option entirely rather
                        than confuse users. */}
                    {!isCloudProject && (
                      <>
                        <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />
                        <DropdownMenu.Item
                          className="flex items-center gap-2 px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded cursor-pointer outline-none"
                          onSelect={handleKillAllDagsterProcesses}
                        >
                          <Skull className="w-4 h-4" />
                          <span>Kill All Dagster Processes</span>
                        </DropdownMenu.Item>
                      </>
                    )}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            )}
            <ProjectManager />
            {isTauri && platform === 'windows' && (
              <div className="-mr-5">
                <WindowsCaptionButtons />
              </div>
            )}
          </div>
        </header>


      {/* Main content */}
      {currentProject ? (
        <Tabs.Root value={activeMainTab} onValueChange={setActiveMainTab} className="flex-1 flex flex-col overflow-hidden">
          {/* Hidden Tabs.List to satisfy Radix a11y (real nav is the sidebar) */}
          <Tabs.List className="sr-only" aria-hidden="true">
            {navItems.map(({ value, label }) => (
              <Tabs.Trigger key={value} value={value}>{label}</Tabs.Trigger>
            ))}
          </Tabs.List>

          {/* Assets Tab Content — the same editor works for both local
              and Dagster+ projects: for cloud projects the backend
              hydrates project.graph from the GraphQL API before
              returning, so this UI reads the same shape either way.
              Editing controls (delete, +Add data) hide on cloud since
              cloud is read-only for now. */}
          <Tabs.Content value="assets" className="flex-1 flex flex-col overflow-hidden">
            {/* Ribbon slot -- GraphEditor portals its top toolbar here
                so it stretches from the left nav to the right edge and
                doesn't reflow when the property panel opens. Hidden
                on the detail page since it has its own header. */}
            {!detailNodeId && (
              <div
                ref={setAssetsRibbonHost}
                className="flex-shrink-0"
              />
            )}
            <div className="flex-1 flex overflow-hidden">
            {/* Asset detail view sits alongside the graph/catalog layout
                and only one is visible at a time. We keep GraphEditor
                mounted (via `hidden`) rather than unmounting it so the
                user's view mode (graph vs catalog) survives the detour
                through the detail page -- clicking Back returns them
                exactly where they came from. */}
            {detailNodeId && (
              <div className="flex-1 min-w-0 flex flex-col">
                <AssetDetailPage
                  nodeId={detailNodeId}
                  initialTab={detailInitialTab}
                  onClose={() => { setDetailNodeId(null); setDetailInitialTab(undefined); }}
                  onNavigate={(nextNodeId) => setDetailNodeId(nextNodeId)}
                  onOpenRun={handleOpenRun}
                  onNewPrimitiveForAsset={(category, assetKey) => openNewPrimitive(category, assetKey)}
                />
              </div>
            )}
            <div className={`${detailNodeId ? 'hidden' : 'flex'} flex-1 min-w-0 overflow-hidden`}>
            {/* Left sidebar (Project Components + Component Palette).
                Shown for both local and Dagster+ projects on graph view.
                On Dagster+ the top section becomes a link into the drafts
                drawer and the palette click routes to the sandbox
                authoring flow (same modal, different target). */}
            {assetsViewMode === 'graph' && (
            <aside
              data-sidebar
              className={`${componentsSidebarCollapsed ? 'w-9' : 'w-72'} transition-[width] duration-150 flex-shrink-0 bg-white border-r border-gray-200 flex flex-col overflow-hidden`}
            >
              {componentsSidebarCollapsed ? (
                <button
                  onClick={() => setComponentsSidebarCollapsed(false)}
                  className="flex-1 flex flex-col items-center gap-2 pt-3 text-gray-400 hover:text-gray-700 hover:bg-gray-50 transition-colors"
                  title={simpleMode ? 'Show the list of steps' : 'Show project components'}
                  aria-label="Show project components"
                >
                  <PanelLeft className="w-4 h-4" />
                </button>
              ) : (
              <>
              <div className="flex flex-shrink-0 items-center gap-1 border-b border-gray-200 bg-gray-50 px-2 py-1.5">
                {([['add', 'Add'], ['steps', isCloudProject ? 'Waiting' : 'In this project']] as const).map(([id, title]) => (
                  <button key={id} type="button" aria-pressed={sideTab === id} onClick={() => (id === 'steps' && isCloudProject ? setDraftsPanelOpen(true) : setSideTab(id))}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium ${sideTab === id ? 'bg-white text-gray-900 shadow-sm ring-1 ring-gray-200' : 'text-gray-600 hover:text-gray-900'}`}>
                    {title}{id === 'steps' && isCloudProject && allDrafts.length > 0 && <span className="ml-1.5 rounded-full bg-gray-800 px-1.5 text-[11px] text-white">{allDrafts.length}</span>}
                  </button>
                ))}
                <button
                  onClick={() => setComponentsSidebarCollapsed(true)}
                  className="ml-auto rounded p-1 text-gray-400 hover:bg-gray-200 hover:text-gray-700"
                  title="Hide this panel"
                  aria-label="Hide this panel"
                >
                  <PanelLeftClose className="w-3.5 h-3.5" />
                </button>
              </div>
              {sideTab === 'add' || isCloudProject ? (
                <div className="min-h-0 flex-1"><ComponentPalette onComponentClick={handleAddComponentType} /></div>
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto p-3">
                  <p className="mb-2 text-xs text-gray-500">Click a step on the map to change it. This list also has what the map doesn't show.</p>
                  <ProjectComponentsList onEditComponent={setEditingComponent} onDeleteComponent={handleDeleteComponent} onOpenFile={handleOpenFile} />
                </div>
              )}
              </>
              )}
            </aside>
            )}

            {/* Graph Editor -- single source of truth for the Assets tab. */}
            <main className="flex-1 min-w-0 relative">
              <GraphEditor
                onNodeSelect={setSelectedNodeId}
                onAddDataSource={setIngestionWizardType}
                onViewModeChange={setAssetsViewMode}
                onOpenAssetDetail={setDetailNodeId}
                onDropComponent={handleAddComponentType}
                onEditComponent={setEditingComponent}
                ribbonHost={assetsRibbonHost}
                onPrimitiveClick={async (category, name, assetKey) => {
                  // For asset checks — many are dbt-derived and don't live in
                  // our managed primitives list. Route via the backend search
                  // endpoint which knows how to resolve them to schema.yml,
                  // then open the source file in the Code tab.
                  if (category === 'asset_check' && currentProject) {
                    try {
                      const res = await primitivesApi.searchPrimitiveDefinition(
                        currentProject.id,
                        'asset_check',
                        name,
                      );
                      if (res.found && res.file_path) {
                        const path = res.line_number
                          ? `${res.file_path}:${res.line_number}`
                          : res.file_path;
                        handleOpenFile(path);
                        return;
                      }
                    } catch (e) {
                      console.warn('[Asset check] search failed:', e);
                    }
                    // Fallback: still try Automation tab in case it's a managed check.
                  }
                  setActiveMainTab('primitives');
                  // The asset matters for checks: many assets share a check name like column_schema_change.
                  setPrimitiveToOpen({ category, name, assetKey });
                }}
              />
            </main>

            {/* Property Panel */}
            {selectedNodeId && (
              <aside className="w-80 2xl:w-96 flex-shrink-0 bg-white border-l border-gray-200 overflow-y-auto">
                <PropertyPanel
                  nodeId={selectedNodeId}
                  onConfigureComponent={setEditingComponent}
                  onOpenFile={handleOpenFile}
                  onNewPrimitiveForAsset={(category, assetKey) => openNewPrimitive(category, assetKey)}
                  onOpenDetail={setDetailNodeId}
                  onOpenMonitor={handleOpenMonitor}
                  onSaveComponent={handleSaveComponent}
                />
              </aside>
            )}
            </div>
            </div>
          </Tabs.Content>

          {/* Ingestions Tab Content — Fivetran/Airbyte-style monitoring
              surface over the ingestion-shaped components already in the
              project. Reuses AddDataDialog for the "add" flow. */}
          <Tabs.Content value="ingestions" className="flex-1 overflow-hidden">
            <IngestionsPanel
              onAddDataSource={setIngestionWizardType}
              onAddCloudDataSource={setDraftAuthoring}
              onEditComponent={setEditingComponent}
              onOpenAsset={(assetKey) => { setActiveMainTab('assets'); setDetailNodeId(assetKey); }}
              onOpenRun={handleOpenRun}
              onNewPrimitiveForAsset={(category, assetKey) => openNewPrimitive(category, assetKey)}
            />
          </Tabs.Content>

          {/* AI/ML Tab Content — single discoverable home for every
              curated AI/ML builder (Agents & Pipelines, Document
              Extraction, ...). Self-contained: manages its own builder
              modals and ComponentConfigModal handoff. */}
          <Tabs.Content value="ai-ml" className="flex-1 overflow-hidden">
            <AiMlHub onOpenAgents={() => setActiveMainTab('agents')} />
          </Tabs.Content>

          <Tabs.Content value="agents" className="flex-1 overflow-hidden">
            <AgentsPage onEdit={setEditingComponent} onShowOnMap={() => setActiveMainTab('assets')} />
          </Tabs.Content>

          {/* Activate Tab Content — mirror of Ingestions for reverse-ETL/
              activation targets (schema-spec.json's `reverse_etl`
              category). Same add/edit handoff into the shared
              ComponentConfigModal wiring below. */}
          <Tabs.Content value="activate" className="flex-1 overflow-hidden">
            <ActivatePanel onAddActivationTarget={setAddingComponentType} onEditComponent={setEditingComponent} />
          </Tabs.Content>

          {/* Insights Tab Content — deployment-level Dagster+ usage/cost/
              reliability metrics, with drill-down into a specific asset's
              own Insights tab. Cloud-only (see navItems). */}
          <Tabs.Content value="insights" className="flex-1 overflow-hidden">
            <InsightsPanel
              onOpenAsset={(nodeId) => {
                // AssetDetailPage's overlay only actually renders inside
                // the Assets tab's content -- without switching there too,
                // detailNodeId gets set but nothing visible happens since
                // Insights' own Tabs.Content stays the active (visible) one.
                // Opens on Overview (the default), not that asset's own
                // Insights tab -- landing straight back on Insights after
                // drilling in from Insights felt like it went nowhere.
                setActiveMainTab('assets');
                setDetailNodeId(nodeId);
              }}
              onOpenJob={(jobName) => {
                // No dedicated job detail page exists -- reuse the same
                // details dialog the Automation tab's Jobs list already
                // has (PrimitivesManager's openPrimitive mechanism).
                setActiveMainTab('primitives');
                setPrimitiveToOpen({ category: 'job', name: jobName });
              }}
            />
          </Tabs.Content>

          {/* dbt Tab Content — model catalog + docs + one-click runs
              over any dbt project (local or cloned) in this project. */}
          <Tabs.Content value="dbt" className="flex-1 overflow-hidden">
            <DbtPanel onOpenFile={handleOpenFile} />
          </Tabs.Content>

          {/* Monitors Tab Content — unified Monte-Carlo-style surface
              across native asset checks, community enhanced checks,
              and dbt tests. Read-only v1 — write flow (schedule / add /
              history / charts) lands next. */}
          <Tabs.Content value="monitors" className="flex-1 overflow-hidden">
            <MonitorsPanel
              key={tabResetNonce.monitors || 0}
              onOpenFile={handleOpenFile}
              onOpenRun={handleOpenRun}
              openMonitorQuery={monitorToOpen}
              onOpenMonitorQueryConsumed={() => setMonitorToOpen(null)}
              onOpenAsset={(assetKey) => { setActiveMainTab('assets'); setDetailNodeId(assetKey); }}
            />
          </Tabs.Content>

          {/* Alerts Tab Content */}
          <Tabs.Content value="alerts" className="flex-1 overflow-hidden">
            <AlertsPanel />
          </Tabs.Content>

          {/* Runs Tab Content */}
          <Tabs.Content value="runs" className="flex-1 overflow-hidden">
            <RunsPanel
              key={runToOpen ? `run-${runToOpen}` : `runs-${tabResetNonce.runs || 0}-${runsFilter ? `${runsFilter.tagKey}=${runsFilter.tagValue}` : ''}`}
              initialRunId={runToOpen ?? undefined}
              initialTag={runsFilter ?? undefined}
            />
          </Tabs.Content>

          {/* Pipelines Tab Content */}
          <Tabs.Content value="pipelines" className="flex-1 overflow-hidden">
            <div className="h-full flex flex-col">
              {/* AI Assistant strip — orphans, missing lineage, cost hints.
                  Hidden for Dagster+ (cloud) projects: they're read-only, so
                  the assistant's "add / restructure / schedule" suggestions
                  can't be acted on. */}
              {currentProject && !isCloudProject && (
                <div className="px-4 pt-3">
                  <AiAssistantPanel
                    title="AI Assistant · Pipelines"
                    subtitle="Graph shape, orphan assets, and lineage suggestions."
                    suggestions={[
                      'Are any assets orphaned?',
                      "What's the shape of my pipeline?",
                      'Where should I add automation?',
                      'Any redundant components?',
                    ]}
                    fetchInsights={() => _projectsApi.pageInsights(currentProject.id, 'pipelines') as any}
                    ask={(q, h) => _projectsApi.pageAsk(currentProject.id, 'pipelines', { question: q, history: h }).then(r => ({ answer: r.answer, toolsUsed: r.tools_used }))}
                    onOpenRef={(ref) => { setActiveMainTab('assets'); setDetailNodeId(ref); }}
                    refIcon={Network}
                  />
                </div>
              )}
              <div className="flex-1 min-h-0"><PipelineBuilder /></div>
            </div>
          </Tabs.Content>

          {/* Code Tab Content */}
          <Tabs.Content value="code" className="flex-1 overflow-hidden">
            <div className="h-full">
              <Suspense fallback={
                <div className="h-full flex items-center justify-center text-sm text-gray-500">
                  Loading code editor…
                </div>
              }>
                <CodeEditor
                  projectId={currentProject.id}
                  fileToOpen={fileToOpen}
                  onFileOpened={() => setFileToOpen(null)}
                />
              </Suspense>
            </div>
          </Tabs.Content>

          {/* Automation (Primitives) Tab Content */}
          <Tabs.Content value="primitives" className="flex-1 overflow-hidden">
            <div className="h-full flex flex-col overflow-y-auto">
              {/* AI Assistant strip — schedule + sensor + automation-condition coverage.
                  Hidden for cloud (read-only). */}
              {currentProject && !isCloudProject && (
                <div className="px-4 pt-3">
                  <AiAssistantPanel
                    title="AI Assistant · Automation"
                    subtitle="Schedule, sensor, and automation-condition coverage across your assets."
                    suggestions={[
                      'Which assets have no automation?',
                      'Any redundant schedules?',
                      'What should I schedule next?',
                      'Are my sensors covering the right assets?',
                    ]}
                    fetchInsights={() => _projectsApi.pageInsights(currentProject.id, 'automation') as any}
                    ask={(q, h) => _projectsApi.pageAsk(currentProject.id, 'automation', { question: q, history: h }).then(r => ({ answer: r.answer, toolsUsed: r.tools_used }))}
                    onOpenRef={(ref) => { setActiveMainTab('assets'); setDetailNodeId(ref); }}
                    refIcon={Network}
                  />
                </div>
              )}
              <PrimitivesManager
                onNewPrimitive={(category) => openNewPrimitive(category)}
                onOpenFile={handleOpenFile}
                openPrimitive={primitiveToOpen}
                onOpenPrimitiveConsumed={() => setPrimitiveToOpen(null)}
                onOpenAsset={(nodeId) => { setActiveMainTab('assets'); setDetailNodeId(nodeId); }}
                onEditComponent={(component, sourceFile) => {
                  primitiveSourceRef.current.set(component.id, {
                    sourceFile,
                    originalAttributes: component.attributes,
                  });
                  setEditingComponent(component);
                }}
              />
            </div>
          </Tabs.Content>

          {/* Library Tab Content (Components + Integrations) */}
          <Tabs.Content value="library" className="flex-1 overflow-hidden">
            <div className="h-full">
              <Library onComponentInstalled={addFromElsewhere} />
            </div>
          </Tabs.Content>

          {/* Resources Tab Content */}
          <Tabs.Content value="resources" className="flex-1 overflow-hidden">
            <div className="h-full">
              <ResourcesManager key={currentProject.id} onOpenFile={handleOpenFile} onComponentInstalled={addFromElsewhere} onEditComponent={setEditingComponent}
                onAddStep={(type, category, attributes) => (category === 'ingestion' ? setIngestionWizardType(type, { attributes }) : setAddingComponentType(type, attributes))} />
            </div>
          </Tabs.Content>
        </Tabs.Root>
      ) : (
        <div className="flex-1 flex items-center justify-center text-gray-500">
          <div className="text-center">
            {isProjectLoading ? (
              <>
                <div className="inline-block w-10 h-10 border-4 border-gray-200 border-t-indigo-500 rounded-full animate-spin mb-4" />
                <p className="text-lg font-medium text-gray-700">Getting your project ready…</p>
                <p className="text-sm mt-1 text-gray-400">This can take a few seconds.</p>
              </>
            ) : (
              <WelcomeScreen />
            )}
          </div>
        </div>
      )}

        {/* Compact status strip (single line, only when active) */}
        <StatusStrip
          dependencyInstallStatus={dependencyInstallStatus}
          dependencyInstallError={dependencyInstallError}
          dependencyInstallOutput={dependencyInstallOutput}
          onViewDependencyDetails={() => setShowDependencyOutputDialog(true)}
          onDismissDependency={dismissDependencyInstallStatus}
          assetGenerationStatus={assetGenerationStatus}
          assetGenerationError={assetGenerationError}
          onDismissAssetGen={dismissAssetGenerationStatus}
          devServerStartStatus={devServerStartStatus}
          devServerStartError={devServerStartError}
          onDismissDevServerStart={dismissDevServerStartStatus}
          validationStatus={validationStatus}
          validationError={validationError}
          onDismissValidation={dismissValidationStatus}
          validationFallback={!!backgroundValidationStatus?.using_fallback && !(backgroundValidationStatus as any)?.not_ready && !dismissedValidationError
            && !validationErrorWasDismissed(currentProject?.id, (backgroundValidationStatus as any)?.validation_error)}
          onViewValidationDetails={handleViewValidationDetails}
          onDismissValidationFallback={() => {
            rememberValidationDismissal(currentProject?.id, (backgroundValidationStatus as any)?.validation_error);
            setDismissedValidationError(true);
          }}
          isValidating={isValidating}
        />
      </div>
      {/* /right-side column */}

      {/* Component Config Modal -- editing an existing
          structured_document_extractor instance gets the same bespoke
          config step as adding one (see AiMlHub's wizard handoff) instead
          of dropping back to the raw generic form. Only gated on
          editingComponent (an existing instance, so a real upstream mode
          is already known); addingComponentType alone (e.g. dragging it
          straight off the Component Palette) has no source to seed from
          yet, so that path still goes through the generic form. */}
      {editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'structured_document_extractor' ? (
        <DocumentExtractorConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewExtractions={(c) => {
            setEditingComponent(null);
            setReviewExtractionsTarget(c);
          }}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'ocr_extractor' ? (
        <OcrExtractorConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewExtractions={(c) => {
            setEditingComponent(null);
            setReviewExtractionsTarget(c);
          }}
        />
      ) : editingComponent && currentProject && ['text_classifier', 'zero_shot_classifier', 'image_classifier'].includes(extractComponentId(editingComponent.component_type)) ? (
        <ClassifierConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewClassification={(c) => {
            setEditingComponent(null);
            setReviewClassificationTarget(c);
          }}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'video_scene_summarizer' ? (
        <VideoSceneConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewScenes={(c) => {
            setEditingComponent(null);
            setReviewScenesTarget(c);
          }}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'video_frame_extract_asset' ? (
        <VideoFrameExtractConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'video_audio_extract_asset' ? (
        <VideoAudioExtractConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'video_metadata_extractor' ? (
        <VideoMetadataConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'audio_diarized_transcriber' ? (
        <AudioDiarizedConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewTranscripts={(c) => {
            setEditingComponent(null);
            setReviewTranscriptsTarget(c);
          }}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'audio_transcriber' ? (
        <AudioTranscriberConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'mlflow_model_inference' ? (
        <MlflowInferenceConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewPredictions={(c) => {
            setEditingComponent(null);
            setReviewPredictionsTarget(c);
          }}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'automl_asset' ? (
        <AutoMLConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewPredictions={(c) => {
            setEditingComponent(null);
            setReviewPredictionsTarget(c);
          }}
          onViewEvaluation={(c) => {
            setEditingComponent(null);
            setEvaluationTarget(c);
          }}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'llm_judge' ? (
        <LlmJudgeConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewJudgments={(c) => {
            setEditingComponent(null);
            setReviewJudgmentsTarget(c);
          }}
        />
      ) : editingComponent && currentProject && extractComponentId(editingComponent.component_type) === 'context_engineering_pipeline' && fitsKnowledgeBaseForm(editingComponent.attributes) ? (
        <ContextEngineeringConfigStep
          componentType={editingComponent.component_type}
          component={editingComponent}
          onDone={() => setEditingComponent(null)}
          onClose={() => setEditingComponent(null)}
          onReviewKnowledgeBase={(c) => {
            setEditingComponent(null);
            setReviewKnowledgeBaseTarget(c);
          }}
        />
      ) : (editingComponent || addingComponentType) && currentProject && (
        <ComponentConfigModal
          key={`${editingComponent?.id ?? 'new'}:${editingFormVersion}`}
          component={editingComponent}
          componentType={addingComponentType || undefined}
          initialAttributes={addingAttributes}
          reads={editingComponent ? undefined : getMapDrop()?.after}
          group={(() => {
            const beside = editingComponent ? undefined : getMapDrop()?.after ?? getMapDrop()?.before;
            return beside && currentProject?.graph.nodes.find((n) => (n.data.asset_key || n.id) === beside)?.data.group_name;
          })()}
          onSave={handleSaveComponent}
          onInstanceCreated={() => { stepMade.current = true; }}
          onClose={() => {
            if (!stepMade.current) setMapDrop(null); // cancelled: nothing is coming to the spot it was dropped on
            setEditingComponent(null);
            setAddingComponentType(null);
          }}
          onOpenVisualEditor={handleOpenVisualEditor}
          onEditWithGenie={(c) => {
            setEditingComponent(null);
            setAddingComponentType(null);
            setGenieEditTarget(c);
          }}
          onReviewExtractions={(c) => {
            setEditingComponent(null);
            setAddingComponentType(null);
            setReviewExtractionsTarget(c);
          }}
        />
      )}

      {ingestionWizardType && currentProject && (() => {
        const Wizard = isReplicationType(ingestionWizardType) ? ReplicationWizard : IngestionWizard;
        return (
          <Wizard
            componentType={ingestionWizardType}
            prefill={ingestionPrefill}
            onClose={() => setIngestionWizardType(null)}
            onSave={async (component) => {
              await handleSaveComponent(component);
              setIngestionWizardType(null);
            }}
            onUseFullForm={(type) => {
              const kept = ingestionPrefill?.attributes;
              setIngestionWizardType(null);
              setAddingComponentType(type, kept);
            }}
          />
        );
      })()}

      {genieEditTarget && currentProject && (
        <AgentPipelineBuilder
          editingComponent={genieEditTarget}
          onClose={() => setGenieEditTarget(null)}
        />
      )}

      {reviewExtractionsTarget && currentProject && (
        <DocumentExtractionReview
          projectId={currentProject.id}
          assetKey={reviewExtractionsTarget.attributes?.asset_name || reviewExtractionsTarget.id}
          onClose={() => setReviewExtractionsTarget(null)}
        />
      )}

      {reviewClassificationTarget && currentProject && (() => {
        const cid = extractComponentId(reviewClassificationTarget.component_type);
        const cfg = CLASSIFIER_TYPE_CONFIG[cid] || CLASSIFIER_TYPE_CONFIG.text_classifier;
        return (
          <ClassificationReview
            projectId={currentProject.id}
            assetKey={reviewClassificationTarget.attributes?.asset_name || reviewClassificationTarget.id}
            inputColumn={reviewClassificationTarget.attributes?.[cfg.columnField] || cfg.columnDefault}
            isImage={cfg.isImage}
            onClose={() => setReviewClassificationTarget(null)}
          />
        );
      })()}

      {reviewScenesTarget && currentProject && (
        <ClassificationReview
          projectId={currentProject.id}
          assetKey={reviewScenesTarget.attributes?.asset_name || reviewScenesTarget.id}
          inputColumn="frame_path"
          isImage
          onClose={() => setReviewScenesTarget(null)}
        />
      )}

      {reviewTranscriptsTarget && currentProject && (
        <ClassificationReview
          projectId={currentProject.id}
          assetKey={reviewTranscriptsTarget.attributes?.asset_name || reviewTranscriptsTarget.id}
          onClose={() => setReviewTranscriptsTarget(null)}
        />
      )}

      {reviewPredictionsTarget && currentProject && (
        <ClassificationReview
          projectId={currentProject.id}
          assetKey={reviewPredictionsTarget.attributes?.asset_name || reviewPredictionsTarget.id}
          onClose={() => setReviewPredictionsTarget(null)}
        />
      )}

      {evaluationTarget && currentProject && (
        <Suspense fallback={null}>
          <ModelEvaluationPanel
            projectId={currentProject.id}
            assetKey={evaluationTarget.attributes?.asset_name || evaluationTarget.id}
            onClose={() => setEvaluationTarget(null)}
          />
        </Suspense>
      )}

      {pendingAutoMLUpstreamAssetKey && currentProject && (
        <AutoMLConfigStep
          componentType="automl_asset"
          initialAttributes={{ upstream_asset_key: pendingAutoMLUpstreamAssetKey }}
          onDone={() => {
            setPendingAutoMLUpstreamAssetKey(null);
            useProjectStore.getState().loadProject(currentProject.id);
          }}
          onClose={() => setPendingAutoMLUpstreamAssetKey(null)}
        />
      )}

      {pendingJoinLeftAssetKey && currentProject && (
        <JoinConfigStep
          initialLeftAssetKey={pendingJoinLeftAssetKey}
          onDone={() => setPendingJoinLeftAssetKey(null)}
          onClose={() => setPendingJoinLeftAssetKey(null)}
        />
      )}

      {reviewJudgmentsTarget && currentProject && (
        <ClassificationReview
          projectId={currentProject.id}
          assetKey={reviewJudgmentsTarget.attributes?.asset_name || reviewJudgmentsTarget.id}
          inputColumn={reviewJudgmentsTarget.attributes?.response_column}
          onClose={() => setReviewJudgmentsTarget(null)}
        />
      )}

      {reviewKnowledgeBaseTarget && currentProject && (
        <ClassificationReview
          projectId={currentProject.id}
          assetKey={reviewKnowledgeBaseTarget.attributes?.asset_name || reviewKnowledgeBaseTarget.id}
          inputColumn="chunk_text"
          excludeColumns={['embedding']}
          onClose={() => setReviewKnowledgeBaseTarget(null)}
        />
      )}

      {/* Dagster Startup Modal */}
      {showDagsterStartupModal && currentProject && (
        <DagsterStartupModal
          projectId={currentProject.id}
          onClose={() => setShowDagsterStartupModal(false)}
          onSuccess={(url) => {
            setShowDagsterStartupModal(false);
            openExternalUrl(url);
          }}
        />
      )}


      {/* Dependency Installation Output Dialog */}
      {showDependencyOutputDialog && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-3xl max-h-[80vh] flex flex-col">
            <div className="flex items-center justify-between p-6 border-b">
              <h2 className="text-lg font-semibold">
                {dependencyInstallStatus === 'installing' && 'Dependency installation in progress'}
                {dependencyInstallStatus === 'success' && 'Dependency installation complete'}
                {dependencyInstallStatus === 'error' && 'Dependency installation failed'}
              </h2>
              <button onClick={() => setShowDependencyOutputDialog(false)}>
                <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {dependencyInstallOutput ? (
                <pre className="bg-gray-900 text-gray-100 p-4 rounded-lg overflow-x-auto text-xs whitespace-pre-wrap">
                  {dependencyInstallOutput}
                </pre>
              ) : (
                <p className="text-gray-500 text-sm">No output available yet...</p>
              )}
            </div>

            <div className="p-4 border-t flex justify-end">
              <button
                onClick={() => setShowDependencyOutputDialog(false)}
                className="px-4 py-2 text-sm bg-gray-600 text-white rounded-md hover:bg-gray-700"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Validation Results Dialog */}
      {showValidationDialog && validationResult && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-3xl max-h-[80vh] flex flex-col">
            <div className="flex items-center justify-between p-6 border-b">
              <h2 className="text-lg font-semibold">
                {validationResult.valid ? 'Validation successful' : validationResult.valid == null ? 'Validation in progress' : 'Validation failed'}
              </h2>
              <button onClick={() => setShowValidationDialog(false)}>
                <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {validationResult.valid == null ? (
                // `valid: null` = not a result yet (a check or asset generation is still
                // running). Never present it as a failure, and never offer Delete buttons.
                <div className="flex items-start gap-3 text-gray-700">
                  <Loader2 className="w-5 h-5 animate-spin mt-0.5 flex-shrink-0" />
                  <div>
                    <p className="font-medium">Checking your project…</p>
                    <p className="text-sm text-gray-500 mt-1">
                      {validationResult.message || 'Validation will finish in a moment.'} This updates automatically.
                    </p>
                  </div>
                </div>
              ) : validationResult.valid ? (
                <div>
                  <p className="text-green-700 mb-4">{validationResult.message}</p>
                  {validationResult.details?.stdout && (
                    <div className="mt-4">
                      <h3 className="text-sm font-semibold text-gray-700 mb-2">Full Output:</h3>
                      <pre className="bg-gray-900 text-gray-100 p-4 rounded-lg overflow-x-auto text-xs">
                        {validationResult.details.stdout}
                      </pre>
                    </div>
                  )}
                  {validationResult.details?.warnings && (
                    <div className="mt-4">
                      <h3 className="text-sm font-semibold text-gray-700 mb-2">Warnings:</h3>
                      <pre className="bg-yellow-50 text-yellow-900 p-4 rounded-lg overflow-x-auto text-xs border border-yellow-200">
                        {validationResult.details.warnings}
                      </pre>
                    </div>
                  )}
                </div>
              ) : (
                <div>
                  {/* One-line headline only. The full text lives in the formatted "Error Details"
                      / "Full Error Output" blocks below, so a long `error` must never print twice up here. */}
                  {(() => {
                    const full: string = String(validationResult.error ?? '');
                    const firstLine = full.split('\n').find((l) => l.trim()) ?? '';
                    const headline = firstLine.length > 200 ? `${firstLine.slice(0, 200)}…` : firstLine;
                    const hasFormattedDetails = !!(validationResult.details?.validation_error || validationResult.details?.stderr);
                    return (
                      <>
                        <p className="text-red-700 mb-4 font-medium">{headline}</p>
                        {full.trim() !== headline && !hasFormattedDetails && (
                          <pre className="mb-4 bg-red-50 text-red-900 p-4 rounded-lg overflow-x-auto text-xs border border-red-200 whitespace-pre-wrap">{full}</pre>
                        )}
                      </>
                    );
                  })()}

                  {currentProject && !(currentProject as any).is_dagster_plus &&
                    /no AssetsDefinition objects supply these keys|Invalid selected keys|Selected keys must be a subset/.test(
                      [validationResult.error, validationResult.details?.validation_error, validationResult.details?.stderr].filter(Boolean).join('\n')
                    ) && (
                    <div className="mb-4 p-4 bg-amber-50 border border-amber-200 rounded-md">
                      <h3 className="text-sm font-semibold text-amber-900 mb-1">Something points at an asset that no longer exists</h3>
                      <p className="text-xs text-amber-800 mb-3">
                        A schedule, job, check or dependency still names a deleted asset, which stops the whole project loading.
                        You'll see exactly what changes before anything is touched.
                      </p>
                      <button
                        onClick={handleResolveMissingAssets}
                        disabled={isResolvingMissing || isValidating}
                        className="px-3 py-1.5 text-sm font-medium rounded-md bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
                      >
                        {isResolvingMissing ? 'Working…' : 'Clean up references to missing assets'}
                      </button>
                    </div>
                  )}

                  {currentProject && !(currentProject as any).is_dagster_plus && (
                    <AiFixPanel
                      projectId={currentProject.id}
                      errorText={[
                        validationResult.error,
                        validationResult.details?.validation_error,
                        validationResult.details?.stderr,
                      ].filter(Boolean).join('\n\n')}
                      onKept={async () => {
                        await useProjectStore.getState().loadProject(currentProject.id, { silent: true });
                        await handleViewValidationDetails();
                      }}
                    />
                  )}

                  {(!validationResult.failing_components || validationResult.failing_components.length === 0) &&
                    currentProject && currentProject.components && currentProject.components.length > 0 && (
                    <div className="mb-4 p-4 bg-gray-50 border border-gray-200 rounded-md">
                      <div className="flex items-center justify-between mb-2">
                        <h3 className="text-sm font-semibold text-gray-900">
                          Couldn't parse specific components from the error. Delete broken components manually:
                        </h3>
                        <button
                          onClick={handleViewValidationDetails}
                          disabled={isValidating}
                          className="text-xs text-primary hover:underline font-medium disabled:opacity-50"
                        >
                          {isValidating ? 'Retrying…' : 'Retry validation'}
                        </button>
                      </div>
                      <ul className="space-y-1 max-h-48 overflow-y-auto">
                        {currentProject.components.map((c) => (
                          <li key={c.id} className="flex items-center justify-between text-sm">
                            <span className="min-w-0 truncate">
                              <code className="bg-white px-2 py-0.5 rounded border border-gray-200 text-gray-800">{c.id}</code>
                              <span className="ml-2 text-xs text-gray-500 truncate">{c.component_type}</span>
                            </span>
                            <button
                              onClick={() => handleDeleteBrokenComponents([c.id])}
                              disabled={isDeletingBroken}
                              className="text-xs text-red-600 hover:underline font-medium disabled:opacity-50 ml-3 flex-shrink-0"
                            >
                              Delete
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {validationResult.failing_components?.length > 0 && (
                    <div className="mb-4 p-4 bg-amber-50 border border-amber-200 rounded-md">
                      <div className="flex items-center justify-between mb-2">
                        <h3 className="text-sm font-semibold text-amber-900">
                          {validationResult.failing_components.length} component{validationResult.failing_components.length === 1 ? '' : 's'} appear{validationResult.failing_components.length === 1 ? 's' : ''} in the error:
                        </h3>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={handleViewValidationDetails}
                            disabled={isValidating}
                            className="text-xs text-primary hover:underline font-medium disabled:opacity-50"
                          >
                            {isValidating ? 'Retrying…' : 'Retry validation'}
                          </button>
                          <span className="text-amber-300">·</span>
                          <button
                            onClick={() => handleDeleteBrokenComponents(validationResult.failing_components)}
                            disabled={isDeletingBroken}
                            className="text-xs text-red-600 hover:underline font-medium disabled:opacity-50"
                          >
                            {isDeletingBroken ? 'Deleting…' : 'Delete all these'}
                          </button>
                        </div>
                      </div>
                      <ul className="space-y-1">
                        {validationResult.failing_components.map((cid: string) => (
                          <li key={cid} className="flex items-center justify-between text-sm">
                            <code className="bg-white px-2 py-0.5 rounded border border-amber-200 text-amber-900 truncate max-w-xs">
                              {cid}
                            </code>
                            <div className="flex items-center gap-3">
                              <button
                                onClick={() => {
                                  setShowValidationDialog(false);
                                  const path = `src/${currentProject?.root_module || currentProject?.directory_name || ''}/defs/${cid}/defs.yaml`;
                                  handleOpenFile(path);
                                }}
                                className="text-xs text-primary hover:underline font-medium"
                              >
                                Open defs.yaml
                              </button>
                              <button
                                onClick={() => handleDeleteBrokenComponents([cid])}
                                disabled={isDeletingBroken}
                                className="text-xs text-red-600 hover:underline font-medium disabled:opacity-50"
                              >
                                Delete
                              </button>
                            </div>
                          </li>
                        ))}
                      </ul>
                      <p className="text-xs text-amber-800 mt-3">
                        Tip: missing required fields (e.g. <code>file_path</code>, <code>connection_string</code>) are the most common cause. Check for <code>TODO_</code> placeholders left by Dagster AI.
                      </p>
                    </div>
                  )}

                  {validationResult.details?.validation_error && (
                    <div className="mt-4">
                      <h3 className="text-sm font-semibold text-gray-700 mb-2">Error Details:</h3>
                      <pre className="bg-red-50 text-red-900 p-4 rounded-lg overflow-x-auto text-xs border border-red-200">
                        {validationResult.details.validation_error}
                      </pre>
                    </div>
                  )}

                  {validationResult.details?.stderr && (
                    <div className="mt-4">
                      <h3 className="text-sm font-semibold text-gray-700 mb-2">Full Error Output:</h3>
                      <pre className="bg-gray-900 text-gray-100 p-4 rounded-lg overflow-x-auto text-xs">
                        {validationResult.details.stderr}
                      </pre>
                    </div>
                  )}

                  <div className="mt-6 p-4 bg-yellow-50 border border-yellow-200 rounded-md">
                    <h4 className="text-sm font-semibold text-yellow-800 mb-2">Common issues:</h4>
                    <ul className="text-sm text-yellow-700 space-y-1 list-disc list-inside">
                      <li>Check for syntax errors in Python files</li>
                      <li>Verify all imports are correct</li>
                      <li>Ensure asset definitions don't have conflicts</li>
                      <li>Check that all required dependencies are installed</li>
                    </ul>
                  </div>
                </div>
              )}
            </div>

            <div className="p-4 border-t flex justify-end">
              <button
                onClick={() => setShowValidationDialog(false)}
                className="px-4 py-2 text-sm bg-gray-600 text-white rounded-md hover:bg-gray-700"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Data Preview Modal (Visual Editor) */}
      {showDataPreview && currentProject && (
        <DataPreviewModal
          // Switching the step being edited opens a fresh editor on that step's input.
          key={dataPreviewPipeline ? `${dataPreviewPipeline.componentId}:${dataPreviewPipeline.stepIndex}` : dataPreviewToTransform ? 'transform' : 'preview'}
          isOpen={showDataPreview}
          onClose={() => { if (!stepMade.current) setMapDrop(null); setShowDataPreview(false); }}
          initialMode={dataPreviewToTransform ? 'transform' : 'view'}
          projectId={currentProject.id}
          assetKey={dataPreviewAssetKey}
          assetName={dataPreviewAssetName}
          existingComponentAttributes={dataPreviewComponentAttributes}
          existingComponentId={dataPreviewComponentId}
          existingPipeline={dataPreviewPipeline}
          onTransformerCreated={() => { stepMade.current = true; useProjectStore.getState().loadProject(currentProject.id, { silent: true }); }}
          onHandoffToAutoML={(newAssetKey) => {
            setShowDataPreview(false);
            setPendingAutoMLUpstreamAssetKey(newAssetKey);
          }}
          onHandoffToJoin={(newAssetKey) => {
            setShowDataPreview(false);
            setPendingJoinLeftAssetKey(newAssetKey);
          }}
        />
      )}

      {/* Header-level "Push to GitHub" for local projects — reported as
          hidden when it only lived inside ProjectManager's "..." Actions
          menu. This is a second trigger for the same dialog, not a
          replacement; that one still works too. */}
      {currentProject && !(currentProject as any)?.is_dagster_plus && (
        <GitCommitDialog
          open={headerGitCommitOpen}
          onOpenChange={setHeaderGitCommitOpen}
          projectId={currentProject.id}
          defaultMessage="Update from Dagster Designer"
          defaultRepoName={currentProject.name}
        />
      )}

      {/* Local-project "Publish to Dagster+" — previously didn't exist
          anywhere for a project that isn't already Dagster+-connected;
          the Dagster+-connected version of this lives in the "Publish"
          header dropdown further up (Publish sandbox directly to
          Serverless), which needs org/token/deployment already stored
          on the project record. This collects them inline instead. */}
      {currentProject && !(currentProject as any)?.is_dagster_plus && (
        <PublishServerlessDialog
          open={localPublishOpen}
          onOpenChange={setLocalPublishOpen}
          projectId={currentProject.id}
          projectName={currentProject.name}
        />
      )}

      {/* "New asset check" — routed here instead of TemplateBuilder's own
          asset-check generator (see openNewPrimitive above). */}
      {currentProject && (
        <AddMonitorDialog
          open={addMonitorOpen}
          onOpenChange={(o) => { setAddMonitorOpen(o); if (!o) setAddMonitorInitialAsset(undefined); }}
          projectId={currentProject.id}
          initialTargetAsset={addMonitorInitialAsset}
        />
      )}

      {/* Template Builder Modal — opened from Automation "New" buttons */}
      {templateBuilderTab && currentProject && (
        <div className="fixed inset-0 bg-black/40 z-40 flex items-center justify-center p-6">
          <div
            className="bg-white rounded-lg shadow-2xl w-full max-w-6xl h-[85vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex-shrink-0 flex items-center justify-between px-5 py-3 border-b border-gray-200">
              <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                {(() => {
                  const iconMap: Record<string, React.ComponentType<{ className?: string }>> = {
                    schedule: Clock,
                    job: Play,
                    sensor: Radar,
                    asset_check: CheckCircle,
                    freshness_policy: Timer,
                  };
                  const Icon = iconMap[templateBuilderTab];
                  return Icon ? <Icon className="w-4 h-4 text-primary" /> : null;
                })()}
                <span>New {templateBuilderTab.replace(/_/g, ' ')}</span>
                {templateBuilderAssetKey && (
                  <span className="text-xs text-gray-500 font-normal">
                    for <code className="bg-gray-100 px-1.5 py-0.5 rounded">{templateBuilderAssetKey}</code>
                  </span>
                )}
              </h2>
              <button
                onClick={() => {
                  setTemplateBuilderTab(null);
                  setTemplateBuilderAssetKey(null);
                }}
                className="p-1 text-gray-400 hover:text-gray-600 rounded"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              <TemplateBuilder
                initialTab={templateBuilderTab}
                initialAssetKey={templateBuilderAssetKey}
                hideSubNav
              />
            </div>
          </div>
        </div>
      )}

      {isCloudProject && currentProject && (
        <>
          <QuickScheduleDialog
            open={quickScheduleOpen}
            onOpenChange={setQuickScheduleOpen}
            assets={schedulableAssets}
            onCreate={createQuickSchedule}
            onOpenFullDialog={() => { setAddComponentProducesFilter(['schedule']); setAddComponentOpen(true); }}
          />
          <AddComponentModal
            open={addComponentOpen}
            onOpenChange={setAddComponentOpen}
            projectId={currentProject.id}
            onConfigure={setDraftAuthoring}
            initialProducesFilter={addComponentProducesFilter}
          />
          {draftAuthoring && (
            <ComponentConfigModal
              component={null}
              componentType={draftAuthoring.componentType}
              schemaOverride={draftAuthoring.schema}
              initialAttributes={draftAuthoring.initialAttributes}
              mode="draft"
              availableAssetsOverride={draftAuthoring.availableAssets}
              availableJobs={draftAuthoring.availableJobs}
              availableSchedules={draftAuthoring.availableSchedules}
              availableSensors={draftAuthoring.availableSensors}
              onSave={() => { /* never called in draft mode */ }}
              onSaveDraft={async (attributes) => {
                // Serialise attributes back into a full defs.yaml doc.
                const { default: _yaml } = await import('js-yaml');
                const yamlStr = _yaml.dump(
                  { type: draftAuthoring.componentType, attributes },
                  { lineWidth: 100 },
                );
                if (draftAuthoring.target === 'sandbox') {
                  const { designerLocApi } = await import('./services/api');
                  const r = await designerLocApi.scaffoldComponent(currentProject.id, {
                    component_type: draftAuthoring.componentType,
                    attributes_yaml: yamlStr,
                  });
                  notify.success(
                    r.restarted
                      ? `Installed ${r.package ?? 'component'} + wrote defs.yaml. Sandbox restarting…`
                      : `Wrote defs.yaml — sandbox hot-reloading`,
                  );
                  // The canvas merges sandbox assets from a live query
                  // against the (possibly just-restarted) subprocess —
                  // reload now for the hot-reload case, then poll for
                  // "ready" and reload again so a restart's new asset
                  // shows up without the user having to navigate away
                  // and back.
                  useProjectStore.getState().loadProject(currentProject.id);
                  if (r.restarted) {
                    const deadline = Date.now() + 60_000;
                    while (Date.now() < deadline) {
                      await new Promise((res) => setTimeout(res, 2000));
                      try {
                        const s = await designerLocApi.status(currentProject.id);
                        if (s.status === 'ready') break;
                        if (s.status === 'error') return;
                      } catch { /* keep polling */ }
                    }
                    useProjectStore.getState().loadProject(currentProject.id);
                  }
                } else {
                  const { draftsApi, previewApi } = await import('./services/api');
                  await draftsApi.create(currentProject.id, {
                    location_name: draftAuthoring.location,
                    deployment_name: draftAuthoring.deployment,
                    component_type: draftAuthoring.componentType,
                    attributes: yamlStr,
                  });
                  notify.success('Saved as a draft. Open a pull request to try it on Dagster+.');
                  refreshDrafts();
                  setDraftsPanelOpen(true);
                  // Fire-and-forget pre-warm: if the target is a long-lived
                  // deployment, backend starts BD creation in the background
                  // so a later Cloud click completes in ~1s. Branch targets
                  // no-op server-side (fast path applies state directly).
                  // A library component is tried out on its pull request's own branch deployment instead.
                  if (draftAuthoring.deployment && !draftAuthoring.componentType.startsWith('dagster_community_components.')) {
                    previewApi.prewarmRemote(
                      currentProject.id,
                      draftAuthoring.deployment,
                      draftAuthoring.location,
                    ).catch(() => { /* prewarm is best-effort */ });
                  }
                }
              }}
              onClose={() => setDraftAuthoring(null)}
            />
          )}
          <DraftsPanel
            open={draftsPanelOpen}
            onOpenChange={setDraftsPanelOpen}
            projectId={currentProject.id}
            refreshKey={draftsRefreshKey}
            onDraftsChanged={refreshDrafts}
          />
        </>
      )}

      <NotificationHost />
      <SettingsHost />
      <HelpHost />
      <TourHost />
      <DropImportOverlay />
      <DeepLinkHost onOpenAsset={(nodeId) => { setActiveMainTab('assets'); setDetailNodeId(nodeId); }} />
      <OpenFromOsHost />
      <LiveRefreshHost />
      <AgentWatch onOpen={() => setActiveMainTab('agents')} />
      <AskWhatGoesIn />
      <PreferencesHost />
    </div>
  );
}


// Item for the "+ Add" dropdown. Kept local because the dropdown is
// tiny and unique to the header — no reason to build another component.
function QuickAddItem({ label, onSelect }: { label: string; onSelect: () => void }) {
  return (
    <DropdownMenu.Item
      className="flex items-center gap-2 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded cursor-pointer outline-none"
      onSelect={onSelect}
    >
      {label}
    </DropdownMenu.Item>
  );
}

export default App;
