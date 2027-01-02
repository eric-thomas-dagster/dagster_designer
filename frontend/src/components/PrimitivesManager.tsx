import { LastRun, useLastRuns } from './LastRun';
import { useState, useEffect } from 'react';
import { freshnessWord } from '@/lib/status';
import { AutomationTimeline } from './AutomationTimeline';
import { asRule, withLastMade } from '@/lib/lateData';
import { openDrafts } from '@/lib/livePlace';
import { LateData } from './LateData';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import * as Tabs from '@radix-ui/react-tabs';
import * as Dialog from '@radix-ui/react-dialog';
import Editor from '@monaco-editor/react';
import { approvalPart, scheduleName } from '@/lib/runName';
import { jobsOfSchedules, jobPiece, pieceOf, startOf, taskJob, pipelineName, pipelineOf, sayAutomation, startersOf, startsOf, whatItDoes } from '@/lib/pipelines';
import { AutomationHistory } from './AutomationHistory';
import { PipelinePicture } from './PipelinePicture';
import { JobTasks, TasksFromDagster } from './JobTasks';
import { stepsIn } from '@/lib/jobTasks';
import { matching } from '@/lib/projectJobs';
import { changeStep } from '@/lib/changeStep';
import { watchLaunch } from '@/lib/launchWatch';
import { LiveChange } from './LiveChange';
import { RefreshButton } from './RefreshButton';
import { RunDialog } from './RunDialog';
import { confirmDialog, notify } from './Notifications';
import { Pencil,
  CalendarClock,
  Clock,
  Play,
  SlidersHorizontal,
  Radar,
  CheckCircle,
  Trash2,
  Eye,
  
  X,
  FileCode,
  Timer,
  Workflow,
  History,
  
} from 'lucide-react';
import { communityTemplatesApi, primitivesApi, pipelinesApi, projectsApi, assetsApi, type Automation, type PrimitiveCategory, type PrimitiveItem } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { useProjectStore } from '@/hooks/useProject';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { InsightMetricCard } from './InsightMetricCard';
import { Loader2 } from 'lucide-react';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { useGroupByCodeLocation } from '@/hooks/useGroupByCodeLocation';
import { GroupByLocationToggle } from './GroupByLocationToggle';
import { AutomationSwitch, ChangeWhenDialog, useAutomations } from './AutomationControls';
import { describeWhen, whenOf } from '@/lib/quickSchedule';

// dg's own `source` field for a component-defined primitive always points
// at its defs.yaml instance (confirmed live: `dg list defs --json` returns
// e.g. "src/synthetic_commerce/defs/customer_master_schedule/defs.yaml:1"
// for a real CronScheduleComponent) -- a plain Python @schedule/@sensor/
// @job's source is its real .py file instead. Strips a trailing ":line"
// before checking the extension.
function isComponentDefsFile(file: string): boolean {
  return file.split(':')[0].endsWith('defs.yaml');
}

const nameOf = (category: string, name: string) => (category === 'job' ? pipelineName(name) : scheduleName(name));

interface PrimitivesManagerProps {
  onNewPrimitive?: (category: string) => void;
  /** Opens the form for a pipeline that is there. */
  onChangePipeline?: (job: string) => void;
  /** Change a late-data rule made here. */
  onChangeRule?: (rule: PrimitiveItem) => void;
  /** The tab to begin on. */
  startOn?: PrimitiveCategory;
  onOpenFile?: (filePath: string) => void;
  openPrimitive?: { category: string; name: string; assetKey?: string } | null;
  onOpenPrimitiveConsumed?: () => void;
  /** Jump to a specific asset's detail page (e.g. clicking a target asset
   *  chip on a cloud sensor/job's detail view). */
  onOpenAsset?: (nodeId: string, /** The tab to come back to. */ from?: PrimitiveCategory) => void;
  /** Opens the SAME generic ComponentConfigModal used everywhere else in
   *  the app for editing a component instance -- per explicit feedback,
   *  NOT a one-off read-only viewer built just for this panel. Schedules/
   *  sensors/jobs have no asset-graph node for App.tsx's save path to
   *  resolve a source file from the usual way, so `sourceFile` is passed
   *  alongside the synthetic ComponentInstance this constructs, to be
   *  used as a fallback. */
  onEditComponent?: (component: ComponentInstance, sourceFile: string) => void;
}

