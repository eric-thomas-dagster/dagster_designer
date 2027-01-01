import { ago } from '@/lib/catalog';
import { useState, useEffect, useRef } from 'react';
import { requestTemplate } from '@/lib/templates';
import { useEscape } from '@/hooks/useEscape';
import { requestAddData, requestGenieAsk, projectNameFromAsk, unusedName, type WelcomeAction } from './WelcomeScreen';
import { OfflineCatalogNotice } from './OfflineCatalogNotice';
import { readSteps, sayAbout, useProjectStore } from '@/hooks/useProject';
import { openRecipeEditor } from '@/lib/recipeEditor';
import { useQuery } from '@tanstack/react-query';
import { brandingApi, codegenApi, projectsApi, filesApi, pipelinesApi, partitionsApi, type BackfillRequest, type PartitionInfoResponse } from '@/services/api';
import { PartitionBackfill } from './PartitionBackfill';
import { DbtCloudImportModal } from './DbtCloudImportModal';
import { MigrationImportModal } from './MigrationImportModal';
import { ConnectDagsterPlusDialog } from './ConnectDagsterPlusDialog';
import { GitCommitDialog } from './GitCommitDialog';
import { PublishMonitorSiteDialog } from './PublishMonitorSiteDialog';
import { Launchpad } from './Launchpad';
import { RecentProjectsMenuSection } from './RecentProjectsMenuSection';
import { notify, confirmDialog } from './Notifications';
import { seeResultAction, producedAssetKeys } from '@/lib/runResult';
import { materializeFailure } from '@/lib/materializeError';
import { trackRun } from '@/lib/runningAssets';
import { onMenuAction, onBackendReady, isTauri, pickDirectory, getPlatform, revealInFileManager, openInEditor, type EditorId } from '@/services/tauri';
import { fileManagerName } from '@/lib/fileManager';
import { openSettings } from './SettingsDialog';
import {
  FolderOpen,
  Code2,
  Plus,
  Save,
  Download,
  FileCode,
  X,
  Play,
  ChevronDown,
  MoreVertical,
  RefreshCw,
  Trash2,
  CheckCircle,
  FileText,
  GitBranch,
  Cloud,
  HardDrive,
  Workflow,
  ArrowRightLeft,
  Globe, Loader2 } from 'lucide-react';
import { dbg } from '@/lib/debug';
import { watchLaunch } from '@/lib/launchWatch';

export function ProjectManager() {
  const {
    currentProject,
    projects,
    loadProjects,
    loadProject,
    createProject,
    createSampleProject,
    importProject,
    saveProject,
    isLoading: projectsLoading,
    error: projectsError,
  } = useProjectStore();

  const [showNewDialog, setShowNewDialog] = useState(false);
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [showDbtCloudImportDialog, setShowDbtCloudImportDialog] = useState(false);
  const [showMigrationImportDialog, setShowMigrationImportDialog] = useState(false);
  const [showDagsterPlusDialog, setShowDagsterPlusDialog] = useState(false);
  const [showProjectsDialog, setShowProjectsDialog] = useState(false);
  const [projectSearch, setProjectSearch] = useState('');
  const [projectsFilter, setProjectsFilter] = useState<'all' | 'cloud' | 'local'>('all');
  const [showCodePreview, setShowCodePreview] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectGitRepo, setNewProjectGitRepo] = useState('');
  const [newProjectGitBranch, setNewProjectGitBranch] = useState('main');
  const [newProjectBranding, setNewProjectBranding] = useState('');
  const { data: myBrandings } = useQuery({ queryKey: ['my-brandings'], queryFn: () => brandingApi.saved(), enabled: showNewDialog, staleTime: 0 });
  const [importPath, setImportPath] = useState('');
  const [selectedTemplate, setSelectedTemplate] = useState<string | null>(null);
  const [codePreview, setCodePreview] = useState<Record<string, string>>({});
  const [isCreating, setIsCreating] = useState(false);
  // Set by a welcome-screen card: open Add data with this search once the new project exists. Cleared by closeAllDialogs.
  const afterCreateAddDataRef = useRef<{ addData: string; pick?: string } | null>(null);
  // Same goal as state, so the dialog can show only what that goal needs: a name. A Git field and a list of example
  // projects read as odd right after picking "Load a spreadsheet". null = the full New Project dialog.
  const [newProjectGoal, setNewProjectGoal] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [isMaterializingAll, setIsMaterializingAll] = useState(false);
  // "Materialize All" where every partitioned asset shares one partition
  // definition: the picker is shown once, and a single launch covers every
  // asset (partitioned or not) with the chosen partition(s).
  const [materializeAllPicker, setMaterializeAllPicker] = useState<{ pickerAssetKey: string; allAssetKeys: string[] } | null>(null);
  const launchedRef = useRef(false);
  const [, setMaterializeAllResult] = useState<{ success: boolean; message: string } | null>(null);
  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showActionsMenu, setShowActionsMenu] = useState(false);
  useEffect(() => {
    if (!showProjectMenu && !showActionsMenu) return;
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') { setShowProjectMenu(false); setShowActionsMenu(false); } };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [showProjectMenu, showActionsMenu]);
  const [showGitCommitDialog, setShowGitCommitDialog] = useState(false);
  const [showPublishSite, setShowPublishSite] = useState(false);
  const [isRegeneratingLineage, setIsRegeneratingLineage] = useState(false);
  const [isValidating, setIsValidating] = useState(false);
  const [isDiscoveringComponents, setIsDiscoveringComponents] = useState(false);
  const [showValidationDialog, setShowValidationDialog] = useState(false);
  const [validationResult, setValidationResult] = useState<any>(null);
  const [showLaunchpad, setShowLaunchpad] = useState(false);
  const [launchpadMode, setLaunchpadMode] = useState<'materialize' | 'job'>('materialize');
  const [selectedJobName, setSelectedJobName] = useState<string>('');
  const [availableJobs, setAvailableJobs] = useState<any[]>([]);
  const [showJobsMenu, setShowJobsMenu] = useState(false);

  // These full-screen dialogs are independent booleans with no shared
  // z-index coordination, so opening a second one while a first is still
  // open used to leave both mounted -- whichever rendered later in the DOM
  // painted on top regardless of which was opened more recently (e.g. Open
  // Launchpad then Preview Code left Launchpad stuck on top since it's
  // mounted lower in this file, with Preview Code invisibly rendering
  // behind it). Call this before opening any one of them so only ever one
  // is on screen at a time.
  const closeAllDialogs = () => {
    afterCreateAddDataRef.current = null;
    setNewProjectGoal(null);
    setShowNewDialog(false);
    setShowImportDialog(false);
    setShowDbtCloudImportDialog(false);
    setShowMigrationImportDialog(false);
    setShowDagsterPlusDialog(false);
    setShowProjectsDialog(false);
    setShowCodePreview(false);
    setShowValidationDialog(false);
    setShowLaunchpad(false);
  };

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

  // Refresh the list each time Open Project opens: the first load can happen before the backend is up (the desktop app
  // shows its window first), and that left the dialog saying "No projects yet" to someone with dozens of projects.
  useEffect(() => {
    if (showProjectsDialog) loadProjects();
  }, [showProjectsDialog, loadProjects]);

  // On the desktop app the backend starts asynchronously -- the window
  // appears before uv/Python is ready, so the initial loadProjects() above
  // often fails with ECONNREFUSED. Re-fetch as soon as Rust signals the
  // backend accepted its first connection.
  useEffect(() => {
    const unlistenPromise = onBackendReady(() => loadProjects());
    return () => { unlistenPromise.then((fn) => fn()); };
  }, [loadProjects]);

  // Everywhere else (the web app, a slow start the signal above missed): keep asking until the backend answers, so the
  // project list and "Continue with..." turn up by themselves.
  useEffect(() => {
    if (!projectsError || projects.length > 0) return;
    const again = setTimeout(() => loadProjects(), 2500);
    return () => clearTimeout(again);
  }, [projectsError, projects.length, loadProjects]);

  // The welcome screen's goal cards (WelcomeScreen.tsx). "Load a spreadsheet" and "Pull data from an app" open New Project
  // and remember to open Add data once the project exists.
  useEffect(() => {
    const onWelcome = (e: Event) => {
      const detail = (e as CustomEvent<WelcomeAction>).detail;
      if (!detail) return;
      closeAllDialogs();
      if (detail.action === 'new') {
        afterCreateAddDataRef.current = detail.then ?? null;
        setNewProjectGoal(detail.then ? detail.then.addData : null);
        // A name to go on with. It is selected, so typing replaces it.
        setNewProjectName(detail.then ? unusedName(detail.then.addData === 'csv' ? 'My spreadsheet' : 'My app data', useProjectStore.getState().projects.map((p) => p.name)) : '');
        setNewProjectGitRepo('');
        setSelectedTemplate(null);
        setShowNewDialog(true);
      } else if (detail.action === 'sample') {
        handleTrySample();
      } else if (detail.action === 'starter') {
        handleTrySample(detail.id);
      } else if (detail.action === 'template') {
        createProject(projectNameFromAsk(detail.name, useProjectStore.getState().projects.map((p) => p.name)))
          .then(() => requestTemplate(detail.id))
          .catch((err) => notify.problem(err, { title: 'Could not create the project' }));
      } else if (detail.action === 'open') {
        setShowProjectsDialog(true);
      } else if (detail.action === 'import') {
        setShowMigrationImportDialog(true);
      } else if (detail.action === 'ask') {
        // "Describe what you want" on the welcome page: no naming step, the project is named from the request.
        const name = projectNameFromAsk(detail.text, useProjectStore.getState().projects.map((p) => p.name));
        createProject(name)
          .then(() => requestGenieAsk(detail.text))
          .catch((err) => notify.problem(err, { title: 'Could not create the project' }));
      } else if (detail.action === 'continue') {
        void loadProject(detail.id, { open: true });
      }
    };
    window.addEventListener('designer:welcome', onWelcome);
    return () => window.removeEventListener('designer:welcome', onWelcome);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mirrors the in-page "Project" dropdown's actions in the native macOS
  // menu bar (see src-tauri/src/main.rs). No-op outside Tauri.
  useEffect(() => {
    const unlistenPromise = onMenuAction((id) => {
      switch (id) {
        case 'app:settings':
          openSettings();
          break;
        case 'project:new':
          closeAllDialogs();
          setShowNewDialog(true);
          break;
        case 'project:open':
          closeAllDialogs();
          setShowProjectsDialog(true);
          break;
        case 'project:import':
          closeAllDialogs();
          setShowImportDialog(true);
          break;
        case 'project:import-dbt-cloud':
          closeAllDialogs();
          setShowDbtCloudImportDialog(true);
          break;
        case 'project:import-from':
          closeAllDialogs();
          setShowMigrationImportDialog(true);
          break;
        case 'project:open-dagster-plus':
          closeAllDialogs();
          setShowDagsterPlusDialog(true);
          break;
        case 'project:save':
          if (currentProject) saveProject();
          break;
        case 'actions:materialize-all':
          if (currentProject) handleMaterializeAll();
          break;
        case 'actions:open-launchpad':
          closeAllDialogs();
          setLaunchpadMode('materialize');
          setShowLaunchpad(true);
          break;
        case 'actions:launch-job':
          closeAllDialogs();
          setLaunchpadMode('job');
          setShowLaunchpad(true);
          break;
        case 'actions:regenerate-lineage':
          if (currentProject) handleRegenerateLineage();
          break;
        case 'actions:discover-components':
          if (currentProject) handleDiscoverComponents();
          break;
        case 'actions:validate':
          if (currentProject) { closeAllDialogs(); handleValidateProject(); }
          break;
        case 'actions:dockerfile':
          if (currentProject) handleScaffoldBuildArtifacts();
          break;
        case 'actions:github-actions':
          if (currentProject) handleScaffoldGithubActions();
          break;
        case 'actions:preview-code':
          if (currentProject) { closeAllDialogs(); handlePreview(); }
          break;
        case 'actions:export':
          if (currentProject) handleExport();
          break;
      }
    });
    return () => {
      unlistenPromise.then((unlisten) => unlisten());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProject]);

  useEffect(() => {
    // Fetch available jobs when project changes
    if (currentProject) {
      pipelinesApi.list(currentProject.id).then((data) => {
        setAvailableJobs(data.pipelines || []);
      }).catch((error) => {
        console.error('Failed to fetch jobs:', error);
      });
    }
  }, [currentProject]);

  const handleTrySample = async (starterId?: string) => {
    try {
      setIsCreating(true);
      await createSampleProject(starterId);
      if (starterId === 'clean_spreadsheet') { openRecipeEditor('contacts_clean'); return; }
      notify.info(
        starterId
          ? 'Setting up your project… this can take a minute the first time. The map appears on its own.'
          : 'Setting up the sample project… this takes a minute the first time. The map appears on its own.'
      );
    } catch (e) {
      notify.problem(e, { title: starterId ? 'Could not create the project' : 'Could not create the sample project' });
    } finally {
      setIsCreating(false);
    }
  };

  const closeNewDialog = () => {
    setShowNewDialog(false);
    setSelectedTemplate(null);
    setNewProjectGoal(null);
  };
  useEscape(closeNewDialog, showNewDialog && !isCreating);

  const handleCreateProject = async () => {
    if (!newProjectName.trim()) return;

    try {
      setIsCreating(true);
      const made = await createProject(newProjectName, undefined, newProjectGitRepo || undefined, newProjectGitBranch);
      if (newProjectBranding) {
        // It waits for the project's own setup, so it goes on while the project is already open.
        void brandingApi.bringSaved(made.id, newProjectBranding).then(() => {
          if (useProjectStore.getState().currentProject?.id === made.id) return useProjectStore.getState().loadProject(made.id);
        }).catch(() => notify.error(`The branding ${newProjectBranding} couldn't be added. You can pick it on the Branding page.`));
        setNewProjectBranding('');
      }

      // No manual post-setup for the Jaffle Shop template: the store's
      // `createProject` -> `pollDependencyStatus` -> `checkAssets` chain
      // (in useProject.ts) already handles the full sequence: it polls
      // dependency-status until installation completes, then polls the
      // project for assets, then calls `loadProject` to refresh the
      // graph. Our earlier polling loop here duplicated that work and
      // raced it — both would call `loadProject` at overlapping times
      // and the final render wasn't guaranteed.
      //
      // If the user still sees an empty graph after ~60s, they can hit
      // the "Regenerate assets" button in the project header to force
      // a re-introspect + reload.
      if (selectedTemplate === 'jaffle') {
        notify.info('Setting up Jaffle Shop… this takes 30–60s. The graph will populate automatically.');
      } else if (selectedTemplate === 'synthetic_commerce') {
        notify.info('Setting up Synthetic Commerce… this takes 30–60s. The graph will populate automatically.');
      }

      setNewProjectName('');
      setNewProjectGitRepo('');
      setNewProjectGitBranch('main');
      setSelectedTemplate(null);
      setShowNewDialog(false);
      if (afterCreateAddDataRef.current !== null && !newProjectGitRepo && !selectedTemplate) {
        requestAddData(afterCreateAddDataRef.current.addData, afterCreateAddDataRef.current.pick);
      }
      afterCreateAddDataRef.current = null;
      setNewProjectGoal(null);
    } catch (error) {
      console.error('Failed to create project:', error);
      notify.problem(error, { title: 'Could not create the project' });
    } finally {
      setIsCreating(false);
    }
  };

  // The desktop app's folder shortcuts: find the project's folder on this machine, then act on it.
  const [platform, setPlatform] = useState<string | null>(null);
  useEffect(() => {
    if (isTauri) getPlatform().then(setPlatform);
  }, []);
  const openProjectFolder = async (projectId: string, action: (path: string) => Promise<void>) => {
    try {
      const { path } = await projectsApi.folder(projectId);
      await action(path);
    } catch (e: any) {
      notify.problem(e, { title: 'Could not open the project folder' });
    }
  };

  const handleBrowseImportPath = async () => {
    const dir = await pickDirectory('Select a Dagster project folder');
    if (dir) setImportPath(dir);
  };

  const handleImportProject = async () => {
    if (!importPath.trim()) return;

    try {
      setIsImporting(true);
      await importProject(importPath);
      setImportPath('');
      setShowImportDialog(false);
      notify.success('Project imported successfully!');
    } catch (error) {
      console.error('Failed to import project:', error);
      notify.problem(error, { title: 'Could not import the project' });
    } finally {
      setIsImporting(false);
    }
  };

  const loadExampleProject = (example: 'jaffle' | 'synthetic_commerce') => {
    setSelectedTemplate(example);
    if (example === 'jaffle') {
      setNewProjectName('Jaffle Shop');
      setNewProjectGitRepo('https://github.com/dbt-labs/jaffle-shop-classic.git');
      setNewProjectGitBranch('main');
    } else {
      // Already a real `dg` project (has its own [tool.dg] pyproject.toml),
      // so this hits the "existing Dagster project" import branch in
      // project_service.py -- hands-off, no Designer-side regeneration --
      // same as any other "import a dg project from GitHub" flow. The
      // subdirectory is parsed out of the URL itself (GitService.
      // parse_github_url's tree/<branch>/<path> form), isolating just
      // this quickstart's files rather than the whole monorepo.
      setNewProjectName('Synthetic Commerce');
      setNewProjectGitRepo(
        'https://github.com/eric-thomas-dagster/dagster-component-templates/tree/main/quickstarts/synthetic_commerce'
      );
      setNewProjectGitBranch('main');
    }
  };

  const handleExport = async () => {
    if (!currentProject) return;

    try {
      const blob = await codegenApi.generate(currentProject.id);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${currentProject.name.replace(/\s+/g, '_')}.zip`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (error) {
      console.error('Export failed:', error);
      notify.error('Failed to export project');
    }
  };

  const handlePreview = async () => {
    if (!currentProject) return;

    try {
      const result = await codegenApi.preview(currentProject.id);
      setCodePreview(result.files);
      closeAllDialogs();
      setShowCodePreview(true);
    } catch (error) {
      console.error('Preview failed:', error);
      notify.error('Failed to generate preview');
    }
  };

  const handleMaterializeAll = async () => {
    if (currentProject?.graph?.lazy) {
      // A large project only has the opened groups in the browser -- "all" would silently mean "the loaded few".
      notify.info(`This project has ${currentProject.graph.lazy.total_assets.toLocaleString()} assets and is loaded group by group, so Run all is turned off. Open a group and select the assets to run, or start a backfill for them.`);
      return;
    }
    if (!currentProject || isMaterializingAll) return;

    setIsMaterializingAll(true);
    setMaterializeAllResult(null);

    try {
      // `dg launch` rejects a partitioned asset outright with no
      // '--partition' option -- and it rejects the WHOLE invocation, not
      // just the partitioned asset(s) within it, so a single partitioned
      // asset anywhere in the project failed "Materialize All" entirely,
      // with every OTHER asset (including ones that would have succeeded
      // fine on their own) getting swept up and logged as "failed" too.
      // Confirmed live: a brand-new project with 2 partitioned assets
      // showed all 7 of its assets as failed after one "Materialize All"
      // click. GraphEditor's own multi-select materialize already works
      // around this (skip partitioned, run the rest) -- mirrored here.
      const allAssetKeys = currentProject.graph.nodes
        .filter((n) => n.node_kind === 'asset')
        .map((n) => (n.data as any)?.asset_key || n.id);
      // One project load answers for every asset (the old per-asset calls
      // each paid a full 7-30s load, serialized). If this is slow -- a cold
      // cache -- say what we're doing rather than looking frozen.
      const slowHint = setTimeout(() => notify.info('Getting ready to run everything…'), 800);
      let summary: Record<string, PartitionInfoResponse>;
      try {
        summary = await partitionsApi.getPartitionSummary(currentProject.id);
      } catch {
        summary = {}; // can't tell -- treat as unpartitioned, like before
      } finally {
        clearTimeout(slowHint);
      }
      const partitioned = allAssetKeys.filter((k) => summary[k]?.is_partitioned);
      const runnable = allAssetKeys.filter((k) => !summary[k]?.is_partitioned);

      if (partitioned.length > 0) {
        // Same rule Dagster itself applies: partitioned assets can only be
        // launched together if they share one partitions definition. If
        // they do, pick the partition once and launch everything with it.
        const groups = new Map<string, string[]>();
        partitioned.forEach((k) => {
          const d = summary[k]?.partitions_def;
          // Time-window defs are identified by type/start/cron/tz/format;
          // static/dynamic ones (no start or cron) by their key list.
          const sig = d
            ? JSON.stringify([d.type, d.start_date, d.cron_schedule, d.timezone, d.date_format, d.start_date || d.cron_schedule ? null : d.partition_keys])
            : `unknown:${k}`;
          groups.set(sig, [...(groups.get(sig) || []), k]);
        });
        if (groups.size > 1) {
          const desc = [...groups.values()].map((g) => g.join(', ')).join('  vs  ');
          notify.error(
            `These can't all run at once, because they are split into different parts (${desc}). ` +
            `Run them one by one from their own pages.`,
            20000
          );
          setIsMaterializingAll(false);
          return;
        }
        launchedRef.current = false;
        setMaterializeAllPicker({ pickerAssetKey: partitioned[0], allAssetKeys });
        return; // isMaterializingAll stays true until the picker finishes/cancels
      }
      await runMaterializeAll(runnable);
      return;
    } catch (error: any) {
      console.error('Materialize all failed:', error);
      reportMaterializeError(error);
    }
    setIsMaterializingAll(false);
  };

  // "Run everything" on the Today page is this same button.
  // Everything counts as running from the click on: finding out what can run together takes a few seconds, and longer in a
  // project that is still installing.
  const runningAllId = isMaterializingAll ? currentProject?.id : undefined;
  useEffect(() => (runningAllId ? trackRun(runningAllId) : undefined), [runningAllId]);
  const runAllRef = useRef(handleMaterializeAll);
  runAllRef.current = handleMaterializeAll;
  useEffect(() => {
    const runAll = () => { void runAllRef.current(); };
    window.addEventListener('designer:run-all', runAll);
    return () => window.removeEventListener('designer:run-all', runAll);
  }, []);

  const reportMaterializeError = (error: any) => {
    const detail = error?.response?.data?.detail;
    const reason = (typeof detail === 'string' ? detail : detail?.message || detail?.error) || error?.message || 'unknown error';
    setMaterializeAllResult({ success: false, message: `It didn’t start: ${reason}` });
    notify.problem(error, { title: 'Running everything failed', durationMs: 20000 });
  };

  // Runs the non-partitioned remainder of "Materialize All" in one launch.
  const runMaterializeAll = async (runnable: string[]) => {
    if (!currentProject) return;
    try {
      if (runnable.length === 0) {
        setMaterializeAllResult({ success: true, message: 'Partitioned assets launched.' });
        return;
      }
      const result = await projectsApi.materialize(currentProject.id, runnable);

      setMaterializeAllResult({
        success: result.success,
        message: result.message,
      });

      if (result.success) {
        dbg('Materialization output:', result.stdout);
        notify.success(`Done: ${runnable.length} step${runnable.length === 1 ? '' : 's'} ran.`, { action: seeResultAction(producedAssetKeys(currentProject).filter((k) => runnable.includes(k))), durationMs: 10000 });
      } else {
        console.error('Materialization failed:', result.stderr);
        // A desktop app has no visible console -- explain the actual error right in the toast (raw output under Details).
        const { excerpt, details } = materializeFailure(result);
        notify.problem(excerpt, { title: 'Running everything failed', details, durationMs: 20000 });
      }
    } catch (error: any) {
      console.error('Materialize all failed:', error);
      reportMaterializeError(error);
    } finally {
      setIsMaterializingAll(false);
    }
  };

  // Launches every asset in the project with the partition(s) picked once.
  const handleMaterializeAllBackfill = async (request: BackfillRequest) => {
    if (!currentProject || !materializeAllPicker) return;
    const r = await partitionsApi.launchBackfill(currentProject.id, {
      ...request,
      asset_keys: materializeAllPicker.allAssetKeys,
    });
    if (!r.success) {
      const { excerpt, details } = materializeFailure(r);
      notify.problem(excerpt, { title: 'Running everything failed', details, durationMs: 20000 });
      throw new Error(r.message || 'Backfill failed'); // keeps the picker open
    }
    notify.success(r.message || 'Everything is running. The Runs page shows how far it is.');
    launchedRef.current = true;
    setMaterializeAllPicker(null);
    setIsMaterializingAll(false);
  };

  const handleLaunchpadSubmit = async (config?: Record<string, any>, tags?: Record<string, string>) => {
    if (!currentProject) return;

    setIsMaterializingAll(true);
    setMaterializeAllResult(null);

    try {
      if (launchpadMode === 'materialize') {
        const result = await projectsApi.materialize(currentProject.id, undefined, config, tags);

        setMaterializeAllResult({
          success: result.success,
          message: result.message,
        });

        if (result.success) {
          dbg('Materialization output:', result.stdout);
          notify.success('Done: your pipeline ran.', { action: seeResultAction(producedAssetKeys(currentProject)), durationMs: 10000 });
        } else {
          console.error('Materialization failed:', result.stderr);
          const { excerpt, details } = materializeFailure(result);
          notify.problem(excerpt, { title: 'The run failed', details });
        }
      } else if (launchpadMode === 'job') {
        const result = await pipelinesApi.launch(currentProject.id, selectedJobName, config, tags);

        if (result.success) {
          dbg('Job launch output:', result.stdout);
          notify.success(`${selectedJobName} is starting. You can follow it under Runs.`);
          void watchLaunch(currentProject.id, result.launch_id, selectedJobName);
        } else {
          console.error('Job launch failed:', result.stderr);
          const { excerpt, details } = materializeFailure(result);
          notify.problem(excerpt, { title: 'Job launch failed', details });
        }
      }
    } catch (error) {
      console.error('Launch failed:', error);
      setMaterializeAllResult({
        success: false,
        message: 'Failed to launch. Check console for details.',
      });
      throw error; // Re-throw so Launchpad can handle the error
    } finally {
      setIsMaterializingAll(false);
    }
  };

  const handleRegenerateLineage = async () => {
    if (!currentProject) return;

    setIsRegeneratingLineage(true);

    // Update asset generation status in store to show banner. Must go
    // through setState (not a direct mutation of getState()'s object) --
    // see the same fix already applied to handleValidateProject's
    // validationStatus for why: Zustand only notifies subscribers on
    // setState, so a direct mutation changes the value but the banner
    // keeps rendering whatever it last saw.
    sayAbout(currentProject.id, { assetGenerationStatus: 'generating', assetGenerationError: null });

    try {
      // Regenerate with layout recalculation to keep the graph beautiful
      await projectsApi.regenerateAssets(currentProject.id);

      // Update status to success immediately after API call completes
      sayAbout(currentProject.id, { assetGenerationStatus: 'success', assetGenerationError: null });

      // Reload project to get updated graph (with timeout protection)
      const loadPromise = loadProject(currentProject.id);
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Load timeout')), 30000)
      );

      await Promise.race([loadPromise, timeoutPromise]).catch((error) => {
        console.error('Failed to reload project after regeneration:', error);
        // Don't fail the whole operation if reload fails - regeneration was successful
      });

      // Auto-dismiss success banner after 3 seconds
      setTimeout(() => {
        const currentStatus = useProjectStore.getState().assetGenerationStatus;
        if (currentStatus === 'success') {
          useProjectStore.getState().dismissAssetGenerationStatus();
        }
      }, 3000);
    } catch (error: any) {
      console.error('Failed to regenerate lineage:', error);
      const errorMessage = error?.response?.data?.detail || error?.message || 'Unknown error';

      // Update status to error
      sayAbout(currentProject.id, { assetGenerationStatus: 'error', assetGenerationError: errorMessage });

      // Auto-dismiss error banner after 5 seconds
      setTimeout(() => {
        const currentStatus = useProjectStore.getState().assetGenerationStatus;
        if (currentStatus === 'error') {
          useProjectStore.getState().dismissAssetGenerationStatus();
        }
      }, 5000);
    } finally {
      setIsRegeneratingLineage(false);
    }
  };

  const handleDiscoverComponents = async () => {
    if (!currentProject) return;

    setIsDiscoveringComponents(true);

    try {
      const updatedProject = await projectsApi.discoverComponents(currentProject.id);

      // Reload project to get updated components
      await loadProject(currentProject.id);

      notify.success(`Found ${updatedProject.components.length} component${updatedProject.components.length === 1 ? '' : 's'}.`);
    } catch (error) {
      console.error('Failed to discover components:', error);
      notify.problem(error, { title: 'Could not look for components' });
    } finally {
      setIsDiscoveringComponents(false);
    }
  };

  const handleValidateProject = async () => {
    if (!currentProject) return;

    setIsValidating(true);

    // Update validation status in store to show banner. Must go through
    // setState (not a direct mutation of getState()'s object) -- Zustand
    // only notifies subscribers on setState, so a direct mutation changes
    // the value but leaves the banner rendered with whatever it last saw,
    // which showed up as the banner getting stuck on a stale "failed"
    // result even after a later check (e.g. from clicking into the
    // validation dialog) had already succeeded.
    sayAbout(currentProject.id, { validationStatus: 'validating', validationError: null });

    try {
      const result = await projectsApi.validate(currentProject.id);
      // Another project was opened meanwhile: this answer isn't about it.
      if (useProjectStore.getState().currentProject?.id !== currentProject.id) return;
      setValidationResult(result);
      closeAllDialogs();
      setShowValidationDialog(true);

      // Update status based on validation result
      if (result.pending) {
        // Deps still installing — don't show a false "Validation failed" banner
        sayAbout(currentProject.id, { validationStatus: 'idle', validationError: null });
      } else if (result.valid) {
        sayAbout(currentProject.id, { validationStatus: 'success', validationError: null });
        // Auto-dismiss success banner after 3 seconds
        setTimeout(() => {
          const currentStatus = useProjectStore.getState().validationStatus;
          if (currentStatus === 'success') {
            useProjectStore.getState().dismissValidationStatus();
          }
        }, 3000);
      } else {
        sayAbout(currentProject.id, { validationStatus: 'error', validationError: result.error || 'Validation failed' });
      }
    } catch (error: any) {
      console.error('Failed to validate project:', error);
      const errorMessage = error?.response?.data?.detail || error?.message || 'Failed to validate project';
      sayAbout(currentProject.id, { validationStatus: 'error', validationError: errorMessage });
    } finally {
      setIsValidating(false);
    }
  };

  const handleScaffoldBuildArtifacts = async () => {
    if (!currentProject) return;

    try {
      const result = await filesApi.execute(currentProject.id, 'dg scaffold build-artifacts', 60);

      if (result.success) {
        await projectsApi.dockerfileTools(currentProject.id);
        notify.success('The Dockerfile is in the project’s main folder. The programs its steps need are in it.');
      } else {
        throw new Error(result.stderr || 'Failed to scaffold build artifacts');
      }
    } catch (error) {
      console.error('Failed to scaffold build artifacts:', error);
      notify.problem(error, { title: 'The Dockerfile wasn’t made' });
    }
  };

  const handleScaffoldGithubActions = () => {
    notify.info(
      'GitHub Actions Scaffolding\n\n' +
      'The "dg scaffold github-actions" command requires interactive input:\n' +
      '  • Dagster Plus organization name\n' +
      '  • Default deployment name\n' +
      '  • Deployment agent type (serverless/hybrid)\n\n' +
      'Please use the Terminal tab to run this command interactively:\n' +
      '  dg scaffold github-actions'
    );
  };

  const filteredProjects = projects.filter((p) => {
    if (!p.name.toLowerCase().includes(projectSearch.trim().toLowerCase())) return false;
    if (projectsFilter === 'all') return true;
    const isCloud = !!(p as any).is_dagster_plus;
    return projectsFilter === 'cloud' ? isCloud : !isCloud;
  });

  return (
    <>
      <div className="flex items-center space-x-2">
        {/* Project Menu */}
        <div className="relative">
          <button
            onClick={() => setShowProjectMenu(!showProjectMenu)}
            aria-label="Project"
            title="Project"
            className="flex items-center space-x-1 px-3 py-1.5 text-sm bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50 whitespace-nowrap"
          >
            <FolderOpen className="w-4 h-4" />
            <span className={(currentProject as any)?.is_dagster_plus ? 'hidden 2xl:inline' : 'group-data-[tight]/bar:hidden'}>Project</span>
            <ChevronDown className="w-3 h-3" />
          </button>

          {showProjectMenu && (
            <>
              <div
                className="fixed inset-0 z-10"
                onClick={() => setShowProjectMenu(false)}
              />
              <div className="absolute right-0 mt-1 w-64 bg-white border border-gray-200 rounded-md shadow-lg z-20">
                <button
                  onClick={() => {
                    closeAllDialogs();
                    setShowNewDialog(true);
                    setShowProjectMenu(false);
                  }}
                  className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                >
                  <Plus className="w-4 h-4" />
                  <span>New project</span>
                </button>
                <button
                  onClick={() => {
                    closeAllDialogs();
                    setShowImportDialog(true);
                    setShowProjectMenu(false);
                  }}
                  className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                >
                  <Download className="w-4 h-4" />
                  <span>Import project</span>
                </button>
                <button
                  onClick={() => {
                    closeAllDialogs();
                    setShowDbtCloudImportDialog(true);
                    setShowProjectMenu(false);
                  }}
                  className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                >
                  <Cloud className="w-4 h-4" />
                  <span>Import from dbt Cloud</span>
                </button>
                <button
                  onClick={() => {
                    closeAllDialogs();
                    setShowMigrationImportDialog(true);
                    setShowProjectMenu(false);
                  }}
                  className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                >
                  <ArrowRightLeft className="w-4 h-4" />
                  <span>Import from…</span>
                </button>
                <button
                  onClick={() => {
                    closeAllDialogs();
                    setShowDagsterPlusDialog(true);
                    setShowProjectMenu(false);
                  }}
                  className="w-full flex items-center space-x-2 px-4 py-2 text-sm hover:bg-blue-50 group whitespace-nowrap"
                >
                  <div className="w-4 h-4 rounded bg-gradient-to-br from-blue-500 to-cyan-500 flex items-center justify-center flex-shrink-0">
                    <Cloud className="w-2.5 h-2.5 text-white" />
                  </div>
                  <span className="text-blue-700 group-hover:text-blue-900 font-medium">Open Dagster+ project</span>
                </button>
                <button
                  onClick={() => {
                    closeAllDialogs();
                    setShowProjectsDialog(true);
                    setShowProjectMenu(false);
                  }}
                  className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                >
                  <FolderOpen className="w-4 h-4" />
                  <span>Open project</span>
                </button>
                <RecentProjectsMenuSection onDone={() => setShowProjectMenu(false)} />
                {currentProject && (
                  <>
                    <div className="border-t border-gray-200 my-1" />
                    <button
                      onClick={() => {
                        saveProject();
                        setShowProjectMenu(false);
                      }}
                      className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                    >
                      <Save className="w-4 h-4" />
                      <span>Save</span>
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        {/* Deployment picker — only for Dagster+ projects. Fetches the
            org's full deployment list, lets user switch. The picker
            triggers a project reload so the cloud graph re-hydrates
            from the newly-selected deployment. */}
        {currentProject && (currentProject as any).is_dagster_plus && (
          <DeploymentPicker
            projectId={currentProject.id}
            currentDeployment={(currentProject as any).dagster_plus_deployment}
            onSwitched={() => loadProject(currentProject.id)}
          />
        )}

        {/* Actions Menu (only shown when project is open) */}
        {currentProject && (
          <div className="relative">
            <button
              onClick={() => {
                // Opening the menu is the moment Materialize All becomes
                // likely -- start the (one-time, ~7s+) partition lookup now
                // so it's already cached by the time it's clicked.
                if (!showActionsMenu && currentProject && !(currentProject as any).is_dagster_plus) {
                  partitionsApi.getPartitionSummary(currentProject.id).catch(() => {});
                }
                setShowActionsMenu(!showActionsMenu);
              }}
              aria-label="Actions"
              title="Actions"
              className="flex items-center space-x-1 px-3 py-1.5 text-sm bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50 whitespace-nowrap"
            >
              <MoreVertical className="w-4 h-4" />
              <span className={(currentProject as any)?.is_dagster_plus ? 'hidden 2xl:inline' : 'group-data-[tight]/bar:hidden'}>Actions</span>
              <ChevronDown className="w-3 h-3" />
            </button>

            {showActionsMenu && (
              <>
                <div
                  className="fixed inset-0 z-10"
                  onClick={() => setShowActionsMenu(false)}
                />
                <div className="absolute right-0 mt-1 w-56 bg-white border border-gray-200 rounded-md shadow-lg z-20">
                  <button
                    onClick={() => {
                      handleMaterializeAll();
                      setShowActionsMenu(false);
                    }}
                    disabled={isMaterializingAll}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Play className="w-4 h-4" />
                    <span>{isMaterializingAll ? 'Running…' : 'Run everything'}</span>
                  </button>
                  <button
                    onClick={() => {
                      closeAllDialogs();
                      setLaunchpadMode('materialize');
                      setShowLaunchpad(true);
                      setShowActionsMenu(false);
                    }}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <FileCode className="w-4 h-4" />
                    <span>Run with settings</span>
                  </button>
                  <div className="relative">
                    <button
                      onClick={() => setShowJobsMenu(!showJobsMenu)}
                      className="w-full flex items-center justify-between px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 border-b border-gray-200"
                    >
                      <div className="flex items-center space-x-2">
                        <Play className="w-4 h-4" />
                        <span>Launch job</span>
                      </div>
                      <ChevronDown className="w-3 h-3" />
                    </button>
                    {showJobsMenu && (
                      <div className="absolute left-full top-0 ml-1 w-56 bg-white border border-gray-200 rounded-md shadow-lg z-30">
                        {availableJobs.length === 0 ? (
                          <div className="px-4 py-2 text-sm text-gray-500">No jobs found</div>
                        ) : (
                          availableJobs.map((job) => (
                            <button
                              key={job.id}
                              onClick={() => {
                                closeAllDialogs();
                                setSelectedJobName(job.name);
                                setLaunchpadMode('job');
                                setShowLaunchpad(true);
                                setShowJobsMenu(false);
                                setShowActionsMenu(false);
                              }}
                              className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                            >
                              <Workflow className="w-4 h-4" />
                              <span>{job.name}</span>
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                  <button
                    onClick={() => {
                      handleRegenerateLineage();
                      setShowActionsMenu(false);
                    }}
                    disabled={isRegeneratingLineage}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <RefreshCw className="w-4 h-4" />
                    <span>{isRegeneratingLineage ? 'Regenerating...' : 'Regenerate Lineage'}</span>
                  </button>
                  <button
                    onClick={() => {
                      handleDiscoverComponents();
                      setShowActionsMenu(false);
                    }}
                    disabled={isDiscoveringComponents}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Download className="w-4 h-4" />
                    <span>{isDiscoveringComponents ? 'Discovering...' : 'Discover Components'}</span>
                  </button>
                  <button
                    onClick={() => {
                      handleValidateProject();
                      setShowActionsMenu(false);
                    }}
                    disabled={isValidating}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <CheckCircle className="w-4 h-4" />
                    <span>{isValidating ? 'Validating...' : 'Validate Project'}</span>
                  </button>
                  <button
                    onClick={() => {
                      handleScaffoldBuildArtifacts();
                      setShowActionsMenu(false);
                    }}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <FileText className="w-4 h-4" />
                    <span>Generate Dockerfile</span>
                  </button>
                  <button
                    onClick={() => {
                      handleScaffoldGithubActions();
                      setShowActionsMenu(false);
                    }}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <GitBranch className="w-4 h-4" />
                    <span>Generate GitHub Actions</span>
                  </button>
                  <button
                    onClick={() => {
                      setShowPublishSite(true);
                      setShowActionsMenu(false);
                    }}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <Globe className="w-4 h-4" />
                    <span>Publish Monitor Site…</span>
                  </button>
                  <div className="border-t border-gray-200 my-1" />
                  <button
                    onClick={() => {
                      handlePreview();
                      setShowActionsMenu(false);
                    }}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <FileCode className="w-4 h-4" />
                    <span>Preview Code</span>
                  </button>
                  <button
                    onClick={() => {
                      handleExport();
                      setShowActionsMenu(false);
                    }}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <Download className="w-4 h-4" />
                    <span>Export Project</span>
                  </button>
                  <div className="border-t border-gray-200 my-1" />
                  <button
                    onClick={() => {
                      setShowGitCommitDialog(true);
                      setShowActionsMenu(false);
                    }}
                    className="w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <GitBranch className="w-4 h-4" />
                    <span>Push to GitHub</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {currentProject && (
        <PublishMonitorSiteDialog open={showPublishSite} onOpenChange={setShowPublishSite} projectId={currentProject.id} />
      )}

      {/* New Project Dialog */}
      {showNewDialog && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-md p-6 relative">
            {/* Loading Overlay */}
            {isCreating && (
              <div className="absolute inset-0 bg-white bg-opacity-90 rounded-lg flex flex-col items-center justify-center z-10">
                <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mb-4"></div>
                <p className="text-gray-700 font-medium">Creating project...</p>
                <p className="text-sm text-gray-500 mt-2 text-center px-4">
                  Scaffolding project structure and<br />
                  installing dependencies
                </p>
                <p className="text-xs text-gray-400 mt-1">This usually takes 10-30 seconds</p>
                <p className="text-xs text-blue-600 mt-2">Assets will be generated in the background after creation</p>
              </div>
            )}

            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold">{newProjectGoal !== null ? 'Name your project' : 'New project'}</h2>
              <button
                onClick={closeNewDialog}
                disabled={isCreating}
                aria-label="Close"
              >
                <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
              </button>
            </div>

            <div className="space-y-4">
              <OfflineCatalogNotice variant="project" />
              {newProjectGoal !== null && (
                <p className="text-sm text-gray-600">
                  {newProjectGoal === 'csv'
                    ? "Give it a name you'll recognize. Next you'll pick your spreadsheet or CSV file."
                    : "Give it a name you'll recognize. Next you'll pick the app to pull data from."}
                </p>
              )}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Project name
                </label>
                <input
                  type="text"
                  value={newProjectName}
                  onChange={(e) => setNewProjectName(e.target.value)}
                  onKeyPress={(e) => e.key === 'Enter' && handleCreateProject()}
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  placeholder="e.g. Daily sales report"
                  onFocus={(e) => e.target.select()}
                  autoFocus
                />
              </div>

              {(myBrandings?.saved.length ?? 0) > 0 && (
                <label className="block text-sm font-medium text-gray-700">
                  Branding
                  <select value={newProjectBranding} onChange={(e) => setNewProjectBranding(e.target.value)} className="mt-1 w-full rounded-md border border-gray-300 bg-white px-3 py-2 font-normal">
                    <option value="">None</option>
                    {myBrandings!.saved.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
                  </select>
                </label>
              )}

              {newProjectGoal === null && (<>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Git Repository (Optional)
                </label>
                <input
                  type="text"
                  value={newProjectGitRepo}
                  onChange={(e) => setNewProjectGitRepo(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  placeholder="https://github.com/user/repo.git"
                />
                <p className="text-xs text-gray-500 mt-1">
                  Leave this empty to start fresh. Fill it in only to bring in existing code, such as a dbt project.
                </p>
              </div>

              {newProjectGitRepo && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    Git Branch
                  </label>
                  <input
                    type="text"
                    value={newProjectGitBranch}
                    onChange={(e) => setNewProjectGitBranch(e.target.value)}
                    className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="main"
                  />
                </div>
              )}

              <div className="border-t pt-4">
                <p className="text-sm font-medium text-gray-700 mb-2">Or start from an example</p>
                <div className="space-y-2">
                  <button
                    onClick={() => loadExampleProject('jaffle')}
                    className={`w-full text-left px-3 py-2 text-sm border rounded-md transition-all ${
                      selectedTemplate === 'jaffle'
                        ? 'border-blue-600 bg-blue-50 ring-2 ring-blue-200'
                        : 'border-gray-300 hover:bg-gray-50'
                    }`}
                  >
                    <div className={`font-medium ${selectedTemplate === 'jaffle' ? 'text-blue-900' : ''}`}>
                      Jaffle Shop
                    </div>
                    <div className={`text-xs ${selectedTemplate === 'jaffle' ? 'text-blue-700' : 'text-gray-600'}`}>
                      A small online shop's customers and orders, turned into ready-to-use tables by dbt
                    </div>
                  </button>
                  <button
                    onClick={() => loadExampleProject('synthetic_commerce')}
                    className={`w-full text-left px-3 py-2 text-sm border rounded-md transition-all ${
                      selectedTemplate === 'synthetic_commerce'
                        ? 'border-blue-600 bg-blue-50 ring-2 ring-blue-200'
                        : 'border-gray-300 hover:bg-gray-50'
                    }`}
                  >
                    <div className={`font-medium ${selectedTemplate === 'synthetic_commerce' ? 'text-blue-900' : ''}`}>
                      Synthetic Commerce
                    </div>
                    <div
                      className={`text-xs ${selectedTemplate === 'synthetic_commerce' ? 'text-blue-700' : 'text-gray-600'}`}
                    >
                      A busier shop that refreshes daily on a schedule and checks its own data. No accounts or passwords needed
                    </div>
                  </button>
                </div>
              </div>
              </>)}

              <div className="flex justify-end space-x-2">
                <button
                  onClick={closeNewDialog}
                  disabled={isCreating}
                  className="px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-md disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Cancel
                </button>
                <button
                  onClick={handleCreateProject}
                  disabled={isCreating || !newProjectName.trim()}
                  title={newProjectName.trim() ? undefined : 'Give the project a name first'}
                  className="px-4 py-2 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {newProjectGoal !== null ? 'Next' : 'Create'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Import Project Dialog */}
      {showImportDialog && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold">Import project</h2>
              <button
                onClick={() => setShowImportDialog(false)}
                disabled={isImporting}
              >
                <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Project Path
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={importPath}
                    onChange={(e) => setImportPath(e.target.value)}
                    onKeyPress={(e) => e.key === 'Enter' && handleImportProject()}
                    className="flex-1 min-w-0 px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="/path/to/dagster/project"
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={handleBrowseImportPath}
                    className="px-3 py-2 text-sm border border-gray-300 rounded-md hover:bg-gray-50 whitespace-nowrap"
                  >
                    Browse…
                  </button>
                </div>
                <p className="text-xs text-gray-500 mt-1">
                  Choose the folder of a Dagster project you already have, or type its path
                </p>
              </div>

              <div className="flex justify-end space-x-2">
                <button
                  onClick={() => setShowImportDialog(false)}
                  disabled={isImporting}
                  className="px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-md disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Cancel
                </button>
                <button
                  onClick={handleImportProject}
                  disabled={isImporting || !importPath.trim()}
                  className="px-4 py-2 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isImporting ? 'Importing...' : 'Import'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Open Project Dialog */}
      {showProjectsDialog && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold">Open project</h2>
              <button onClick={() => setShowProjectsDialog(false)}>
                <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
              </button>
            </div>

            {projects.length > 0 && (
              <div className="mb-3 flex items-center gap-3">
              {projects.length > 6 && (
                <input autoFocus value={projectSearch} onChange={(e) => setProjectSearch(e.target.value)} aria-label="Search your projects" placeholder={`Search ${projects.length} projects`}
                  className="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm" />
              )}
              <div className="inline-flex flex-shrink-0 items-center bg-gray-100 rounded-md p-0.5">
                {([
                  { value: 'all', label: 'All' },
                  { value: 'cloud', label: 'Dagster+' },
                  { value: 'local', label: 'Local' },
                ] as const).map(({ value, label }) => (
                  <button
                    key={value}
                    onClick={() => setProjectsFilter(value)}
                    className={`px-3 py-1 text-xs font-medium rounded ${
                      projectsFilter === value ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              </div>
            )}

            <div className="space-y-2 max-h-96 overflow-y-auto">
              {projects.length === 0 && projectsLoading && (
                <p className="text-center text-gray-500 py-8">Loading your projects…</p>
              )}
              {projects.length === 0 && !projectsLoading && projectsError && (
                <div className="text-center py-8">
                  <p className="text-gray-700">Couldn't load your projects yet.</p>
                  <p className="mt-1 text-xs text-gray-500">Designer may still be starting up.</p>
                  <button
                    onClick={() => loadProjects()}
                    className="mt-3 px-4 py-2 text-sm font-medium border border-gray-300 rounded-md hover:bg-gray-50"
                  >
                    Try again
                  </button>
                </div>
              )}
              {projects.length === 0 && !projectsLoading && !projectsError && (
                <div className="text-center py-8">
                  <p className="text-gray-500">No projects yet</p>
                  <button
                    onClick={() => handleTrySample()}
                    disabled={isCreating}
                    className="mt-3 px-4 py-2 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-50"
                  >
                    Try a sample project
                  </button>
                  <p className="mt-2 text-xs text-gray-400">A small coffee-shop pipeline that runs offline. Nothing to set up.</p>
                </div>
              )}
              {projects.length > 0 && filteredProjects.length === 0 && (
                <p className="text-center text-gray-500 py-8">
                  {projectSearch.trim() ? `No project is called “${projectSearch.trim()}”.` : `No ${projectsFilter === 'cloud' ? 'Dagster+' : 'local'} projects.`}
                </p>
              )}

              {filteredProjects.map((project) => (
                <div
                  key={project.id}
                  className="flex items-center gap-2 px-4 py-3 border border-gray-200 rounded-lg hover:border-blue-300 group"
                >
                  <button
                    onClick={() => {
                      loadProject(project.id, { open: true });
                      setShowProjectsDialog(false);
                      setProjectSearch('');
                    }}
                    className="flex-1 text-left"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-gray-900">{project.name}</span>
                      {(project as any).is_dagster_plus ? (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                          <Cloud className="w-3 h-3" />
                          Dagster+
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 border border-gray-200">
                          <HardDrive className="w-3 h-3" />
                          Local
                        </span>
                      )}
                    </div>
                    {project.description && (
                      <div className="text-sm text-gray-600 mt-1">
                        {project.description}
                      </div>
                    )}
                    <div className="text-xs text-gray-500 mt-1">
                      Changed {ago(Date.parse(project.updated_at) / 1000)}
                    </div>
                  </button>
                  {isTauri && !(project as any).is_dagster_plus && (
                    <>
                      <button
                        onClick={(e) => { e.stopPropagation(); openProjectFolder(project.id, (path) => revealInFileManager(path)); }}
                        className="p-2 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded transition-colors opacity-0 group-hover:opacity-100"
                        title={`Show in ${fileManagerName(platform)}`}
                      >
                        <FolderOpen className="w-4 h-4" />
                      </button>
                      <button
                        onClick={(e) => { e.stopPropagation(); openProjectFolder(project.id, (path) => openInEditor('code' as EditorId, path)); }}
                        className="p-2 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded transition-colors opacity-0 group-hover:opacity-100"
                        title="Open in VS Code"
                      >
                        <Code2 className="w-4 h-4" />
                      </button>
                      <button
                        onClick={(e) => { e.stopPropagation(); openProjectFolder(project.id, (path) => openInEditor('cursor' as EditorId, path)); }}
                        className="px-1.5 py-2 text-[10px] font-semibold text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded transition-colors opacity-0 group-hover:opacity-100"
                        title="Open in Cursor"
                      >
                        Cursor
                      </button>
                    </>
                  )}
                  <button
                    onClick={async (e) => {
                      e.stopPropagation();
                      // Cloud projects: this only removes the local
                      // connection record, not any cloud data. Word the
                      // confirm accordingly so users don't panic.
                      const isCloud = !!(project as any).is_dagster_plus;
                      const confirmed = await confirmDialog(
                        isCloud
                          ? `Disconnect "${project.name}"? This removes the local connection record only -- your Dagster+ deployment is untouched.`
                          : `Are you sure you want to delete "${project.name}"? This will remove the project and all its files.`,
                        { title: isCloud ? 'Disconnect Dagster+ project' : 'Delete project', destructive: true }
                      );
                      if (!confirmed) return;

                      try {
                        await projectsApi.delete(project.id);
                        await loadProjects();
                        if (currentProject?.id === project.id) {
                          window.location.reload();
                        }
                      } catch (error) {
                        console.error('Failed to delete project:', error);
                        notify.problem(error, { title: 'Could not delete the project' });
                      }
                    }}
                    className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded transition-colors opacity-0 group-hover:opacity-100"
                    title={(project as any).is_dagster_plus ? 'Disconnect Dagster+ project' : 'Delete project'}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Code Preview Dialog */}
      {showCodePreview && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-4xl h-3/4 flex flex-col">
            <div className="flex items-center justify-between p-6 border-b">
              <h2 className="text-lg font-semibold">Generated Code Preview</h2>
              <button onClick={() => setShowCodePreview(false)}>
                <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {Object.entries(codePreview).map(([path, content]) => (
                <div key={path} className="mb-6">
                  <div className="text-sm font-medium text-gray-700 mb-2 font-mono">
                    {path}
                  </div>
                  <pre className="bg-gray-900 text-gray-100 p-4 rounded-lg overflow-x-auto text-sm">
                    {content}
                  </pre>
                </div>
              ))}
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
                {validationResult.valid ? 'Validation Successful' : 'Validation Failed'}
              </h2>
              <button onClick={() => setShowValidationDialog(false)}>
                <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {validationResult.valid ? (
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
                  <p className="text-red-700 mb-4 font-medium">{validationResult.error}</p>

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
                    <p className="text-sm text-yellow-800">
                      <strong>Tip:</strong> Validation errors usually mean:
                    </p>
                    <ul className="text-sm text-yellow-800 list-disc list-inside mt-2 space-y-1">
                      <li>Component definitions are missing required fields</li>
                      <li>Invalid YAML syntax in component files</li>
                      <li>Missing dependencies or incorrect component types</li>
                    </ul>
                    <p className="text-sm text-yellow-800 mt-2">
                      Try fixing the component configurations or use "Regenerate Lineage" to rebuild from valid components.
                    </p>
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

      {/* dbt Cloud Import Modal */}
      <DbtCloudImportModal
        isOpen={showDbtCloudImportDialog}
        onClose={() => setShowDbtCloudImportDialog(false)}
        onSuccess={(projectId) => {
          // Load the newly created project
          loadProject(projectId, { open: true });
          setShowDbtCloudImportDialog(false);
        }}
      />

      <MigrationImportModal
        isOpen={showMigrationImportDialog}
        onClose={() => setShowMigrationImportDialog(false)}
        projects={projects}
        currentProjectId={currentProject?.id}
        onImported={async (projectId) => {
          // The backend has created (or added to) the project; discover its assets, then open it in the graph.
          await loadProjects();
          await loadProject(projectId, { open: true });
          readSteps(projectId).catch((e: any) => notify.problem(e, { title: 'Imported, but its steps could not be read yet' }));
        }}
      />

      {/* Dagster+ (cloud) connect dialog */}
      <ConnectDagsterPlusDialog
        open={showDagsterPlusDialog}
        onOpenChange={setShowDagsterPlusDialog}
        onConnected={(proj) => {
          // Reload project list + open the new cloud connection.
          loadProjects();
          loadProject(proj.id, { open: true });
        }}
      />

      {/* Git commit/push — general project-level action, distinct from
          the dbt-editing one in PropertyPanel (targets project root,
          not a nested dbt repo). */}
      {currentProject && (
        <GitCommitDialog
          open={showGitCommitDialog}
          onOpenChange={setShowGitCommitDialog}
          projectId={currentProject.id}
          defaultMessage="Update from Dagster Designer"
          defaultRepoName={currentProject.name}
        />
      )}

      {/* Materialize All: one partition picker when every partitioned asset
          shares a partition definition. */}
      {currentProject && materializeAllPicker && (
        <PartitionBackfill
          open
          onOpenChange={(open) => {
            if (open) return;
            // Closing right after a successful launch is the normal finish;
            // closing otherwise means the user cancelled.
            if (launchedRef.current) {
              launchedRef.current = false;
              return;
            }
            setMaterializeAllPicker(null);
            setIsMaterializingAll(false);
            notify.info('Cancelled. Nothing was run.');
          }}
          projectId={currentProject.id}
          assetKey={materializeAllPicker.pickerAssetKey}
          title={`Run all ${materializeAllPicker.allAssetKeys.length} steps`}
          description="Partitioned assets share one partition definition -- pick the partition(s) to run them with. Unpartitioned assets run alongside."
          launchLabel="Materialize all"
          onLaunch={handleMaterializeAllBackfill}
        />
      )}

      {/* Launchpad */}
      {currentProject && (
        <Launchpad
          open={showLaunchpad}
          onOpenChange={setShowLaunchpad}
          projectId={currentProject.id}
          mode={launchpadMode}
          assetKeys={launchpadMode === 'materialize'
            ? currentProject.graph.nodes
                .filter(node => node.node_kind === 'asset')
                .map(node => node.data.asset_key || node.id)
            : []}
          jobName={launchpadMode === 'job' ? selectedJobName : undefined}
          onLaunch={handleLaunchpadSubmit}
          defaultConfig={{}}
          configSchema={{}}
        />
      )}
    </>
  );
}

/**
 * Inline deployment picker for Dagster+ projects — sits in the top
 * bar next to the Actions button. Fetches the org's deployment list
 * on first click (lazy — avoids an extra request per page load) and
 * writes the choice back through /switch-deployment. Server rehydrates
 * project.graph after the switch so all tabs reflect the new
 * deployment's data.
 */
function DeploymentPicker({ projectId, currentDeployment, onSwitched }: {
  projectId: string;
  currentDeployment: string | null;
  onSwitched: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [deployments, setDeployments] = useState<Array<{ deployment_name: string; deployment_status: string | null }>>([]);
  const [defaultDeployment, setDefaultDeployment] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggle = async () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    if (deployments.length === 0) {
      setLoading(true);
      setError(null);
      try {
        const r = await projectsApi.listDagsterPlusDeployments(projectId);
        setDefaultDeployment(r.default_deployment);
        setDeployments(r.deployments);
      } catch (e: any) {
        setError(e?.response?.data?.detail || e?.message || 'Failed to list deployments');
      } finally {
        setLoading(false);
      }
    }
  };

  const pick = async (deployment: string) => {
    setSwitching(deployment || 'org default');
    setOpen(false);
    try {
      // "" tells the backend to clear the deployment and use the org
      // default (via the org-level /graphql redirect). Anything else
      // pins the project to that specific deployment.
      const updated = await projectsApi.switchDagsterPlusDeployment(projectId, deployment);
      await onSwitched();
      // The switch itself can succeed (the picker's choice is saved) while
      // the follow-up fetch of assets/schedules/sensors for the NEW
      // deployment fails (bad permissions, a large deployment timing out,
      // etc.) -- that failure is non-fatal server-side so the picker still
      // updates, but silently showing an empty graph with a "success" toast
      // was the actual bug report: switch to a real deployment and nothing
      // loads, with no indication why. Surface it instead.
      if (updated?.dagster_plus_last_error) {
        notify.error(
          `Switched to ${deployment || 'org default'}, but couldn't load its data: ${updated.dagster_plus_last_error}`
        );
      } else {
        notify.success(deployment ? `Switched to ${deployment}` : 'Using org default deployment');
      }
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Switch failed');
    } finally {
      setSwitching(null);
    }
  };

  // Treat null/empty/"none" as "org default" for display purposes.
  const usingDefault = !currentDeployment || currentDeployment.toLowerCase() === 'none';

  return (
    <div className="relative">
      <button
        onClick={toggle}
        disabled={!!switching}
        className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-white border border-blue-200 text-blue-700 rounded-md hover:bg-blue-50 disabled:opacity-50"
        title="Switch Dagster+ deployment"
      >
        {switching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Cloud className="w-3.5 h-3.5" />}
        <span className="font-mono truncate max-w-[180px]" role={switching ? 'status' : undefined}>{switching ? `Opening ${switching}…` : usingDefault ? 'org default' : currentDeployment}</span>
        <ChevronDown className="w-3 h-3" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 mt-1 w-72 bg-white border border-gray-200 rounded-md shadow-lg z-20 max-h-96 overflow-y-auto">
            <div className="px-3 py-2 border-b border-gray-100 text-[10px] uppercase tracking-wider text-gray-500 font-medium">
              Deployments
            </div>
            {loading && (
              <div className="px-3 py-2 text-xs text-gray-500 italic">Loading…</div>
            )}
            {error && (
              <div className="px-3 py-2 text-xs text-rose-700">{error}</div>
            )}
            {!loading && !error && deployments.length === 0 && (
              <div className="px-3 py-2 text-xs text-gray-500 italic">No deployments found.</div>
            )}
            {deployments.map((d) => {
              const isDefault = d.deployment_name === defaultDeployment;
              const active = d.deployment_name === currentDeployment || (usingDefault && isDefault);
              return (
                <button
                  key={d.deployment_name}
                  onClick={() => pick(d.deployment_name)}
                  disabled={active || !!switching}
                  className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-sm hover:bg-blue-50 ${active ? 'bg-blue-50/70' : ''} disabled:cursor-not-allowed`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Cloud className={`w-3.5 h-3.5 flex-shrink-0 ${active ? 'text-blue-600' : 'text-gray-400'}`} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className={`font-mono truncate ${active ? 'text-blue-700 font-medium' : 'text-gray-900'}`}>{d.deployment_name}</span>
                        {isDefault && (
                          <span
                            className="text-[9px] uppercase tracking-wider px-1 py-0.5 rounded bg-blue-100 text-blue-800 border border-blue-200 flex-shrink-0"
                            title="Org default (from /graphql redirect target)"
                          >
                            default
                          </span>
                        )}
                      </div>
                      {d.deployment_status && (
                        <div className="text-[10px] text-gray-500">{d.deployment_status}</div>
                      )}
                    </div>
                  </div>
                  {active && <CheckCircle className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