export function PrimitivesManager({
  onNewPrimitive,
  onChangePipeline,
  onChangeRule,
  startOn = 'job',
  onOpenFile,
  openPrimitive,
  onOpenAsset,
  onOpenPrimitiveConsumed,
  onEditComponent,
}: PrimitivesManagerProps = {}) {
  const isDark = useIsDarkMode();
  const { currentProject, loadProject } = useProjectStore();
  const [activeTab, setActiveTab] = useState<PrimitiveCategory>(startOn);
  const [looking, setLooking] = useState<string | null>(null);
  const [asTimeline, setAsTimeline] = useState(() => localStorage.getItem('designer:schedules-timeline') === '1');
  const showTimeline = (on: boolean) => { setAsTimeline(on); localStorage.setItem('designer:schedules-timeline', on ? '1' : '0'); };
  const [past, setPast] = useState<string | null>(null);
  const [asked, setAsked] = useState('');
  const [most, setMost] = useState(100);
  useEffect(() => { setAsked(''); setMost(100); }, [currentProject?.id, activeTab]);
  const { simple, advanced } = useSimpleMode();
  // Nearly every schedule and trigger belongs to one pipeline, so they are shown with it, and only have lists of their own for
  // people who want them. Checks are all on the Monitors page.
  const oneList = !advanced;
  const shownTab: PrimitiveCategory = oneList && activeTab !== 'freshness_policy' ? 'job' : activeTab;
  const timelineShown = asTimeline && ['job', 'schedule', 'sensor'].includes(shownTab);
  const newWord = simple
    ? { schedule: 'schedule', job: 'pipeline', sensor: 'trigger', asset_check: 'check', freshness_policy: 'late-data rule' }[shownTab]
    : shownTab.replace(/_/g, ' ');
  const [selectedPrimitive, setSelectedPrimitive] = useState<PrimitiveItem | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [showRunDialog, setShowRunDialog] = useState(false);
  const [selectedJob, setSelectedJob] = useState<{ name: string; location?: string; plain?: boolean } | null>(null);
  // Threaded into RunDialog's assetKeys prop so it can check whether the
  // job's own assets are partitioned -- a job targeting partitioned
  // assets needs a --partition just like materializing one directly
  // does (confirmed live), and the run dialog had no way to know that for
  // jobs at all before this carried its asset selection through.
  const [selectedJobAssetKeys, setSelectedJobAssetKeys] = useState<string[]>([]);
  // Dagster+ projects can have many code locations -- this narrows every
  // tab (schedules/sensors/jobs/checks/freshness) to one at a time. Local
  // projects only ever have a single code location, so the picker stays
  // hidden there.
  const [codeLocationFilter, setCodeLocationFilter] = useState<string>('');
  // Set when a box's check badge opened this tab: show only that asset's checks until cleared.
  const [assetFilter, setAssetFilter] = useState<string>('');
  const [groupByLocationPref, setGroupByLocationPref] = useGroupByCodeLocation();
  const queryClient = useQueryClient();

  const lastRuns = useLastRuns(currentProject?.id, shownTab === 'job');

  // Fetch all primitives (template-created only)
  const { data: manifest } = useQuery({ queryKey: ['community-templates-manifest'], staleTime: 15 * 60_000, queryFn: () => communityTemplatesApi.manifest() });
  const { data: allPrimitives, isLoading: primitivesLoading, refetch: refetchPrimitives } = useQuery({
    queryKey: ['primitives', currentProject?.id],
    queryFn: () => currentProject ? primitivesApi.listAll(currentProject.id) : Promise.reject('No project'),
    enabled: !!currentProject,
    // refetchPrimitives() (this file's own save/delete flows) always
    // forces a fresh fetch regardless of staleTime -- this only stops
    // the redundant automatic refetch on every remount.
    staleTime: 60_000,
  });

  // Fetch all definitions (from dg list defs - includes everything)
  const { data: allDefinitions, isLoading: definitionsLoading, refetch: refetchDefinitions } = useQuery({
    queryKey: ['definitions', currentProject?.id],
    queryFn: () => currentProject ? primitivesApi.getAllDefinitions(currentProject.id) : Promise.reject('No project'),
    enabled: !!currentProject,
    // Backed by the dg-list-defs subprocess path -- same reasoning.
    staleTime: 60_000,
  });

  const { data: automations, isLoading: automationsLoading, error: automationsError } = useAutomations(currentProject?.id, !!(currentProject as any)?.is_dagster_plus || ['schedule', 'sensor', 'job'].includes(activeTab));
  const [changing, setChanging] = useState<Automation | null>(null);

  // Combine refetch functions
  const refetch = () => {
    refetchPrimitives();
    refetchDefinitions();
    void queryClient.invalidateQueries({ queryKey: ['automations'] });
  };

  // Fetch primitive details
  const { data: primitiveDetails, error: primitiveDetailsError, isLoading: primitiveDetailsLoading } = useQuery({
    queryKey: ['primitive-details', currentProject?.id, activeTab, selectedPrimitive?.name, (selectedPrimitive as any)?.asset],
    queryFn: () =>
      currentProject && selectedPrimitive
        ? primitivesApi.getDetails(currentProject.id, activeTab, selectedPrimitive.name, activeTab === 'asset_check' ? (selectedPrimitive as any).asset : undefined)
        : Promise.reject('No selection'),
    enabled: !!currentProject && !!selectedPrimitive && detailsOpen,
    retry: false,
  });

  // Delete mutation
  const deleteMutation = useMutation({
    mutationFn: async ({ category, name, pieces }: { category: PrimitiveCategory; name: string; pieces: string[] }) => {
      const id = currentProject!.id;
      if (!pieces.length) return void (await primitivesApi.delete(id, category, name));
      // A job that goes before what starts it would stop the project loading, so it is last, and that one loads the project.
      for (const [i, piece] of pieces.entries()) await projectsApi.deleteComponentInstance(id, piece, { refresh: i === pieces.length - 1, cascade: false });
      await loadProject(id, { silent: true });
    },
    onError: (e, { category, name }) => notify.problem(e, { title: `"${nameOf(category, name)}" wasn't removed` }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['primitives', currentProject?.id] });
      queryClient.invalidateQueries({ queryKey: ['definitions', currentProject?.id] });
      queryClient.invalidateQueries({ queryKey: ['automations'] });
      setSelectedPrimitive(null);
      setDetailsOpen(false);
    },
  });

  const handleViewDetails = (primitive: PrimitiveItem) => {
    setSelectedPrimitive(primitive);
    setDetailsOpen(true);
  };

  // Opens the real ComponentConfigModal (via App.tsx's onEditComponent ->
  // setEditingComponent) instead of this panel's own read-only Details
  // Dialog -- component_type/attributes come straight from dg's defs.yaml
  // (see _normalize_primitive_file/_parse_automations_from_yaml backend-
  // side). The synthetic id is namespaced by category + name since these
  // have no real ComponentInstance id (no asset-graph node backs them).
  const handleEditPrimitiveComponent = (primitive: PrimitiveItem, category: PrimitiveCategory) => {
    if (!onEditComponent || !primitive.component_type) return;
    const instance: ComponentInstance = {
      id: `primitive_${category}_${primitive.name}`,
      component_type: primitive.component_type,
      label: primitive.name,
      attributes: primitive.attributes || {},
      is_asset_factory: false,
    };
    onEditComponent(instance, primitive.file);
  };

  const handleDelete = async (category: PrimitiveCategory, name: string) => {
    const piece = currentProject ? pieceOf(currentProject, category, name) : undefined;
    const own = category === 'job' && !!currentProject && !!piece && (jobPiece(currentProject, name) ?? taskJob(currentProject, name))?.id === piece.id;
    const ofTasks = own && !!taskJob(currentProject!, name);
    const with_it = category === 'job' && piece ? startersOf(currentProject!, name) : [];
    const also = with_it.length ? ` What starts it goes too: ${with_it.map((c) => scheduleName(c.id)).join(', ')}.` : category === 'job' && piece && !own ? ' The schedule it belongs to goes too.' : '';
    if (await confirmDialog(`${ofTasks ? 'Its tasks go too.' : 'Its steps stay in the project.'}${also}`, { title: `Remove "${nameOf(category, name)}"?`, destructive: true, confirmLabel: 'Remove' })) {
      deleteMutation.mutate({ category, name, pieces: piece ? [...with_it.map((c) => c.id), piece.id] : [] });
    }
  };

  // Search for a discovered primitive's source file or open YAML file directly
  const handleSearchAndOpen = async (primitiveType: string, name: string, filePath?: string) => {
    if (!currentProject) return;

    // For asset checks, always go through the backend search — it knows how to
    // resolve dbt-derived checks to their real location in the dbt project's
    // schema.yml (dg list defs' `source` for dbt checks points at the empty
    // component defs.yaml, which is not useful).
    if (primitiveType !== 'asset_check') {
      // If the primitive is defined in a YAML file (e.g., defs.yaml), open it directly.
      if (filePath && (filePath.includes('.yaml') || filePath.includes('.yml'))) {
        if (onOpenFile) {
          onOpenFile(filePath);
        }
        return;
      }
    }

    // For Python-based primitives, search for the definition
    try {
      const result = await primitivesApi.searchPrimitiveDefinition(
        currentProject.id,
        primitiveType,
        name
      );

      if (result.found && result.file_path && onOpenFile) {
        // Include line number if available
        const fullFilePath = result.line_number
          ? `${result.file_path}:${result.line_number}`
          : result.file_path;
        onOpenFile(fullFilePath);
      } else {
        notify.error(`Could not find source code for ${name}`);
      }
    } catch (error) {
      console.error('Failed to search for primitive:', error);
      notify.error('Failed to search for source code');
    }
  };

  // A job's target asset keys show up under two different shapes
  // depending on how the job came to exist: a real, explicitly-authored
  // JobComponent carries `selection` directly, but a job a
  // CronScheduleComponent (or similar) implicitly creates for itself
  // carries it nested under `attributes.asset_keys` instead -- confirmed
  // live against both customer_master_job and daily_commerce_job (both
  // schedule-generated), which had no top-level `selection` at all,
  // silently leaving the run dialog with nothing to check for partitions.
  const jobAssetKeys = (primitive: PrimitiveItem): string[] => {
    if (Array.isArray(primitive.selection)) return primitive.selection as string[];
    const attrs = (primitive.attributes as Record<string, any> | undefined) || {};
    if (Array.isArray(attrs.asset_keys)) return attrs.asset_keys as string[];
    if (Array.isArray((primitive as any).asset_keys)) return (primitive as any).asset_keys as string[];
    return [];
  };

  /** Run it. Only a pipeline made in parts asks which part first, and a live one whether it should run now. `settings`: change its run settings first. */
  const handleLaunchJob = async (primitive: PrimitiveItem, settings = false) => {
    if (!currentProject) return;
    const live = !!(currentProject as any).is_dagster_plus;
    const location = live ? primitiveCodeLocation(primitive) ?? undefined : undefined;
    const own = live ? undefined : pieceOf(currentProject, 'job', primitive.name)?.attributes?.asset_keys;
    const keys = jobAssetKeys(primitive).length ? jobAssetKeys(primitive) : Array.isArray(own) ? (own as string[]) : [];
    const inParts = currentProject.graph.nodes.some((n) => (n.data as any)?.is_partitioned && keys.includes(String(n.data.asset_key)) && (!location || (n.data as any).code_location === location));
    if (settings || inParts) {
      setSelectedJob({ name: primitive.name, location, plain: !settings });
      setSelectedJobAssetKeys(keys);
      setShowRunDialog(true);
      return;
    }
    const name = pipelineName(primitive.name);
    if (live && !(await confirmDialog(`It runs now in ${(currentProject as any).dagster_plus_deployment || 'Dagster+'}, with the live data.`, { title: `Run ${name}?`, confirmLabel: 'Run it' }))) return;
    try { await startJob(primitive.name, location); } catch (e) { notify.problem(e, { title: `${name} didn't start` }); }
  };

  const startJob = async (job: string, location?: string, config?: Record<string, any>, tags?: Record<string, string>, partition?: string) => {
    const result = await pipelinesApi.launch(currentProject!.id, job, config, tags, location, undefined, partition);
    notify.success(`${pipelineName(job)} is starting.`);
    lastRuns.started(job);
    void watchLaunch(currentProject!.id, result.launch_id, pipelineName(job));
  };

  const handleRunDialogSubmit = async (config?: Record<string, any>, tags?: Record<string, string>, partition?: string) => {
    if (!currentProject || !selectedJob) return;
    try { await startJob(selectedJob.name, selectedJob.location, config, tags, partition); } catch (e) { notify.problem(e, { title: `${pipelineName(selectedJob.name)} didn't start` }); }
  };

  // A primitive's code location, normalized across categories. Schedules/
  // sensors/jobs/checks/freshness-policies each get a `code_location`
  // field from the backend for cloud projects; older cached data (or the
  // `repository` field schedules/sensors also carry, "location::repo")
  // is used as a fallback so this doesn't break on stale hydration.
  const primitiveCodeLocation = (p: PrimitiveItem): string | null => {
    if (p.code_location) return p.code_location;
    if (typeof p.repository === 'string' && p.repository.includes('::')) {
      return p.repository.split('::')[0];
    }
    return null;
  };

  // Merge template-created primitives with discovered definitions
  const getRawMergedPrimitives = (category: PrimitiveCategory): Array<PrimitiveItem & { isManaged: boolean }> => {
    const categoryKey = category === 'schedule' ? 'schedules'
      : category === 'job' ? 'jobs'
      : category === 'sensor' ? 'sensors'
      : category === 'asset_check' ? 'asset_checks'
      : 'freshness_policies';

    // Get primitives from the fast /list endpoint (includes template-created + stored graph data)
    const primitives = allPrimitives?.primitives?.[categoryKey] || [];

    // For asset_checks, the /list endpoint now returns them from the stored graph
    // so we don't need to fetch from the slow /definitions endpoint
    if (category === 'asset_check') {
      // All asset checks from /list are considered "discovered" (from stored graph)
      const result = primitives.map(p => ({
        ...p,
        asset: (p as any).asset_key || p.asset, // Ensure asset field is set
        isManaged: false, // Asset checks from stored graph are "discovered"
      }));
      return result;
    }

    // For other categories (jobs, schedules, sensors), merge with definitions if available
    const templatePrimitives = primitives;
    // Until Dagster has loaded the project, a schedule's own job comes from the files: the row would otherwise change under the pointer,
    // with Run where the pencil was.
    const definitionPrimitives: Array<{ name: string }> = allDefinitions?.[categoryKey]
      ?? (category === 'job' && currentProject && !(currentProject as any).is_dagster_plus ? jobsOfSchedules(currentProject).map((name) => ({ name })) : []);

    // Mark template primitives as managed
    const managed = templatePrimitives.map(p => ({ ...p, isManaged: true }));

    // Add discovered primitives that aren't already in template primitives
    const managedNames = new Set(managed.map(p => p.name));
    const discovered = definitionPrimitives
      .filter(d => !managedNames.has(d.name))
      .map(d => ({
        name: d.name,
        description: (d as any).description || '',
        file: (d as any).source || 'N/A',
        cron_schedule: (d as any).cron_schedule,
        asset: (d as any).asset_key, // For asset checks
        isManaged: false,
      } as PrimitiveItem & { isManaged: boolean }));

    return [...managed, ...discovered];
  };

  const getMergedPrimitives = (category: PrimitiveCategory): Array<PrimitiveItem & { isManaged: boolean }> => {
    let items = getRawMergedPrimitives(category);
    if (assetFilter && category === 'asset_check') items = items.filter((p) => (p as any).asset === assetFilter);
    if (!codeLocationFilter) return items;
    return items.filter((p) => primitiveCodeLocation(p) === codeLocationFilter);
  };

  const isCloudProject = !!(currentProject as any)?.is_dagster_plus;
  /** Schedules or triggers that no pipeline in the list shows. */
  const known = (p?: PrimitiveItem) => ({ automations, catalog: manifest?.components, location: isCloudProject && p ? primitiveCodeLocation(p) ?? undefined : undefined });
  /** When it runs next, unless its time was changed and Dagster is still loading that: then it only knows the old one. */
  const nextOf = (a?: Automation) => {
    const now = !isCloudProject && a ? currentProject?.components.find((c) => c.attributes?.schedule_name === a.name)?.attributes?.cron_expression : undefined;
    return a?.on && a.next && (!now || now === a.cron) ? new Date(a.next * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : null;
  };
  const onTheirOwn = (category: 'schedule' | 'sensor') => {
    const id = (location: string | null | undefined, name: string) => `${(isCloudProject && location) || ''}::${name}`;
    const shown = new Set(getMergedPrimitives('job').flatMap((j) => startsOf(currentProject!, j.name, known(j)).filter((s) => s.kind === category).map((s) => id(primitiveCodeLocation(j), s.name))));
    // Until Dagster runs nobody knows what a trigger starts, but these always start the job of the same name.
    const jobs = new Set(getMergedPrimitives('job').map((j) => j.name));
    return getMergedPrimitives(category).filter((p) => !(approvalPart(p.name) && jobs.has(p.name.replace(/_sensor$/, '_job'))) && !shown.has(id(primitiveCodeLocation(p), p.name)));
  };
  const codeLocationOptions = isCloudProject
    ? Array.from(new Set(
        (['schedule', 'job', 'sensor', 'asset_check', 'freshness_policy'] as const)
          .flatMap((c) => getRawMergedPrimitives(c))
          .map(primitiveCodeLocation)
          .filter((loc): loc is string => !!loc)
      )).sort()
    : [];

  // When a badge is clicked in the asset graph, switch to the right category
  // and open the details modal for that primitive.
  useEffect(() => {
    if (!openPrimitive || !currentProject) return;
    // Wait for the list: opening before it loads found nothing and showed "Couldn't find ..." for a check that exists.
    if (!allPrimitives) return;
    const { category, name, assetKey } = openPrimitive;
    const validCategories: PrimitiveCategory[] = ['schedule', 'job', 'sensor', 'asset_check', 'freshness_policy'];
    if (!validCategories.includes(category as PrimitiveCategory)) {
      onOpenPrimitiveConsumed?.();
      return;
    }
    setActiveTab(category as PrimitiveCategory);
    if (category === 'asset_check') setAssetFilter(assetKey || '');
    const items = getRawMergedPrimitives(category as PrimitiveCategory);
    const forAsset = assetKey ? items.filter((p) => (p as any).asset === assetKey) : items;
    // Several checks on this asset: the filtered list is the answer. One: open it.
    if (category === 'asset_check' && assetKey && forAsset.length > 1) {
      onOpenPrimitiveConsumed?.();
      return;
    }
    const match = forAsset.find((p) => p.name === name) ?? items.find((p) => p.name === name);
    if (match) {
      setSelectedPrimitive(match);
      setDetailsOpen(true);
    } else {
      notify.info(`Couldn't find ${category} "${name}" — it may not be discovered yet. Try refreshing.`);
    }
    onOpenPrimitiveConsumed?.();
  }, [openPrimitive?.category, openPrimitive?.name, openPrimitive?.assetKey, currentProject?.id, !!allPrimitives]);

  const { data: made } = useQuery({ queryKey: ['last-made', currentProject?.id], queryFn: () => projectsApi.lastMade(currentProject!.id), enabled: !!currentProject && !isCloudProject && shownTab === 'freshness_policy', staleTime: 30_000 });
  // On this computer a rule that isn't on any table does nothing, so only the ones that are count.
  const lateRules = isCloudProject ? getMergedPrimitives('freshness_policy').map((r) => ({ ...r, rule: asRule(r.policy) })) : withLastMade(getMergedPrimitives('freshness_policy').filter((r) => r.asset_key), made?.assets);
  const removeRule = async (rule: PrimitiveItem) => {
    if (!currentProject) return;
    if (isCloudProject) {
      try {
        await projectsApi.draftLateRule(currentProject.id, rule.code_location ?? '', [rule.asset_key], null);
        notify.success('Saved as a draft. Open a pull request to take it off on Dagster+.');
        openDrafts();
      } catch (e) { notify.problem(e, { title: 'The rule wasn’t removed' }); }
      return;
    }
    if (!(await confirmDialog(`${rule.asset_key} is no longer watched for being late. Its data stays.`, { title: 'Remove this rule?', destructive: true, confirmLabel: 'Remove' }))) return;
    try {
      await projectsApi.setLateRule(currentProject.id, [rule.asset_key], null);
      await loadProject(currentProject.id);
      for (const key of ['primitives', 'home-schedules', 'freshness-primitives']) void queryClient.invalidateQueries({ queryKey: [key, currentProject.id] });
    } catch (e) { notify.problem(e, { title: 'The rule wasn’t removed' }); }
  };

  const renderPrimitivesList = (primitives: Array<PrimitiveItem & { isManaged: boolean }>, category: PrimitiveCategory) => {
    const isCloud = !!(currentProject as any)?.is_dagster_plus;
    if (!primitives?.length && (primitivesLoading || definitionsLoading)) return <p role="status" className="py-12 text-center text-sm text-gray-500">Looking in your project…</p>;
    if (!primitives || primitives.length === 0) {
      return (
        <div className="flex items-center justify-center h-64 text-gray-500">
          <div className="text-center">
            <p className="text-sm font-medium mb-2">No {newWord}s yet</p>
            {isCloud ? (
              <p className="text-xs text-gray-600">
                These are set up in each project's code. This deployment has none.
              </p>
            ) : (
              <>
                <p className="text-xs text-gray-600 mb-4">Press the button to make one.</p>
                <button
                  onClick={() => onNewPrimitive?.(category)}
                  className="inline-flex items-center px-3 py-2 text-sm font-medium text-white bg-primary rounded-md hover:bg-accent"
                >
                  New {newWord}
                </button>
              </>
            )}
          </div>
        </div>
      );
    }

    // An older project can have hundreds of jobs, and drawing each of them takes long.
    const found = matching(primitives, asked);
    const shown = found.slice(0, most);
    const names = category === 'job' ? getRawMergedPrimitives('job').map((p) => p.name) : [];
    const twice = new Set(names.filter((n, i) => names.indexOf(n) !== i));

    const renderRow = (primitive: PrimitiveItem & { isManaged: boolean }) => {
      const automation = automations?.find((a) => a.kind === category && a.name === primitive.name && (!isCloud || a.code_location === primitiveCodeLocation(primitive)));
      const does = whatItDoes(currentProject!, category, primitive, known(primitive));
      const said = category === 'sensor' && automation && !pieceOf(currentProject!, category, primitive.name) ? sayAutomation(automation) : null;
      const rowKey = `${category}::${primitiveCodeLocation(primitive) ?? ''}::${primitive.name}`;
      const starters = category === 'job' ? startsOf(currentProject!, primitive.name, known(primitive)) : [];
      const starts = oneList ? starters : [];
      const inDagster = (all: typeof starters) => all.flatMap((s) => automations?.find((a) => a.kind === s.kind && a.name === s.name && (!isCloud || a.code_location === primitiveCodeLocation(primitive))) ?? []);
      const ran = automation ? [automation] : inDagster(starts);
      // A time that is switched off must not read as if it will run then. The short list has its switch for that.
      const found = inDagster(starters), isOff = !oneList && found.length > 0 && found.length === starters.length && found.every((a) => !a.on);
      // A job that saves no data has tasks to show, not steps of the project.
      const tasksPiece = isCloud || category !== 'job' ? undefined : taskJob(currentProject!, primitive.name);
      const hasTasks = category === 'job' && !does && (!!tasksPiece || (jobAssetKeys(primitive).length === 0 && !approvalPart(primitive.name)));
      const cron = automation?.cron ?? primitive.cron_schedule ?? primitive.cron;
      const piece = isCloud ? undefined : pieceOf(currentProject!, category, primitive.name);
      const written = piece ? startOf(piece) : null;
      const zone = automation?.timezone ?? (written?.kind === 'time' ? written.timezone : primitive.timezone);
      // The job a schedule makes for its own steps is that schedule, to the person who made it.
      const itsSchedule = category === 'job' && !primitive.component_type && piece?.attributes?.schedule_name
        ? getRawMergedPrimitives('schedule').find((s) => s.name === piece.attributes!.schedule_name && s.component_type) : undefined;
      const removing = !isCloud && deleteMutation.isPending && deleteMutation.variables?.name === primitive.name && deleteMutation.variables.category === category;
      return (
          <div
            key={`${primitiveCodeLocation(primitive) ?? ''}::${(primitive as any).asset ?? primitive.asset_key ?? ''}::${primitive.name}`}
            className={`px-8 py-4 hover:bg-gray-50 transition-colors ${removing ? 'pointer-events-none opacity-60' : ''}`}
          >
            <div className="flex items-start justify-between">
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-gray-900" title={primitive.name}>{simple ? nameOf(category, primitive.name) : primitive.name}</h3>
                  {removing && <span role="status" className="inline-flex items-center gap-1 text-xs text-gray-600"><Loader2 className="h-3 w-3 animate-spin" aria-hidden />Removing…</span>}
                  {!primitive.isManaged && !itsSchedule && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-600">
                      Discovered
                    </span>
                  )}
                  {isCloud && primitiveCodeLocation(primitive) && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-50 text-blue-700 border border-blue-200">
                      {primitiveCodeLocation(primitive)}
                    </span>
                  )}
                </div>
                {primitive.description && (
                  <p className="text-xs text-gray-600 mt-1">{primitive.description}</p>
                )}
                <div className="flex items-center space-x-4 mt-2">
                  {!simple && primitive.file && primitive.file !== 'N/A' && (
                    <span className="text-xs text-gray-500">
                      File: {primitive.file.split('/').pop()}
                    </span>
                  )}
                  {category === 'schedule' && cron && (
                    <span className="text-xs text-gray-500" title={cron}>
                      {describeWhen(whenOf(cron))}{zone && `, ${zone}`}
                    </span>
                  )}
                  {said && <span className="text-xs text-gray-500">{[said.title, said.detail].filter(Boolean).join(', ')}</span>}
                  {category !== 'schedule' && !said && !starts.length && does && does.starts.length > 0 && <span className="text-xs text-gray-500">{does.starts.map((s) => (s.title === 'When a file arrives' ? `${s.title} ${s.detail}` : s.title)).join(', ')}{isOff && <span className="ml-1.5 rounded bg-gray-100 px-1.5 py-0.5 font-medium text-gray-700">Off</span>}</span>}
                  {nextOf(automation) && <span className="text-xs text-gray-500">Next: {nextOf(automation)}</span>}
                  {category === 'schedule' && primitive.job_name && (
                    <span className="text-xs text-gray-500">
                      Job: {primitive.job_name}
                    </span>
                  )}
                  {category === 'job' && jobAssetKeys(primitive).length > 0 && (
                    <span className="text-xs text-gray-500">
                      {jobAssetKeys(primitive).length} {jobAssetKeys(primitive).length === 1 ? 'step' : 'steps'}
                    </span>
                  )}
                  {/* Runs only know the pipeline's name, and two code locations can have one called the same. */}
                  {category === 'job' && !twice.has(primitive.name) && (
                    <LastRun run={lastRuns.last.get(primitive.name)} starting={lastRuns.isStarting(primitive.name)} />
                  )}
                  {tasksPiece && (
                    <span className="text-xs text-gray-500">
                      {stepsIn(tasksPiece.attributes?.steps).length} {stepsIn(tasksPiece.attributes?.steps).length === 1 ? 'task' : 'tasks'}
                    </span>
                  )}
                  {category === 'sensor' && primitive.job_name && (
                    <span className="text-xs text-gray-500">
                      Starts {simple ? pipelineName(primitive.job_name) : primitive.job_name}
                    </span>
                  )}
                  {category === 'sensor' && !primitive.job_name && automation && ((automation.jobs?.length ?? 0) > 0 || (automation.steps?.length ?? 0) > 0) && (
                    <span className="text-xs text-gray-500">
                      Starts {automation.jobs?.length ? automation.jobs.slice(0, 2).map((j) => (simple ? pipelineName(j) : j)).join(' and ') + (automation.jobs.length > 2 ? ` and ${automation.jobs.length - 2} more` : '') : `${automation.steps!.length} ${automation.steps!.length === 1 ? 'step' : 'steps'}`}
                    </span>
                  )}
                  {category === 'asset_check' && primitive.asset && (
                    <span className="text-xs text-gray-500">
                      Asset: {primitive.asset}
                    </span>
                  )}
                  {category === 'freshness_policy' && primitive.asset_key && (
                    <span className="text-xs text-gray-500">
                      Asset: {primitive.asset_key}
                    </span>
                  )}
                  {category === 'freshness_policy' && primitive.status && (
                    <span className={`text-xs font-medium ${
                      primitive.status === 'HEALTHY' ? 'text-emerald-600'
                        : primitive.status === 'DEGRADED' ? 'text-red-600'
                        : primitive.status === 'WARNING' ? 'text-amber-600'
                        : 'text-gray-500'
                    }`}>
                      {freshnessWord(primitive.status)}
                    </span>
                  )}
                </div>
                {starts.length > 0 && (
                  <ul className="mt-2 space-y-1.5">
                    {starts.map((s) => {
                      const a = ran.find((x) => x.kind === s.kind && x.name === s.name);
                      return (
                        <li key={s.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
                          {a && <AutomationSwitch projectId={currentProject!.id} automation={a} live={isCloud ? (currentProject as any).dagster_plus_deployment || 'Dagster+' : undefined} />}
                          <span><span className="text-gray-800">{s.title}</span> {s.detail}</span>
                          {nextOf(a) && <span>Next: {nextOf(a)}</span>}
                          {isCloud && a?.kind === 'schedule' && (
                            <button type="button" onClick={() => setChanging(a)} className="rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900" title="Change when it runs">
                              <CalendarClock className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
              <div className="flex items-center space-x-2 ml-4">
                {(does || hasTasks) && (
                  <button type="button" aria-expanded={looking === rowKey} onClick={() => setLooking(looking === rowKey ? null : rowKey)}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${looking === rowKey ? 'border-primary bg-primary/10 text-primary' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
                    <Workflow className="h-3.5 w-3.5" aria-hidden /> What it runs
                  </button>
                )}
                {ran.length > 0 && (
                  <button type="button" aria-expanded={past === rowKey} onClick={() => setPast(past === rowKey ? null : rowKey)}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${past === rowKey ? 'border-primary bg-primary/10 text-primary' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
                    <History className="h-3.5 w-3.5" aria-hidden /> History
                  </button>
                )}
                {automation && <AutomationSwitch projectId={currentProject!.id} automation={automation} live={isCloud ? (currentProject as any).dagster_plus_deployment || 'Dagster+' : undefined} />}
                {isCloud && automation?.kind === 'schedule' && (
                  <button type="button" onClick={() => setChanging(automation)} className="p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 rounded" title="Change when it runs">
                    <CalendarClock className="w-4 h-4" />
                  </button>
                )}
                {isCloud && (category === 'schedule' || category === 'sensor' || category === 'job' || category === 'asset_check') && (
                  <LiveChange projectId={currentProject!.id} deployment={(currentProject as any).dagster_plus_deployment} location={primitiveCodeLocation(primitive)} name={primitive.name} kind={category === 'asset_check' ? 'check' : category} asset={primitive.asset_key} icons />
                )}
                {isCloud && (
                  <button
                    onClick={() => handleViewDetails(primitive)}
                    className="p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 rounded"
                    title="View details"
                  >
                    <Eye className="w-4 h-4" />
                  </button>
                )}
                {!isCloud && !automations && automationsLoading && (category === 'schedule' || category === 'sensor') && <span role="status" className="text-xs text-gray-500">Checking if it’s on…</span>}
                {!isCloud && (primitive.component_type || itsSchedule) && onEditComponent && (
                  <button
                    onClick={() => { const job = onChangePipeline ? pipelineOf(currentProject!, category, primitive.name) : null; if (job) onChangePipeline!(job); else if (itsSchedule) handleEditPrimitiveComponent(itsSchedule, 'schedule'); else handleEditPrimitiveComponent(primitive, category); }}
                    className="p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 rounded"
                    title="Edit"
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                )}
                {!isCloud && !primitive.component_type && !itsSchedule && (
                  <button
                    onClick={() =>
                      primitive.file && primitive.file !== 'N/A'
                        ? onOpenFile?.(primitive.file)
                        : handleSearchAndOpen(
                            category === 'schedule' ? 'schedule' : category === 'job' ? 'job' : category === 'sensor' ? 'sensor' : 'asset_check',
                            primitive.name,
                            undefined
                          )
                    }
                    className="p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 rounded"
                    title={primitive.file && primitive.file !== 'N/A' ? 'Open code' : 'Find and open source code'}
                  >
                    <FileCode className="w-4 h-4" />
                  </button>
                )}
                {category === 'job' && (
                  <button
                    onClick={() => void handleLaunchJob(primitive)}
                    className="p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 rounded"
                    title="Run it now"
                  >
                    <Play className="w-4 h-4" />
                  </button>
                )}
                {category === 'job' && advanced && (
                  <button onClick={() => void handleLaunchJob(primitive, true)} className="p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 rounded" title="Run it with other settings or tags">
                    <SlidersHorizontal className="w-4 h-4" />
                  </button>
                )}
                {!isCloud && (primitive.isManaged || itsSchedule) && (
                  <button
                    onClick={() => handleDelete(category, primitive.name)}
                    className="p-1.5 text-gray-500 hover:bg-red-50 hover:text-red-600 rounded"
                    title="Delete"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
            {past === rowKey && <AutomationHistory projectId={currentProject!.id} automations={ran} />}
            {hasTasks && looking === rowKey && (
              <div className="mt-3">
                {tasksPiece
                  ? <JobTasks steps={tasksPiece.attributes?.steps} starts={starts} onChange={(steps) => { void changeStep(currentProject!.id, tasksPiece.id, { steps }); }} />
                  : <TasksFromDagster projectId={currentProject!.id} job={primitive.name} codeLocation={isCloud ? primitiveCodeLocation(primitive) ?? undefined : undefined} starts={starts.length ? starts : []} />}
              </div>
            )}
            {does && looking === rowKey && (
              <div className="mt-3 space-y-1.5">
                <PipelinePicture project={currentProject!} shown={does} tallest={320} />
                {does.checksOnly && <p className="text-xs text-gray-500">It only checks these. Nothing makes them again.</p>}
              </div>
            )}
          </div>
      );
    };

    const more = found.length > shown.length && <p className="px-8 py-3 text-xs text-gray-600">Showing {shown.length} of {found.length}. <button type="button" onClick={() => setMost(most + 200)} className="text-primary hover:underline">Show more</button></p>;

    // No location filter applied and the project actually has more than
    // one code location -- break the flat list into one section (table)
    // per code location instead, so users don't have to filter one at a
    // time just to see what's where. Filtering still collapses back to a
    // single flat list since there's nothing left to group by then.
    if (isCloud && groupByLocationPref && !codeLocationFilter && codeLocationOptions.length > 1) {
      const groups = new Map<string, Array<PrimitiveItem & { isManaged: boolean }>>();
      for (const p of shown) {
        const loc = primitiveCodeLocation(p) || 'Unknown location';
        if (!groups.has(loc)) groups.set(loc, []);
        groups.get(loc)!.push(p);
      }
      const sortedLocs = Array.from(groups.keys()).sort();
      return (
        <div className="divide-y-8 divide-gray-100">
          {more}
          {sortedLocs.map((loc) => (
            <div key={loc}>
              <div className="px-4 py-2 bg-gray-50 border-b border-gray-200 flex items-center gap-2">
                <h4 className="text-xs font-semibold text-gray-700">{loc}</h4>
                <span className="text-[10px] text-gray-400">{groups.get(loc)!.length}</span>
              </div>
              <div className="divide-y divide-gray-200">
                {groups.get(loc)!.map(renderRow)}
              </div>
            </div>
          ))}
        </div>
      );
    }

    return (
      <div className="divide-y divide-gray-200">
        {shown.map(renderRow)}
        {!found.length && <p className="px-8 py-6 text-sm text-gray-500">Nothing here with "{asked}" in its name.</p>}
        {more}
      </div>
    );
  };

  if (!currentProject) {
    return (
      <div className="flex items-center justify-center h-full text-gray-500">
        <div className="text-center">
          <Clock className="w-12 h-12 mx-auto mb-2 text-gray-400" />
          <p className="text-sm">Select a project to manage automation</p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-white">
      <Tabs.Root
        value={shownTab}
        onValueChange={(value) => setActiveTab(value as PrimitiveCategory)}
        className="flex-1 flex flex-col overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 border-y border-gray-200 bg-white px-4">
          <Tabs.List className="flex flex-wrap">
          {([
            { value: 'job', label: simple ? 'Pipelines' : 'Jobs', Icon: Play },
            { value: 'schedule', label: 'Schedules', Icon: Clock },
            { value: 'sensor', label: simple ? 'Triggers' : 'Sensors', Icon: Radar },
            { value: 'asset_check', label: simple ? 'Checks' : 'Asset Checks', Icon: CheckCircle },
            { value: 'freshness_policy', label: simple ? 'Late-data rules' : 'Freshness Policies', Icon: Timer },
          ] as const).filter(({ value }) => !oneList || value === 'job' || value === 'freshness_policy').map(({ value, label, Icon }) => {
            // Which schedules belong to a pipeline isn't known on Dagster+ until they are loaded, and they would count twice.
            const count = oneList && value === 'job' && isCloudProject && !automations ? 0 : getMergedPrimitives(value as PrimitiveCategory).length + (oneList && value === 'job' ? onTheirOwn('schedule').length + onTheirOwn('sensor').length : 0);
            return (
              <Tabs.Trigger
                key={value}
                value={value}
                className="flex items-center gap-2 whitespace-nowrap px-4 py-3 text-sm text-gray-600 hover:text-gray-900 border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:text-primary"
              >
                <Icon className="w-4 h-4" />
                <span>{label}</span>
                {count > 0 && (
                  <span className="text-xs text-gray-400 data-[state=active]:text-primary">{count}</span>
                )}
              </Tabs.Trigger>
            );
          })}
        </Tabs.List>
          <div className="flex flex-wrap items-center gap-2 py-1.5 pr-3">
            {!timelineShown && getMergedPrimitives(shownTab).length > 12 && shownTab !== 'freshness_policy' && (
              <input type="search" aria-label={`Find a ${newWord}`} placeholder={`Find a ${newWord}`} value={asked} onChange={(e) => setAsked(e.target.value)} className="w-48 rounded-md border border-gray-300 px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary" />
            )}
            {['job', 'schedule', 'sensor'].includes(shownTab) && (
              <div className="inline-flex rounded-md bg-gray-100 p-0.5" role="group" aria-label="How to show them">
                {([[false, 'List'], [true, 'Timeline']] as const).map(([on, label]) => (
                  <button key={label} type="button" aria-pressed={asTimeline === on} onClick={() => showTimeline(on)} className={`rounded px-2.5 py-1 text-xs ${asTimeline === on ? 'bg-white font-medium text-gray-900 shadow-sm' : 'text-gray-600'}`}>{label}</button>
                ))}
              </div>
            )}
            {assetFilter && activeTab === 'asset_check' && (
              <span className="inline-flex items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs text-indigo-800">
                Checks on <code className="font-mono">{assetFilter}</code>
                <button
                  type="button"
                  onClick={() => setAssetFilter('')}
                  aria-label="Show checks on every asset"
                  title="Show checks on every asset"
                  className="ml-0.5 rounded-full px-1 text-indigo-500 hover:bg-indigo-100 hover:text-indigo-800"
                >
                  ×
                </button>
              </span>
            )}
            {isCloudProject && codeLocationOptions.length > 1 && (
              <select
                value={codeLocationFilter}
                onChange={(e) => setCodeLocationFilter(e.target.value)}
                className="pl-2 pr-6 py-1.5 text-xs border border-gray-300 rounded bg-white text-gray-700"
                title="Filter by code location"
              >
                <option value="">All code locations</option>
                {codeLocationOptions.map((loc) => (
                  <option key={loc} value={loc}>{loc}</option>
                ))}
              </select>
            )}
            {isCloudProject && codeLocationOptions.length > 1 && shownTab !== 'freshness_policy' && !timelineShown && (
              <GroupByLocationToggle value={groupByLocationPref} onChange={setGroupByLocationPref} />
            )}
            {(!isCloudProject || ['job', 'schedule', 'sensor'].includes(shownTab)) && (
              <button
                onClick={() => onNewPrimitive?.(shownTab)}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-primary-foreground bg-primary rounded-md hover:bg-accent transition-colors"
                title={`Create a new ${newWord}`}
              >
                <span className="text-base leading-none">+</span>
                <span>New {newWord}</span>
              </button>
            )}
            <RefreshButton onClick={() => refetch()} />
          </div>
      </div>

        {timelineShown && (
          <div className="flex-1 overflow-y-auto">
            {automations ? <AutomationTimeline projectId={currentProject.id} automations={automations.filter((a) => (shownTab === 'job' || a.kind === shownTab) && (!codeLocationFilter || a.code_location === codeLocationFilter))} />
              : <p role="status" className="px-8 py-5 text-sm text-gray-500">{automationsLoading ? 'Loading the schedules and triggers…' : "The schedules and triggers couldn't be loaded. Press Refresh to try again."}</p>}
          </div>
        )}
        <Tabs.Content value="schedule" className={timelineShown ? 'hidden' : 'flex-1 overflow-y-auto'}>
          {renderPrimitivesList(getMergedPrimitives('schedule'), 'schedule')}
        </Tabs.Content>

        <Tabs.Content value="job" className={timelineShown ? 'hidden' : 'flex-1 overflow-y-auto'}>
          {(!oneList || getMergedPrimitives('job').length > 0 || !(onTheirOwn('schedule').length + onTheirOwn('sensor').length)) && renderPrimitivesList(getMergedPrimitives('job'), 'job')}
          {oneList && isCloudProject && !automations && (
            <p className="border-t border-gray-200 px-8 py-4 text-sm text-gray-500">{automationsLoading ? 'Loading what starts them…' : automationsError ? "The schedules and triggers couldn't be loaded. Press Refresh to try again." : null}</p>
          )}
          {oneList && (!isCloudProject || automations) && (['schedule', 'sensor'] as const).map((kind) => onTheirOwn(kind).length > 0 && (
            <section key={kind} aria-label={kind === 'schedule' ? 'Other schedules' : 'Other triggers'} className="border-t border-gray-200">
              <h3 className="bg-gray-50 px-8 py-2 text-xs font-medium text-gray-600">{kind === 'schedule' ? 'Other schedules' : 'Other triggers'}</h3>
              {renderPrimitivesList(onTheirOwn(kind), kind)}
            </section>
          ))}
        </Tabs.Content>

        <Tabs.Content value="sensor" className={timelineShown ? 'hidden' : 'flex-1 overflow-y-auto'}>
          {renderPrimitivesList(getMergedPrimitives('sensor'), 'sensor')}
        </Tabs.Content>

        <Tabs.Content value="asset_check" className="flex-1 overflow-y-auto">
          {renderPrimitivesList(getMergedPrimitives('asset_check'), 'asset_check')}
        </Tabs.Content>

        <Tabs.Content value="freshness_policy" className="flex-1 overflow-y-auto">
          {lateRules.length > 0
            ? <LateData rules={lateRules} onChange={onChangeRule} onRemove={(r) => void removeRule(r)} onOpen={(key, location) => {
                const node = currentProject.graph.nodes.find((n) => n.data?.asset_key === key && (!location || (n.data as any)?.code_location === location));
                if (node) onOpenAsset?.(node.id, 'freshness_policy');
              }} />
            : (
              <p className="mx-auto max-w-lg px-8 py-12 text-center text-sm text-gray-600">No late-data rules yet. A rule says how up to date a table or file should be. Designer then shows which ones are late, and which soon will be.</p>
            )}
        </Tabs.Content>
      </Tabs.Root>

      {changing && currentProject && <ChangeWhenDialog projectId={currentProject.id} automation={changing} onClose={() => setChanging(null)} />}

      {/* Details Dialog */}
      <Dialog.Root open={detailsOpen} onOpenChange={setDetailsOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 bg-black/50" />
          <Dialog.Content className="fixed top-1/2 left-1/2 transform -translate-x-1/2 -translate-y-1/2 bg-white rounded-lg shadow-xl w-[90vw] h-[80vh] flex flex-col">
            <div className="p-4 border-b border-gray-200 flex items-center justify-between">
              <Dialog.Title className="text-lg font-semibold text-gray-900">
                {selectedPrimitive?.name}
              </Dialog.Title>
              <Dialog.Close className="p-1 hover:bg-gray-100 rounded">
                <X className="w-5 h-5 text-gray-500" />
              </Dialog.Close>
            </div>

            <div className="flex-1 overflow-hidden">
              {primitiveDetailsError ? (
                <div className="flex items-center justify-center h-full p-6 text-center">
                  <div>
                    <p className="text-sm text-rose-600 font-medium">Failed to load details.</p>
                    <p className="text-xs text-gray-500 mt-1">
                      {(primitiveDetailsError as any)?.response?.data?.detail || (primitiveDetailsError as any)?.message || String(primitiveDetailsError)}
                    </p>
                  </div>
                </div>
              ) : primitiveDetailsLoading || !primitiveDetails ? (
                <div className="flex items-center justify-center h-full">
                  <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
                </div>
              ) : (currentProject as any)?.is_dagster_plus ? (
                <div className="h-full overflow-y-auto">
                  <CloudPrimitiveDetail
                    category={activeTab}
                    primitive={primitiveDetails.primitive}
                    projectId={currentProject!.id}
                    onOpenAsset={onOpenAsset ? (assetKey: string) => {
                      const node = currentProject?.graph.nodes.find((n) => (n.data as any)?.asset_key === assetKey);
                      if (node) onOpenAsset(node.id);
                    } : undefined}
                  />
                </div>
              ) : (
                <Editor
                  height="100%"
                  language="python"
                  value={primitiveDetails.primitive.code}
                  theme={isDark ? 'vs-dark' : 'vs-light'}
                  options={{
                    readOnly: true,
                    minimap: { enabled: true },
                    fontSize: 13,
                    lineNumbers: 'on',
                    scrollBeyondLastLine: false,
                    automaticLayout: true,
                  }}
                />
              )}
            </div>

            <div className="p-4 border-t border-gray-200 flex justify-between items-center">
              <div className="text-sm text-gray-600">
                {(currentProject as any)?.is_dagster_plus
                  ? 'Live on Dagster+. Changes to it go through a pull request.'
                  : `File: ${selectedPrimitive?.file}`}
              </div>
              <div className="flex items-center space-x-2">
                <Dialog.Close className="px-4 py-2 text-sm border border-gray-300 rounded-md hover:bg-gray-50">
                  Close
                </Dialog.Close>
                {!(currentProject as any)?.is_dagster_plus &&
                  onOpenFile &&
                  selectedPrimitive?.file &&
                  selectedPrimitive.file !== 'N/A' && (
                    <button
                      onClick={() => {
                        onOpenFile(selectedPrimitive.file);
                        setDetailsOpen(false);
                      }}
                      className="px-4 py-2 text-sm border border-blue-300 text-blue-700 rounded-md hover:bg-blue-50 flex items-center gap-1.5"
                    >
                      <FileCode className="w-4 h-4" />
                      {/* dg's own `source` location always points at the
                          defs.yaml INSTANCE for a component-defined
                          primitive (there's no per-attribute form here, same
                          as PropertyPanel's own fallback for a component
                          without a specialized sidebar -- "edit" means "open
                          the YAML"), or the real .py file + line for a plain
                          Python @schedule/@sensor/@job. */}
                      {isComponentDefsFile(selectedPrimitive.file) ? 'Edit Component' : 'Open Code'}
                    </button>
                  )}
                {!(currentProject as any)?.is_dagster_plus && (
                  <button
                    onClick={() =>
                      selectedPrimitive && handleDelete(activeTab, selectedPrimitive.name)
                    }
                    className="px-4 py-2 text-sm bg-red-600 text-white rounded-md hover:bg-red-700"
                  >
                    Delete
                  </button>
                )}
              </div>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* RunDialog for job execution */}
      {currentProject && selectedJob && (
        <RunDialog
          open={showRunDialog}
          onOpenChange={setShowRunDialog}
          projectId={currentProject.id}
          jobName={selectedJob.name}
          withOptions={!selectedJob.plain}
          assetKeys={selectedJobAssetKeys}
          onLaunch={handleRunDialogSubmit}
        />
      )}
    </div>
  );
}

// ---------- Cloud primitive detail (no local file/code -- structured
// summary of whatever the Dagster+ hydration captured instead) ----------

function AssetKeyChip({ assetKey, onOpenAsset }: { assetKey: string; onOpenAsset?: (assetKey: string) => void }) {
  const clickable = !!onOpenAsset;
  return (
    <span
      onClick={clickable ? () => onOpenAsset!(assetKey) : undefined}
      className={`px-1.5 py-0.5 text-[11px] font-mono rounded bg-gray-100 text-gray-700 ${
        clickable ? 'cursor-pointer hover:bg-blue-50 hover:text-blue-700' : ''
      }`}
      title={clickable ? `Open ${assetKey}` : undefined}
    >
      {assetKey}
    </span>
  );
}

function CloudPrimitiveDetail({
  category, primitive, projectId, onOpenAsset,
}: {
  category: PrimitiveCategory;
  primitive: any;
  projectId: string;
  onOpenAsset?: (assetKey: string) => void;
}) {
  const rows: Array<{ label: string; value: any }> = [];
  if (primitive.description) rows.push({ label: 'Description', value: primitive.description });

  // Jobs had nothing beyond "targets N assets" -- the eyeball icon in
  // Automation was basically a no-op. Real Insights metrics (credits,
  // run health, duration) give this an actual reason to click through.
  const { data: jobInsights, isLoading: jobInsightsLoading } = useQuery({
    queryKey: ['job-insights-metrics', projectId, primitive.name],
    queryFn: () => assetsApi.getJobInsightsMetrics(projectId, primitive.name, 30),
    enabled: category === 'job' && !!primitive.name,
    staleTime: 60_000,
    retry: false,
  });

  if (category === 'schedule') {
    if (primitive.cron) rows.push({ label: 'Cron schedule', value: <span className="font-mono">{primitive.cron}</span> });
    if (primitive.pipeline_name) rows.push({ label: 'Job', value: primitive.pipeline_name });
    if (primitive.status) rows.push({ label: 'Status', value: primitive.status });
    if (primitive.repository) rows.push({ label: 'Code location', value: primitive.repository });
  } else if (category === 'sensor') {
    if (primitive.sensor_type) rows.push({ label: 'Sensor type', value: primitive.sensor_type });
    if (primitive.status) rows.push({ label: 'Status', value: primitive.status });
    if (primitive.repository) rows.push({ label: 'Code location', value: primitive.repository });
    if (Array.isArray(primitive.linked_asset_keys) && primitive.linked_asset_keys.length > 0) {
      rows.push({
        label: `Targets ${primitive.linked_asset_keys.length} asset${primitive.linked_asset_keys.length === 1 ? '' : 's'}`,
        value: (
          <div className="flex flex-wrap gap-1 mt-1">
            {primitive.linked_asset_keys.map((k: string) => (
              <AssetKeyChip key={k} assetKey={k} onOpenAsset={onOpenAsset} />
            ))}
          </div>
        ),
      });
    }
  } else if (category === 'job') {
    if (Array.isArray(primitive.asset_keys) && primitive.asset_keys.length > 0) {
      rows.push({
        label: `Targets ${primitive.asset_keys.length} asset${primitive.asset_keys.length === 1 ? '' : 's'}`,
        value: (
          <div className="flex flex-wrap gap-1 mt-1">
            {primitive.asset_keys.map((k: string) => (
              <AssetKeyChip key={k} assetKey={k} onOpenAsset={onOpenAsset} />
            ))}
          </div>
        ),
      });
    }
  } else if (category === 'asset_check') {
    if (primitive.asset_key) rows.push({ label: 'Asset', value: <AssetKeyChip assetKey={primitive.asset_key} onOpenAsset={onOpenAsset} /> });
    if (primitive.key) rows.push({ label: 'Check key', value: <span className="font-mono text-xs">{primitive.key}</span> });
  } else if (category === 'freshness_policy') {
    if (primitive.asset_key) rows.push({ label: 'Asset', value: <AssetKeyChip assetKey={primitive.asset_key} onOpenAsset={onOpenAsset} /> });
    if (primitive.status) rows.push({ label: 'Status', value: primitive.status });
    const p = primitive.policy;
    if (p) {
      rows.push({ label: 'Policy type', value: p.type === 'time_window' ? 'Time window' : 'Cron deadline' });
      if (p.fail_window_seconds) rows.push({ label: 'Fails after', value: _formatDurationSeconds(p.fail_window_seconds) + ' stale' });
      if (p.warn_window_seconds) rows.push({ label: 'Warns after', value: _formatDurationSeconds(p.warn_window_seconds) + ' stale' });
      if (p.deadline_cron) rows.push({ label: 'Deadline cron', value: <span className="font-mono">{p.deadline_cron}</span> });
      if (p.timezone) rows.push({ label: 'Timezone', value: p.timezone });
    }
  }

  return (
    <div className="p-6 max-w-2xl">
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500 italic">No additional details available for this {category.replace('_', ' ')}.</p>
      ) : (
        <dl className="space-y-3">
          {rows.map((r, i) => (
            <div key={i}>
              <dt className="text-[10px] uppercase tracking-wider text-gray-500 font-medium mb-0.5">{r.label}</dt>
              <dd className="text-sm text-gray-800">{r.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {category === 'job' && (
        <div className="mt-6">
          <h4 className="text-[10px] uppercase tracking-wider text-gray-500 font-medium mb-2">
            Insights — last 30 days
          </h4>
          {jobInsightsLoading ? (
            <div className="p-6 text-center text-gray-400"><Loader2 className="w-4 h-4 mx-auto animate-spin" /></div>
          ) : !jobInsights || jobInsights.metrics.length === 0 ? (
            <p className="text-xs text-gray-400 italic">No Insights data for this job in the last 30 days.</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {jobInsights.metrics.map((m) => <InsightMetricCard key={m.metric_name} metric={m} />)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function _formatDurationSeconds(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes && !days) parts.push(`${minutes}m`);
  return parts.join(' ') || '0m';
}
