import { CellValue } from './CellValue';
import { useCallback, useEffect, useMemo, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useQuery } from '@tanstack/react-query';
import { FileCode, Play, Loader2, CheckCircle2, XCircle, AlertTriangle, TestTube2, Book, FileText, Search, Layers, GitCommit, GitCompare, Clock, Eye, DollarSign, X, Network, Filter, Share2, ExternalLink, Sparkles, Plus, Trash2, Sigma, Copy, Tags, ChevronDown, Map as MapIcon, Pencil, RefreshCw, ListOrdered, GitBranch } from 'lucide-react';
import { columnTypeWord } from '@/lib/columnType';
import { projectsApi } from '@/services/api';
import { classifyStatus } from '@/lib/status';
import { counts, lateAfter, MODEL_FILTERS, runsAlone, runWord, selectorWords, TEST_GROUPS, testAbout, testGroup, testWord, type ModelFilter, type TestGroup } from '@/lib/dbtPage';
import { HOW } from '@/lib/dbtPicture';
import { RUN_ENDED_EVENT } from '@/lib/runResult';
import { openRun } from '@/lib/runLink';
import { useDbtRuns, type DbtOutput } from '@/hooks/useDbtRuns';
import { DbtDescribeDialog } from './DbtDescribeDialog';
import { useProjectStore } from '@/hooks/useProject';
import { notify, confirmDialog } from './Notifications';
import { downstreamAssetLabels, summarizeNames } from '@/lib/dependents';
import { lazyComponent } from '../lib/lazyComponent';
// Loaded the first time it is shown, not at startup.
const SimpleMarkdown = lazyComponent(() => import('./SimpleMarkdown'), 'SimpleMarkdown');
import { AddDbtModelDialog } from './AddDbtModelDialog';
import { GitCommitDialog } from './GitCommitDialog';
import { SqlDiffDialog } from './SqlDiffDialog';
import { DbtLineageView, LENS_OPTIONS, type Lens } from './DbtLineageView';
import { DbtColumnLineageOverlay } from './DbtColumnLineageOverlay';
import { AddDbtProjectDialog } from './AddDbtProjectDialog';
import { DbtProjectCards, useDbtProjects } from './DbtProjectCards';
import { AddDbtSelectorDialog } from './AddDbtSelectorDialog';
import { PostProcessingRulesDialog } from './PostProcessingRulesDialog';
import { AddDbtExposureDialog } from './AddDbtExposureDialog';
import { AddDbtSemanticModelDialog } from './AddDbtSemanticModelDialog';
import { AddDbtSourceDialog } from './AddDbtSourceDialog';
import { AddDbtTestDialog } from './AddDbtTestDialog';
import { AiAssistantPanel } from './AiAssistantPanel';
import { CloseOnEsc } from './CloseOnEsc';
import { openDbtSteps } from '@/lib/recipeEditor';

interface DbtPanelProps {
  onOpenFile?: (path: string) => void;
  /** Show a step on the map. */
  onOpenAsset?: (assetKey: string) => void;
}

type Model = Awaited<ReturnType<typeof projectsApi.listDbtModels>>['models'][number];

const MORE = [
  { v: 'docs', label: 'Docs', about: 'What the project is about, and texts used in many places', icon: Book },
  { v: 'selectors', label: 'Saved selections', about: 'Sets of models you run together', icon: Filter },
  { v: 'exposures', label: 'Used by', about: 'Dashboards, notebooks and apps that read your models', icon: Share2 },
  { v: 'semantic-models', label: 'Metrics', about: 'What can be counted, and by what (semantic models)', icon: Sigma },
  { v: 'freshness', label: 'Source freshness', about: 'How old the data you start from may get', icon: Clock },
] as const;
const MENU_ITEM = 'flex cursor-pointer select-none items-start gap-2 rounded px-2 py-1.5 outline-none data-[highlighted]:bg-gray-100';

/**
 * Top-level "dbt Models" tab — everything a modeler needs about the
 * dbt projects living inside this Dagster project, in one cohesive
 * view. Mirrors the shape of the Ingestions tab so users learn one
 * pattern for "list of things + KPIs + drawer for details".
 *
 * Data source: /projects/{id}/dbt-models parses dbt's own
 * manifest.json + catalog.json + run_results.json — no separate DB.
 * That means fresh projects (never ran dbt) show up with schema/docs
 * pulled from manifest and empty run/catalog metrics, degrading
 * gracefully.
 */
export function DbtPanel({ onOpenFile, onOpenAsset }: DbtPanelProps) {
  const { currentProject, loadProject } = useProjectStore();
  // Dagster+ projects are read-only from the Dagster Designer side —
  // hide the "New model" / "Commit" / "Scaffold" affordances that
  // would otherwise 500 with a .venv-not-found error.
  const isCloudProject = !!(currentProject && (currentProject as any).is_dagster_plus);

  const [search, setSearch] = useState('');
  const [selectedUniqueId, setSelectedUniqueId] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState<ModelFilter>('all');
  const [gettingLatest, setGettingLatest] = useState(false);
  const [describing, setDescribing] = useState<{ models: Model[]; ask: boolean } | null>(null);
  const [puttingOnMap, setPuttingOnMap] = useState(false);
  const [checkingFreshness, setCheckingFreshness] = useState(false);
  const [showAddModel, setShowAddModel] = useState(false);
  const [showGitCommit, setShowGitCommit] = useState(false);
  const [lineage, setLineage] = useState<Awaited<ReturnType<typeof projectsApi.getDbtColumnLineage>> | null>(null);
  const [diffFor, setDiffFor] = useState<{ path: string; name: string } | null>(null);
  const [view, setView] = useState<'models' | 'lineage' | 'tests' | 'docs' | 'selectors' | 'exposures' | 'semantic-models' | 'freshness'>('models');
  // Lineage lens -- lives here (not inside DbtLineageView) so the control
  // renders in this tab bar, matching the main Asset Graph's
  // toolbar-dropdown pattern instead of a floating-in-canvas control.
  const [dbtLens, setDbtLens] = useState<Lens>('status');
  // Add-test dialog state — one flow used by drawer + Tests tab. The
  // target model + column are populated by whichever button opens it.
  const [addTestFor, setAddTestFor] = useState<{ model: Model; column?: string } | null>(null);
  const [testSearch, setTestSearch] = useState('');
  const [testStatusFilter, setTestStatusFilter] = useState<'all' | TestGroup>('all');
  const [testKindFilter, setTestKindFilter] = useState<string>('all');
  // Docs / selectors / exposures — fetched lazily when the user visits
  // the tab. Small responses so we can also grab them proactively if
  // ever needed.
  const [docs, setDocs] = useState<Awaited<ReturnType<typeof projectsApi.getDbtDocs>> | null>(null);
  const [selectors, setSelectors] = useState<Awaited<ReturnType<typeof projectsApi.getDbtSelectors>> | null>(null);
  const [exposures, setExposures] = useState<Awaited<ReturnType<typeof projectsApi.getDbtExposures>> | null>(null);
  const [semanticModels, setSemanticModels] = useState<Awaited<ReturnType<typeof projectsApi.getDbtSemanticModels>> | null>(null);
  const [runningSelector, setRunningSelector] = useState<string | null>(null);
  const [scaffoldingDocs, setScaffoldingDocs] = useState(false);
  const [generatingDocs, setGeneratingDocs] = useState(false);
  const [showAddDbtProject, setShowAddDbtProject] = useState(false);
  const [showAddSelector, setShowAddSelector] = useState(false);
  const [showPostProcessingRules, setShowPostProcessingRules] = useState(false);
  const [showAddExposure, setShowAddExposure] = useState(false);
  const [showAddSemanticModel, setShowAddSemanticModel] = useState(false);
  const [showAddSource, setShowAddSource] = useState(false);
  // Column-lineage modal — opened from the drawer's action row. Holds
  // the focal model so the modal is standalone and can outlive the
  // drawer (users often want to keep the modal open while switching
  // models in the drawer isn't a supported flow yet).
  const [columnLineageFor, setColumnLineageFor] = useState<Model | null>(null);
  const [freshness, setFreshness] = useState<Awaited<ReturnType<typeof projectsApi.getDbtSourceFreshness>> | null>(null);
  const [runningModified, setRunningModified] = useState(false);
  // A Dagster project can orchestrate multiple dbt projects (e.g. a
  // shared warehouse repo + a domain-specific one). We fetch them all
  // up front so the header can offer a picker.
  const [dbtProjects, setDbtProjects] = useState<Awaited<ReturnType<typeof projectsApi.listDbtProjects>>['projects']>([]);
  const [selectedDbtPath, setSelectedDbtPath] = useState<string>('');
  // Query preview modal state — populated by clicking "Preview data"
  // in the drawer. Runs `dbt show --select <name> --limit N`.
  const [previewOf, setPreviewOf] = useState<Model | null>(null);
  const [previewData, setPreviewData] = useState<Awaited<ReturnType<typeof projectsApi.previewDbtModel>> | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // Cost data — parsed from run_results.json's adapter_response.
  const [cost, setCost] = useState<Awaited<ReturnType<typeof projectsApi.getDbtCost>> | null>(null);

  // Cached by [project, dbt path] so switching back to this tab (Radix
  // Tabs.Content unmounts inactive tabs) shows the last-known model list
  // instantly instead of a blank "populating" state every single time --
  // this used to be plain useState, which starts fresh (and re-fetches
  // from scratch) on every remount. staleTime keeps quick back-and-forth
  // navigation from re-hitting the backend at all; a background refetch
  // still keeps it current past that window.
  const {
    data,
    isLoading: loading,
    error: queryError,
    refetch,
  } = useQuery({
    queryKey: ['dbt-models', currentProject?.id, selectedDbtPath],
    queryFn: () => projectsApi.listDbtModels(currentProject!.id, selectedDbtPath || undefined),
    enabled: !!currentProject,
    staleTime: 30_000,
  });
  const error = queryError
    ? (queryError as any)?.response?.data?.detail || (queryError as any)?.message || String(queryError)
    : null;
  const refresh = useCallback(async () => { await refetch(); }, [refetch]);
  const { run, running: runningModels, output: runOutput } = useDbtRuns(data?.dbt_project_relative_path, refresh);
  // Also after a run started somewhere else: on the map, by a schedule's page or an agent.
  useEffect(() => {
    const again = () => void refresh();
    window.addEventListener(RUN_ENDED_EVENT, again);
    return () => window.removeEventListener(RUN_ENDED_EVENT, again);
  }, [refresh]);

  const everyDbt = useDbtProjects(currentProject?.id, dbtProjects);
  const lastPicked = `designer:dbt-project:${currentProject?.id}`;
  const pickDbt = (relativePath: string) => {
    setSelectedDbtPath(relativePath);
    setSelectedUniqueId(null);
    try { localStorage.setItem(lastPicked, relativePath); } catch { /* only forgets which one was open */ }
  };

  // Populate the path picker's default once, from the first successful
  // fetch (mirrors what the old inline refresh() did after each call).
  useEffect(() => {
    if (data?.dbt_project_relative_path && !selectedDbtPath) {
      setSelectedDbtPath(data.dbt_project_relative_path);
    }
  }, [data, selectedDbtPath]);

  // Enumerate dbt projects up-front so the header picker knows all
  // options (even if only one, we still show it as a chip so users
  // understand the surface handles multiple).
  useEffect(() => {
    if (!currentProject) return;
    let cancelled = false;
    projectsApi.listDbtProjects(currentProject.id).then((r) => {
      if (cancelled) return;
      setDbtProjects(r.projects);
      let last: string | null = null;
      try { last = localStorage.getItem(lastPicked); } catch { /* the first one, then */ }
      if (r.projects.some((p) => p.relative_path === last)) setSelectedDbtPath(last!);
      else if (r.projects.length > 0 && !selectedDbtPath) setSelectedDbtPath(r.projects[0].relative_path);
    }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProject?.id]);

  // Fetch column-level lineage lazily — it's only needed when the
  // drawer is open. Reuses one fetch across every model the user
  // clicks so switching between models is instant.
  useEffect(() => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    let cancelled = false;
    const dbtPath = data.dbt_project_relative_path;
    projectsApi.getDbtColumnLineage(currentProject.id, dbtPath).then((r) => {
      if (!cancelled) setLineage(r);
    }).catch(() => {});
    projectsApi.getDbtSourceFreshness(currentProject.id, dbtPath).then((r) => {
      if (!cancelled) setFreshness(r);
    }).catch(() => {});
    projectsApi.getDbtCost(currentProject.id, dbtPath).then((r) => {
      if (!cancelled) setCost(r);
    }).catch(() => {});
    projectsApi.getDbtDocs(currentProject.id, dbtPath).then((r) => {
      if (!cancelled) setDocs(r);
    }).catch(() => {});
    projectsApi.getDbtSelectors(currentProject.id, dbtPath).then((r) => {
      if (!cancelled) setSelectors(r);
    }).catch(() => {});
    projectsApi.getDbtExposures(currentProject.id, dbtPath).then((r) => {
      if (!cancelled) setExposures(r);
    }).catch(() => {});
    projectsApi.getDbtSemanticModels(currentProject.id, dbtPath).then((r) => {
      if (!cancelled) setSemanticModels(r);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [currentProject?.id, data?.dbt_project_relative_path]);

  // "Scaffold docs" — bootstraps models/overview.md from the manifest
  // when the user lands on an empty Docs tab. Safe to click even when
  // an overview already exists (backend leaves it alone).
  const formatEndpointError = (e: any, action: string): string => `${action}: ${e?.response?.data?.detail || e?.message || e}`;

  const scaffoldDocs = async () => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    setScaffoldingDocs(true);
    try {
      const r = await projectsApi.scaffoldDbtDocs(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path,
        generate_blocks: true,
      });
      if (r.overview_written) notify.success(`Wrote ${r.overview_written}`);
      else if (r.already_existed) notify.info('overview.md already exists — left it alone');
      if (r.blocks_written) notify.success(`Wrote ${r.blocks_written} with per-model doc blocks`);
      // Refresh the docs view so the new content shows immediately.
      const dbtPath = data.dbt_project_relative_path;
      const d = await projectsApi.getDbtDocs(currentProject.id, dbtPath);
      setDocs(d);
    } catch (e: any) {
      notify.error(formatEndpointError(e, 'Scaffold failed'));
    } finally {
      setScaffoldingDocs(false);
    }
  };

  // "Run dbt docs generate" — populates target/catalog.json from the
  // warehouse, which enriches Column types / row counts / byte sizes.
  const generateDocsFromDbt = async () => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    setGeneratingDocs(true);
    try {
      const r = await projectsApi.generateDbtDocs(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path,
      });
      if (r.success) notify.success('Column types and sizes are up to date.');
      else notify.problem((r.stdout || r.stderr || '').slice(-1500) || 'dbt gave no reason.', { title: 'dbt couldn’t read the column types' });
      // Refresh models so the new catalog data lights up column types etc.
      refresh();
    } catch (e: any) {
      notify.error(formatEndpointError(e, 'Docs generate failed'));
    } finally {
      setGeneratingDocs(false);
    }
  };

  // Creating/deleting a dbt model changes the asset graph, but this panel only re-reads the dbt project.
  // Re-run asset discovery (dg re-parses the dbt project and refreshes its staged copy) and reload, so the
  // Assets tab matches -- otherwise a deleted model stayed in the graph (and could still be materialized).
  const syncAssetGraph = async () => {
    if (!currentProject || isCloudProject) return;
    try {
      await projectsApi.regenerateAssets(currentProject.id, false);
      await loadProject(currentProject.id, { silent: true });
    } catch {
      notify.warning('The dbt change was saved, but the asset graph could not be refreshed yet. Reopen the Assets tab to retry.');
    }
  };

  // Common delete helper — surfaces a confirm + refreshes on success.
  // Small wrapper so per-kind handlers stay readable.
  const guardedDelete = async (
    what: string,
    doIt: () => Promise<void>,
    onSuccess?: () => void,
  ) => {
    if (!(await confirmDialog(`Remove ${what}? This changes the project's files.`, { title: 'Remove', destructive: true, confirmLabel: 'Remove' }))) return;
    try {
      await doIt();
      notify.success(`Removed ${what}`);
      onSuccess?.();
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      notify.error(detail || e?.message || `Failed to remove ${what}.`);
    }
  };

  const handleDeleteSelector = (name: string) => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    guardedDelete(`selector "${name}"`, async () => {
      const r = await projectsApi.deleteDbtSelector(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path, name,
      });
      setSelectors(r as any);
    });
  };

  const handleDeleteExposure = (name: string) => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    guardedDelete(`exposure "${name}"`, async () => {
      const r = await projectsApi.deleteDbtExposure(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path, name,
      });
      setExposures(r as any);
    });
  };

  const handleDeleteSemanticModel = (name: string) => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    guardedDelete(`semantic model "${name}"`, async () => {
      const r = await projectsApi.deleteDbtSemanticModel(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path, name,
      });
      setSemanticModels(r as any);
    });
  };

  const handleDeleteSource = (sourceName: string, tableName: string) => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    guardedDelete(`source ${sourceName}.${tableName}`, async () => {
      await projectsApi.deleteDbtSource(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path,
        source_name: sourceName, table_name: tableName,
      });
      // Refresh freshness so the table row disappears.
      const r = await projectsApi.getDbtSourceFreshness(currentProject.id, data.dbt_project_relative_path);
      setFreshness(r);
    });
  };

  const handleDeleteModel = async (m: Model) => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    const what = `model ${m.name} (removes ${m.relative_sql_path ?? 'the sql file'} and strips the schema.yml block)`;

    // Deleting a model something else uses breaks the whole project (dbt can't parse a dangling ref(), and
    // downstream Dagster assets lose their upstream) -- find who depends on it and say so before deleting.
    let dbtDependents: string[] = [];
    try {
      const r = await projectsApi.dbtModelDependents(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path,
        model_unique_id: m.unique_id,
      });
      dbtDependents = r.dependents.map((d) => `${d.name}${d.kind === 'exposure' ? ' (exposure)' : ''}`);
    } catch {
      // can't tell -- the server also refuses without force, so we still find out below
    }
    const assetDependents = downstreamAssetLabels(currentProject, m.name).filter((n) => !dbtDependents.includes(n));
    const dependents = [...dbtDependents, ...assetDependents];

    const ok = await confirmDialog(
      dependents.length > 0
        ? `"${m.name}" is used by ${dependents.length} other item${dependents.length === 1 ? '' : 's'}: ${summarizeNames(dependents)}.\n\nDeleting it will break ${dependents.length === 1 ? 'that' : 'those'} until you fix or remove ${dependents.length === 1 ? 'it' : 'them'}, and the project may fail to load.\n\nThis removes ${m.relative_sql_path ?? 'the sql file'} and strips the schema.yml block.`
        : `Remove ${what}? This edits the yaml on disk.`,
      { title: dependents.length > 0 ? 'Delete a model other things depend on?' : 'Delete model', destructive: true },
    );
    if (!ok) return;
    try {
      await projectsApi.deleteDbtModel(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path,
        model_unique_id: m.unique_id,
        force: dependents.length > 0,
      });
      notify.success(`Removed ${what}`);
      // Clear drawer if it was pointing at this model.
      if (selectedUniqueId === m.unique_id) setSelectedUniqueId(null);
      refresh();
      void syncAssetGraph();
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      notify.error((typeof detail === 'string' ? detail : detail?.message) || e?.message || `Failed to remove ${what}.`);
    }
  };

  // Delete a test by unique_id — backend removes it from schema.yml
  // (generic tests) or deletes the file under tests/ (singular tests).
  // Refresh the models list so the drawer reflects reality.
  const handleDeleteTest = async (testUniqueId: string) => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    if (!(await confirmDialog("Remove this test? This changes the project's files.", { title: 'Remove test', destructive: true, confirmLabel: 'Remove' }))) return;
    try {
      const r = await projectsApi.deleteDbtTest(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path,
        test_unique_id: testUniqueId,
      });
      notify.success(r.detail || 'Test removed.');
      refresh();
      void syncAssetGraph();
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      notify.error(detail || e?.message || 'Failed to remove test.');
    }
  };

  // dbt says which models the selector picks; they run like any others.
  const runSelector = async (name: string) => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    setRunningSelector(name);
    try {
      const ids = await projectsApi.dbtSelectorPicks(currentProject.id, { dbt_relative_path: data.dbt_project_relative_path, selector: name });
      const picked = data.models.filter((m) => ids.includes(m.unique_id));
      if (picked.length) await run(picked, `“${name}”`);
      else notify.info(`“${name}” doesn’t pick any model right now.`);
    } catch (e) {
      notify.problem(e, { title: `“${name}” didn’t run` });
    } finally {
      setRunningSelector(null);
    }
  };

  const runPreview = async (model: Model) => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    setPreviewOf(model);
    setPreviewData(null);
    setPreviewLoading(true);
    try {
      const r = await projectsApi.previewDbtModel(currentProject.id, {
        dbt_relative_path: data.dbt_project_relative_path,
        model_name: model.name,
        limit: 100,
      });
      setPreviewData(r);
    } catch (e: any) {
      setPreviewData({
        success: false,
        columns: [], dtypes: {}, data: [], row_count: 0, compiled_sql: null,
        error: e?.response?.data?.detail || e?.message || String(e),
        duration_ms: 0,
      });
    } finally {
      setPreviewLoading(false);
    }
  };
  // Look up per-model cost data by unique_id — used in the drawer.
  const costByUid = useMemo(() => {
    const m = new Map<string, Awaited<ReturnType<typeof projectsApi.getDbtCost>>['per_model'][number]>();
    for (const c of cost?.per_model ?? []) m.set(c.unique_id, c);
    return m;
  }, [cost]);

  // The models whose SQL changed since the last commit.
  const runModified = async () => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    setRunningModified(true);
    try {
      const st = await projectsApi.projectGitStatus(currentProject.id, data.dbt_project_relative_path);
      if (!st.is_git_repo) { notify.info('This dbt project isn’t in git, so there is no telling what changed.'); return; }
      const names = new Set([...st.modified, ...st.untracked, ...st.staged].flatMap((f) => f.match(/(?:^|\/)(?:models|snapshots|seeds)\/(?:.*\/)?([^/]+)\.(?:sql|csv)$/i)?.[1] ?? []));
      const changed = data.models.filter((m) => names.has(m.name));
      if (changed.length) await run(changed, changed.length === 1 ? changed[0].name : `${changed.length} changed models`);
      else notify.info('No model changed since the last commit.');
    } catch (e) {
      notify.problem(e, { title: 'The changed models didn’t run' });
    } finally {
      setRunningModified(false);
    }
  };

  const putOnMap = async () => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    setPuttingOnMap(true);
    try {
      await projectsApi.putDbtOnMap(currentProject.id, data.dbt_project_relative_path);
      await syncAssetGraph();
      await refresh();
      notify.success('Your models are on the map.');
    } catch (e) {
      notify.problem(e, { title: 'The models aren’t on the map yet' });
    } finally {
      setPuttingOnMap(false);
    }
  };

  const checkFreshness = async () => {
    if (!currentProject || !data?.dbt_project_relative_path) return;
    setCheckingFreshness(true);
    try {
      await projectsApi.checkDbtFreshness(currentProject.id, data.dbt_project_relative_path);
      setFreshness(await projectsApi.getDbtSourceFreshness(currentProject.id, data.dbt_project_relative_path));
    } catch (e) {
      notify.problem(e, { title: 'The sources couldn’t be checked' });
    } finally {
      setCheckingFreshness(false);
    }
  };

  const filtered = useMemo(() => {
    if (!data) return [] as Model[];
    const q = search.trim().toLowerCase();
    const those = data.models.filter(MODEL_FILTERS.find((f) => f.id === modelFilter)!.has);
    if (!q) return those;
    return those.filter((m) =>
      m.name.toLowerCase().includes(q) ||
      m.unique_id.toLowerCase().includes(q) ||
      (m.description || '').toLowerCase().includes(q) ||
      (m.materialization || '').toLowerCase().includes(q) ||
      m.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [data, search, modelFilter]);

  const selected = useMemo(() => data?.models.find((m) => m.unique_id === selectedUniqueId) || null, [data, selectedUniqueId]);

  const runOne = (model: Model) => run([model]);
  const around = useMemo(() => ({ before: data?.made_by, after: data?.used_by, exposures: exposures?.exposures }), [data, exposures]);

  if (!currentProject) {
    return <div className="p-8 text-center text-sm text-gray-500">Open a project first.</div>;
  }

  const c = counts(data?.models ?? []);
  // Files outside the project: a repository is changed with pull requests, and the code editor only opens what is in the project.
  const shown = dbtProjects.find((p) => p.relative_path === data?.dbt_project_relative_path);
  const inRepo = !isCloudProject && !!shown?.is_remote_git;
  const readOnly = isCloudProject || inRepo;
  const openFile = inRepo || shown?.elsewhere ? undefined : onOpenFile;
  const getLatest = async () => {
    setGettingLatest(true);
    try {
      await projectsApi.getLatestDbt(currentProject.id, shown!.relative_path);
      await syncAssetGraph();
      setDbtProjects((await projectsApi.listDbtProjects(currentProject.id)).projects);
      await refresh();
      notify.success('This is the latest version.');
    } catch (e) {
      notify.problem(e, { title: 'The latest version couldn’t be fetched' });
    } finally {
      setGettingLatest(false);
    }
  };
  // Otherwise they run with dbt alone: no history, no schedule, no alert.
  const offMap = !isCloudProject && !!data?.models.length && data.models.every((m) => !m.asset_key);
  const runnable = filtered.filter(runsAlone);
  const q = search.trim().toLowerCase();
  const elsewhere = q ? everyDbt.filter((p) => p.relative_path !== selectedDbtPath).map((p) => ({ p, hits: (p.models ?? []).filter((m) => m.name.toLowerCase().includes(q)) })).filter((e) => e.hits.length) : [];

  const more = MORE.find((t) => t.v === view);

  return (
    <div className="h-full overflow-y-auto bg-gray-50">
      {data && view === 'models' && data.dbt_project_relative_path && (
        <AiAssistantPanel
          subtitle="Ask about your models, or what needs a look."
          suggestions={isCloudProject ? [
            'Why did model X last fail?',
            "What's the status of my last run?",
            'Which models have no tests?',
            "What's undocumented?",
          ] : [
            'Which models have no tests?',
            "What's undocumented?",
            'Any expensive models to worry about?',
            'What should I add tests for next?',
          ]}
          fetchInsights={() => projectsApi.pageInsights(currentProject.id, 'dbt') as any}
          ask={(q, h) => projectsApi.pageAsk(currentProject.id, 'dbt', { question: q, history: h }).then(r => ({ answer: r.answer, toolsUsed: r.tools_used }))}
          onOpenRef={(name) => {
            const m = data.models.find((x) => x.name === name || x.unique_id.endsWith('.' + name));
            if (m) setSelectedUniqueId(m.unique_id);
          }}
          refIcon={Layers}
        />
      )}

      {dbtProjects.length > 1 && (
        <DbtProjectCards projects={everyDbt} picked={selectedDbtPath} onPick={pickDbt} onAdd={isCloudProject ? undefined : () => setShowAddDbtProject(true)} />
      )}

      {/* Slim header ribbon — matches the asset graph: no giant title
          (the sidebar tells you the page), just the multi-dbt-project
          picker (when applicable) and the action buttons. */}
      <div className="flex-shrink-0 bg-white border-b border-gray-200 px-4 py-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {dbtProjects.length > 1 ? null : data?.project_name ? (
            <span className="text-xs font-mono text-gray-500 truncate" title={data.project_name}>
              {data.project_name}
            </span>
          ) : null}
          {!isCloudProject && dbtProjects.length < 2 && (
            <button
              onClick={() => setShowAddDbtProject(true)}
              className="inline-flex items-center gap-1 px-2 py-1 text-xs text-gray-600 border border-gray-200 rounded hover:bg-gray-50"
              title="Bring in another dbt project, or start a new one"
            >
              <Plus className="w-3 h-3" /> Add dbt project
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          {/* On cloud projects we leave the write buttons visible but
              inert -- users still see the surface but can't fire
              actions that would 500 on the local venv. */}
          {inRepo ? (
            <button onClick={getLatest} disabled={gettingLatest} title="Copies the dbt project from its repository again"
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50">
              {gettingLatest ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />} {gettingLatest ? 'Getting it…' : 'Get the latest'}
            </button>
          ) : (<>
          <button
            onClick={runModified}
            disabled={runningModified || isCloudProject}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
            title={isCloudProject ? "Not available on Dagster+ (read-only)" : "Runs the models whose SQL changed since the last commit"}
          >
            {runningModified ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            Run what changed
          </button>
          <button
            onClick={() => setShowGitCommit(true)}
            disabled={isCloudProject}
            title={isCloudProject ? "Not available on Dagster+ (read-only)" : undefined}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <GitCommit className="w-4 h-4" /> Commit
          </button>
          </>)}
          <button
            onClick={() => setShowAddModel(true)}
            disabled={isCloudProject}
            title={isCloudProject ? "Not available on Dagster+ (read-only)" : undefined}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-white rounded-md hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <FileCode className="w-4 h-4" /> New model
          </button>
        </div>
      </div>

      {/* Full-tab bar — sits on its own row under the header, styled like
          the Automation panel's tabs (blue underline for active). Gives
          each dbt sub-surface real presence instead of a tiny pill. */}
      <div className="bg-white border-b border-gray-200 px-8">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            {([
              { v: 'models',    label: 'Models',    icon: Layers },
              { v: 'lineage',   label: 'Lineage',   icon: Network },
              { v: 'tests',     label: 'Tests',     icon: TestTube2 },
            ] as const).map(({ v, label, icon: Icon }) => (
              <button
                key={v}
                onClick={() => setView(v)}
                className={`inline-flex items-center gap-1.5 px-4 py-3 text-sm font-medium border-b-2 -mb-px transition-colors ${
                  view === v
                    ? 'text-blue-600 border-blue-600'
                    : 'text-gray-600 border-transparent hover:text-gray-900'
                }`}
              >
                <Icon className="w-4 h-4" />
                {label}
              </button>
            ))}
            {/* Read from the dbt project's files, which a Dagster+ deployment doesn't show us. */}
            {!isCloudProject && (
              <DropdownMenu.Root>
                <DropdownMenu.Trigger className={`inline-flex items-center gap-1.5 px-4 py-3 text-sm font-medium border-b-2 -mb-px transition-colors ${more ? 'text-blue-600 border-blue-600' : 'text-gray-600 border-transparent hover:text-gray-900'}`}>
                  {more?.label ?? 'More'} <ChevronDown className="w-4 h-4" />
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content align="start" sideOffset={4} className="z-[80] w-[340px] rounded-md border border-gray-200 bg-white p-1 shadow-lg">
                    {MORE.map(({ v, label, about, icon: Icon }) => (
                      <DropdownMenu.Item key={v} onSelect={() => setView(v)} className={MENU_ITEM}>
                        <Icon className={`mt-0.5 h-4 w-4 flex-shrink-0 ${view === v ? 'text-blue-600' : 'text-gray-500'}`} />
                        <span><span className="block text-sm text-gray-900">{label}</span><span className="block text-xs text-gray-500">{about}</span></span>
                      </DropdownMenu.Item>
                    ))}
                    <DropdownMenu.Separator className="my-1 h-px bg-gray-200" />
                    <DropdownMenu.Item onSelect={() => setShowPostProcessingRules(true)} className={MENU_ITEM}>
                      <Tags className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-500" />
                      <span><span className="block text-sm text-gray-900">Rules for many steps…</span><span className="block text-xs text-gray-500">Give many at once a group, an owner or tags</span></span>
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            )}
          </div>
          {/* Lens control -- only relevant on the Lineage tab. Lives in
              this toolbar (not floating over the canvas) to match the
              main Asset Graph's dropdown placement. */}
          {view === 'lineage' && (
            <div className="flex items-center gap-2 pb-2">
              <select
                value={dbtLens}
                onChange={(e) => setDbtLens(e.target.value as Lens)}
                className="text-xs px-2 py-1 border border-gray-300 rounded bg-white"
                title="What the mark on a box shows"
              >
                {LENS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>
          )}
        </div>
      </div>

      {loading && !data && (
        <div className="p-8 text-center text-sm text-gray-500 flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin" /> Reading your dbt project…
        </div>
      )}
      {error && (
        <div className="mx-8 mt-4 p-3 bg-rose-50 border border-rose-200 rounded text-sm text-rose-800">
          {error}
        </div>
      )}
      {/* No dbt projects at all — friendlier than an empty table.
          Cloud projects that have no dbt-kinded assets get a
          different, less-scary message since "scaffold a model"
          doesn't apply to a read-only remote deployment. */}
      {data && !data.dbt_project_relative_path && isCloudProject && (
        <div className="mx-8 mt-6 p-8 bg-white border border-dashed border-gray-300 rounded-lg text-center">
          <FileCode className="w-8 h-8 text-gray-300 mx-auto mb-3" />
          <p className="text-sm text-gray-700 font-medium">No dbt models in this deployment</p>
          <p className="text-xs text-gray-500 mt-1">
            They show here once a code location in it has a dbt project.
          </p>
        </div>
      )}
      {data && !data.dbt_project_relative_path && !isCloudProject && (
        <div className="mx-8 mt-6 p-8 bg-white border border-dashed border-gray-300 rounded-lg text-center">
          <FileCode className="w-8 h-8 text-gray-300 mx-auto mb-3" />
          <p className="text-sm text-gray-700 font-medium">No dbt project here yet</p>
          <p className="text-xs text-gray-500 mt-1 mb-3">
            Bring in one you have, or start a new one.
          </p>
          <button
            onClick={() => setShowAddDbtProject(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-white rounded-md hover:bg-accent"
          >
            <Plus className="w-4 h-4" /> Add dbt project
          </button>
        </div>
      )}
      {inRepo && (
        <div className="mx-8 mt-4 flex items-start gap-2 rounded-lg border border-gray-200 bg-white px-4 py-3 text-sm text-gray-700">
          <GitBranch className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-500" />
          {shown?.copied === false
            ? <p>This dbt project lives in a repository of its own, and Dagster hasn’t copied it here yet. Get the latest to see its models.</p>
            : <p>This dbt project lives in a repository of its own. New models, and changes to ones made with steps, go there as a pull request. They show up here once it is merged and you get the latest.</p>}
        </div>
      )}
      {offMap && (
        <div className="mx-8 mt-4 flex items-center gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
          <MapIcon className="h-5 w-5 flex-shrink-0 text-blue-600" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-gray-900">These models aren’t on your map yet</p>
            <p className="text-xs text-gray-600">They run with dbt alone. On the map they get a schedule, a history and alerts, like the rest of your project.</p>
          </div>
          <button type="button" onClick={putOnMap} disabled={puttingOnMap} className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:bg-accent disabled:opacity-50">
            {puttingOnMap && <Loader2 className="h-4 w-4 animate-spin" />} {puttingOnMap ? 'Setting it up…' : 'Put them on the map'}
          </button>
        </div>
      )}
      {data && view === 'models' && (
        <>
          {/* KPI cards */}
          <div className="px-8 py-6 grid grid-cols-2 md:grid-cols-4 gap-4">
            <Kpi label="Models" value={c.models} hint={c.besides ? `and ${c.besides}` : undefined} icon={Layers} tone="neutral" />
            <Kpi label="Described" value={c.described} hint={`of ${c.models}`} icon={Book} tone={c.described === c.models ? 'success' : 'warning'} />
            <Kpi label="With tests" value={c.tested} hint={`of ${c.models}`} icon={TestTube2} tone="neutral" />
            {data.runs_known !== false && <Kpi label="Worked last time" value={c.worked} hint={c.lastRun} icon={CheckCircle2} tone={c.failed ? 'warning' : c.worked ? 'success' : 'neutral'} />}
          </div>

          {/* Cost summary — shown when at least one run has surfaced
              adapter_response numbers. Empty projects skip the strip. */}
          {cost && (cost.total_bytes > 0 || cost.total_usd > 0) && (
            <div className="px-8 pb-3">
              <div className="p-3 bg-white border border-gray-200 rounded-lg flex items-center gap-4 text-xs">
                <DollarSign className="w-4 h-4 text-emerald-600" />
                <div>
                  <div className="text-gray-900 font-medium">
                    ~${cost.total_usd.toFixed(4)} across {cost.per_model.length} model{cost.per_model.length === 1 ? '' : 's'}
                    <span className="text-gray-500 font-normal ml-2">
                      · {formatBytes(cost.total_bytes)} scanned · {cost.total_rows.toLocaleString()} rows processed
                    </span>
                  </div>
                  <div className="text-[10px] text-gray-500 mt-0.5">{cost.pricing_note}</div>
                </div>
              </div>
            </div>
          )}

          {/* Search + table. Drawer is now a fixed-position overlay
              rendered once at the bottom of the panel, so the table
              stays full-width. */}
          <div className="px-8 pb-8">
            <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2 top-1/2 -translate-y-1/2" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search models…"
                    aria-label="Search models"
                    className="w-full pl-7 pr-2 py-1 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
                <div className="flex items-center gap-0.5 rounded bg-gray-100 p-0.5" role="group" aria-label="Which models">
                  {MODEL_FILTERS.map((f) => {
                    const n = data.models.filter(f.has).length;
                    return (
                      <button key={f.id} type="button" aria-pressed={modelFilter === f.id} onClick={() => setModelFilter(f.id)} className={`whitespace-nowrap rounded px-2 py-1 text-xs ${modelFilter === f.id ? 'bg-white font-medium text-gray-900 shadow-sm' : 'text-gray-600'}`}>
                        {f.label} <span className="text-gray-500">{n}</span>
                      </button>
                    );
                  })}
                </div>
                {!readOnly && filtered.length > 0 && ['no-description', 'no-tests'].includes(modelFilter) && (
                  <button type="button" onClick={() => setDescribing({ models: filtered, ask: true })} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50">
                    <Sparkles className="h-3.5 w-3.5 text-violet-600" /> {modelFilter === 'no-tests' ? 'Suggest tests' : 'Write them with AI'}
                  </button>
                )}
                {!isCloudProject && runnable.length > 1 && (
                  <button type="button" onClick={() => run(runnable, runnable.length === data.models.filter(runsAlone).length ? 'the dbt project' : undefined)} disabled={runningModels.size > 0} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">
                    {runningModels.size > 1 ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} {runnable.length === data.models.filter(runsAlone).length ? 'Run all' : `Run these ${runnable.length}`}
                  </button>
                )}
              </div>
              {elsewhere.length > 0 && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-gray-100 px-4 py-2 text-xs text-gray-600">
                  {elsewhere.map(({ p, hits }) => (
                    <button key={p.relative_path} type="button" onClick={() => pickDbt(p.relative_path)} className="text-blue-600 hover:underline">
                      {hits.length === 1 ? hits[0].name : `${hits.length} more`} in {p.name}
                    </button>
                  ))}
                </div>
              )}
              {filtered.length === 0 ? (
                <div className="p-8 text-center">
                  <FileCode className="w-8 h-8 text-gray-300 mx-auto mb-3" />
                  <p className="text-sm text-gray-600 mb-3">
                    {data.models.length === 0
                      ? "This dbt project has no models yet."
                      : search.trim() ? 'No model matches.' : modelFilter === 'failed' ? 'Nothing failed.' : modelFilter === 'no-tests' ? 'Every model has a test.' : 'Everything is described.'}
                  </p>
                  {data.models.length === 0 && (
                    <button
                      onClick={() => setShowAddModel(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-white rounded-md hover:bg-accent"
                    >
                      <FileCode className="w-4 h-4" /> Create your first model
                    </button>
                  )}
                </div>
              ) : (
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 border-b border-gray-100">
                    <tr>
                      <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Model</th>
                      <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Built as</th>
                      <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Tests</th>
                      {data.runs_known !== false && <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Last run</th>}
                      <th className="text-right px-4 py-2 text-xs font-medium text-gray-700">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((m) => (
                      <tr
                        key={m.unique_id}
                        className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/50 cursor-pointer ${
                          selectedUniqueId === m.unique_id ? 'bg-blue-50/40' : ''
                        }`}
                        onClick={(e) => {
                          const t = e.target as HTMLElement;
                          if (t.closest('button')) return;
                          setSelectedUniqueId(m.unique_id);
                        }}
                      >
                        <td className="px-4 py-2.5">
                          <div className="text-gray-900 font-medium">{m.name}</div>
                          <div className="text-[11px] text-gray-500 truncate max-w-[280px]" title={m.description ?? ''}>
                            {m.description?.replace(/\s+/g, ' ') || <span className="text-gray-400">No description</span>}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          <span className="text-gray-700">{builtAs(m)}</span>
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          {m.tests.length > 0 ? (
                            <TestCount tests={m.tests_detail} n={m.tests.length} />
                          ) : (
                            <span className="text-gray-400">None</span>
                          )}
                        </td>
                        {data.runs_known !== false && <td className="px-4 py-2.5">
                          {runsAlone(m) ? <LastRunPill status={m.last_run_status} durationMs={m.last_run_duration_ms} at={m.last_run_at} message={m.last_run_message} /> : <span className="text-xs text-gray-500">Runs inside others</span>}
                        </td>}
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1">
                            <button
                              onClick={() => runOne(m)}
                              disabled={runningModels.has(m.unique_id) || !runsAlone(m)}
                              className="inline-flex items-center gap-1 px-2 py-1 text-xs bg-primary text-primary-foreground rounded hover:bg-accent disabled:opacity-40"
                              title={runsAlone(m) ? `Run ${m.name} and its tests` : 'This is part of the models that read it, so it runs with them'}
                            >
                              {runningModels.has(m.unique_id) ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                              {runningModels.has(m.unique_id) ? 'Running…' : 'Run'}
                            </button>
                            {m.relative_sql_path && openFile && (
                              <button
                                onClick={() => openFile(`${data.dbt_project_relative_path}/${m.relative_sql_path!}`)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-xs text-gray-700 hover:bg-gray-100 rounded"
                                title="Open the SQL"
                                aria-label={`Open the SQL of ${m.name}`}
                              >
                                <FileText className="w-3 h-3" />
                              </button>
                            )}
                            {!readOnly && (
                              <button
                                onClick={() => handleDeleteModel(m)}
                                className="p-1 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded"
                                title="Delete this model"
                                aria-label={`Delete ${m.name}`}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

          </div>
        </>
      )}

      {/* Lineage view — full-bleed DAG, styled like the asset graph.
          No card / no subheader; the DbtPanel header already labels
          the surface. Clicking a node opens the shared detail drawer
          (rendered once at the bottom of the panel). */}
      {data && view === 'lineage' && data.dbt_project_relative_path && (
        <div className="relative bg-white" style={{ height: 'calc(100vh - 154px)' }}>
          <DbtLineageView
            models={data.models}
            around={around}
            onAssetClick={onOpenAsset}
            onModelClick={(uid) => setSelectedUniqueId(uid)}
            selectedUniqueId={selectedUniqueId}
            lens={dbtLens}
          />
        </div>
      )}

      {/* Tests view — cross-model list of every test with status,
          filters, and delete. Global "+ Add test" button opens the
          dialog scoped to a picked model. */}
      {data && view === 'tests' && (
        <TestsView
          data={data}
          // Cloud is read-only: pass undefined handlers so the Tests
          // view drops the write-side controls entirely.
          onAdd={isCloudProject ? undefined : (model) => setAddTestFor({ model })}
          onDelete={readOnly ? undefined : handleDeleteTest}
          onOpenModel={(uid) => setSelectedUniqueId(uid)}
          search={testSearch} setSearch={setTestSearch}
          statusFilter={testStatusFilter} setStatusFilter={setTestStatusFilter}
          kindFilter={testKindFilter} setKindFilter={setTestKindFilter}
        />
      )}

      {/* Docs view — renders overview.md + every {% docs %} block found
          in the dbt project. Bare-bones markdown to keep the surface
          predictable; users open the underlying files if they want the
          full editor. */}
      {data && view === 'docs' && (
        <div className="px-8 py-6 space-y-4">
          {/* Docs action strip — bootstrap overview from manifest, run
              `dbt docs generate` to refresh catalog.json. Both are safe
              to re-run. */}
          <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 flex items-center gap-3 flex-wrap">
            <div className="flex-1 min-w-0">
              <p className="text-sm text-gray-700">What your dbt project is about, for people who read its tables.</p>
            </div>
            <button
              onClick={scaffoldDocs}
              disabled={scaffoldingDocs}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50"
              title="Writes a page that lists every model with its description. One you already have stays as it is."
            >
              {scaffoldingDocs ? <Loader2 className="w-4 h-4 animate-spin" /> : <Book className="w-4 h-4" />}
              Write an overview
            </button>
            <button
              onClick={generateDocsFromDbt}
              disabled={generatingDocs}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium bg-primary text-primary-foreground rounded-md disabled:opacity-50"
              title="Asks your database for the type of every column and the size of every table (dbt docs generate)"
            >
              {generatingDocs ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              Read column types
            </button>
          </div>

          {docs?.overview_markdown ? (
            <div className="bg-white border border-gray-200 rounded-lg p-6">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
                  <Book className="w-4 h-4 text-gray-500" /> Project overview
                </h2>
                {docs.overview_relative_path && openFile && (
                  <button
                    onClick={() => openFile(`${docs.dbt_project_relative_path}/${docs.overview_relative_path}`)}
                    className="text-[11px] text-gray-500 hover:text-gray-800 font-mono"
                  >
                    {docs.overview_relative_path}
                  </button>
                )}
              </div>
              <SimpleMarkdown text={docs.overview_markdown} />
            </div>
          ) : (
            <div className="bg-white border border-dashed border-gray-300 rounded-lg p-8 text-center">
              <Book className="w-8 h-8 text-gray-300 mx-auto mb-3" />
              <p className="text-sm text-gray-700 font-medium">No overview yet</p>
              <p className="text-xs text-gray-500 mt-1 mb-3">
                Start with a list of every model and its description, then make it yours.
              </p>
              <button
                onClick={scaffoldDocs}
                disabled={scaffoldingDocs}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded disabled:opacity-50"
              >
                {scaffoldingDocs ? <Loader2 className="w-4 h-4 animate-spin" /> : <Book className="w-4 h-4" />}
                Write an overview
              </button>
            </div>
          )}

          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
                <FileText className="w-4 h-4 text-gray-500" /> Texts used in many places
              </h2>
              <span className="text-xs text-gray-500">{docs?.blocks.length ?? 0}</span>
            </div>
            {!docs || docs.blocks.length === 0 ? (
              <div className="p-8 text-center text-xs text-gray-500">
                No <code className="bg-gray-100 px-1 rounded">{'{% docs %}'}</code> blocks found.
                Add reusable descriptions in a .md file and reference them from schema.yml
                with <code className="bg-gray-100 px-1 rounded">{`{{ doc('block_name') }}`}</code>.
              </div>
            ) : (
              <ul className="divide-y divide-gray-100">
                {docs.blocks.map((b) => (
                  <li key={`${b.relative_path}::${b.name}`} className="px-4 py-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-gray-900">{b.name}</span>
                      <button
                        disabled={!openFile}
                        onClick={() => openFile?.(`${docs.dbt_project_relative_path}/${b.relative_path}`)}
                        className="text-[10px] text-gray-500 hover:text-gray-800 font-mono"
                      >
                        {b.relative_path}
                      </button>
                    </div>
                    <div className="mt-1">
                      <SimpleMarkdown text={b.content} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Selectors — saved `--select` recipes from selectors.yml.
          One-click run with dbt build --selector <name>. */}
      {data && view === 'selectors' && (
        <div className="px-8 py-6">
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
                  <Filter className="w-4 h-4 text-gray-500" /> Saved selections
                </h2>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Sets of models you run together.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-gray-500">{selectors?.selectors.length ?? 0}</span>
                <button
                  onClick={() => setShowAddSelector(true)}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-primary text-primary-foreground rounded"
                >
                  <Plus className="w-3 h-3" /> Add selection
                </button>
              </div>
            </div>
            {!selectors || selectors.selectors.length === 0 ? (
              <div className="p-8 text-center text-xs text-gray-500 space-y-3">
                <p>
                  None yet. Save a set of models, such as everything for the morning report, and run it with one click.
                </p>
                <button
                  onClick={() => setShowAddSelector(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded"
                >
                  <Plus className="w-4 h-4" /> Add a selection
                </button>
              </div>
            ) : (
              <ul className="divide-y divide-gray-100">
                {selectors.selectors.map((s) => (
                  <li key={s.name} className="px-4 py-3 flex items-start gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-baseline gap-2">
                        <span className="text-sm font-semibold text-gray-900">{s.name}</span>
                        {s.default && (
                          <span className="text-xs text-gray-500">Used when none is named</span>
                        )}
                      </div>
                      {s.description && (
                        <p className="text-xs text-gray-700 mt-1">{s.description}</p>
                      )}
                      <p className="mt-0.5 text-xs text-gray-500">{selectorWords(s.definition)}</p>
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      <button
                        onClick={() => runSelector(s.name)}
                        disabled={runningSelector === s.name}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-primary text-primary-foreground rounded disabled:opacity-40"
                      >
                        {runningSelector === s.name ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                        {runningSelector === s.name ? 'Running…' : 'Run'}
                      </button>
                      <button
                        onClick={() => handleDeleteSelector(s.name)}
                        className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded"
                        title="Remove this selection"
                        aria-label={`Remove ${s.name}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Exposures — declared downstream consumers (dashboards, ML
          models, notebooks). Read straight from manifest.json. */}
      {data && view === 'exposures' && (
        <div className="px-8 py-6">
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
                  <Share2 className="w-4 h-4 text-gray-500" /> Used by
                </h2>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Dashboards, notebooks and apps that read your models. dbt calls them exposures.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-gray-500">{exposures?.exposures.length ?? 0}</span>
                <button
                  onClick={() => setShowAddExposure(true)}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-primary text-primary-foreground rounded"
                >
                  <Plus className="w-3 h-3" /> Add
                </button>
              </div>
            </div>
            {!exposures || exposures.exposures.length === 0 ? (
              <div className="p-8 text-center text-xs text-gray-500 space-y-3">
                <p>
                  None yet. Add a dashboard, notebook or app that reads your models, and the lineage shows what a change would reach.
                </p>
                <button
                  onClick={() => setShowAddExposure(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded"
                >
                  <Plus className="w-4 h-4" /> Add the first one
                </button>
              </div>
            ) : (
              <ul className="divide-y divide-gray-100">
                {exposures.exposures.map((e) => (
                  <li key={e.unique_id} className="px-4 py-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-baseline gap-2">
                          <span className="text-sm font-semibold text-gray-900">{e.name}</span>
                          {e.type && (
                            <span className="px-1.5 py-0.5 text-[10px] rounded bg-indigo-50 border border-indigo-200 text-indigo-700 font-mono">
                              {e.type}
                            </span>
                          )}
                          {e.maturity && (
                            <span className="text-[10px] text-gray-500">· {e.maturity}</span>
                          )}
                        </div>
                        {e.description && (
                          <p className="text-xs text-gray-700 mt-1">{e.description}</p>
                        )}
                        {(e.owner_name || e.owner_email) && (
                          <p className="text-[11px] text-gray-500 mt-1">
                            Owner: {e.owner_name}{e.owner_email && ` <${e.owner_email}>`}
                          </p>
                        )}
                        {e.depends_on_nodes.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-2">
                            {e.depends_on_nodes.slice(0, 8).map((d) => (
                              <span key={d} className="px-1.5 py-0.5 text-[10px] rounded bg-blue-50 border border-blue-200 text-blue-700 font-mono">
                                {d.replace(/^(model|source|seed)\./, '')}
                              </span>
                            ))}
                            {e.depends_on_nodes.length > 8 && (
                              <span className="text-[10px] text-gray-500 self-center">+{e.depends_on_nodes.length - 8}</span>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        {e.url && (
                          <a
                            href={e.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
                          >
                            <ExternalLink className="w-3 h-3" /> Open
                          </a>
                        )}
                        <button
                          onClick={() => handleDeleteExposure(e.name)}
                          className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded"
                          title="Remove"
                          aria-label={`Remove ${e.name}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Semantic Models — dbt's semantic layer (MetricFlow): entities,
          dimensions, and measures layered on top of a model. List reads
          straight from manifest.json, same as Exposures above. Add/delete
          go through AddDbtSemanticModelDialog -> models/semantic_models.yml,
          mirroring the Exposures write path. */}
      {data && view === 'semantic-models' && (
        <div className="px-8 py-6">
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
                  <Sigma className="w-4 h-4 text-purple-500" /> Metrics
                </h2>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  What can be counted in a model, and by what. dbt calls these semantic models.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-gray-500">{semanticModels?.semantic_models.length ?? 0}</span>
                <button
                  onClick={() => setShowAddSemanticModel(true)}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-primary text-primary-foreground rounded"
                >
                  <Plus className="w-3 h-3" /> Add semantic model
                </button>
              </div>
            </div>
            {!semanticModels || semanticModels.semantic_models.length === 0 ? (
              <div className="p-8 text-center text-xs text-gray-500 space-y-2">
                <p>None yet. They let other tools ask for “revenue by month” without writing SQL.</p>
                <button
                  onClick={() => setShowAddSemanticModel(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-primary text-primary-foreground rounded"
                >
                  <Plus className="w-4 h-4" /> Add the first one
                </button>
              </div>
            ) : (
              <ul className="divide-y divide-gray-100">
                {semanticModels.semantic_models.map((s) => (
                  <li key={s.unique_id} className="px-4 py-3">
                    <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-sm font-semibold text-gray-900">{s.name}</span>
                      {s.model && (
                        <span className="text-[11px] text-gray-500 font-mono">on {s.model}</span>
                      )}
                    </div>
                    {s.description && (
                      <p className="text-xs text-gray-700 mt-1">{s.description}</p>
                    )}
                    <div className="flex flex-wrap gap-x-6 gap-y-2 mt-2">
                      {s.entities.length > 0 && (
                        <div>
                          <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wide mb-1">Entities</div>
                          <div className="flex flex-wrap gap-1">
                            {s.entities.map((e) => (
                              <span
                                key={e.name}
                                title={e.description ?? undefined}
                                className="px-1.5 py-0.5 text-[10px] rounded bg-indigo-50 border border-indigo-200 text-indigo-700 font-mono"
                              >
                                {e.name}{e.type ? ` (${e.type})` : ''}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                      {s.dimensions.length > 0 && (
                        <div>
                          <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wide mb-1">Dimensions</div>
                          <div className="flex flex-wrap gap-1">
                            {s.dimensions.map((d) => (
                              <span
                                key={d.name}
                                title={d.description ?? undefined}
                                className="px-1.5 py-0.5 text-[10px] rounded bg-blue-50 border border-blue-200 text-blue-700 font-mono"
                              >
                                {d.name}{d.type ? ` (${d.type})` : ''}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                      {s.measures.length > 0 && (
                        <div>
                          <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wide mb-1">Measures</div>
                          <div className="flex flex-wrap gap-1">
                            {s.measures.map((m) => (
                              <span
                                key={m.name}
                                title={m.description ?? undefined}
                                className="px-1.5 py-0.5 text-[10px] rounded bg-emerald-50 border border-emerald-200 text-emerald-700 font-mono"
                              >
                                {m.name}{m.agg ? ` (${m.agg})` : ''}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                    </div>
                    <button
                      onClick={() => handleDeleteSemanticModel(s.name)}
                      className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded flex-shrink-0"
                      title="Remove this semantic model from semantic_models.yml"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Freshness view — flat table of every source with declared
          freshness config + last-run status. Empty when the user
          hasn't run `dbt source freshness` yet. */}
      {data && view === 'freshness' && (
        <div className="px-8 py-6">
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-gray-900">Source freshness</h2>
              <div className="flex items-center gap-2">
                <span className="text-xs text-gray-500">{freshness?.sources.length ?? 0} {freshness?.sources.length === 1 ? 'source' : 'sources'}</span>
                {freshness?.sources.some((x) => x.max_loaded_at_field_pass || x.max_loaded_at_field_error) && (
                  <button type="button" onClick={checkFreshness} disabled={checkingFreshness} className="inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">
                    {checkingFreshness ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />} {checkingFreshness ? 'Checking…' : 'Check now'}
                  </button>
                )}
                <button
                  onClick={() => setShowAddSource(true)}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-primary text-primary-foreground rounded"
                >
                  <Plus className="w-3 h-3" /> Add source
                </button>
              </div>
            </div>
            {!freshness || freshness.sources.length === 0 ? (
              <div className="p-8 text-center space-y-3">
                <Clock className="w-8 h-8 text-gray-300 mx-auto mb-1" />
                <p className="text-sm text-gray-600">This dbt project has no sources yet.</p>
                <p className="text-xs text-gray-500">
                  A source is a table something else fills. Add one to be told when its data gets old.
                </p>
                <button
                  onClick={() => setShowAddSource(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded"
                >
                  <Plus className="w-4 h-4" /> Add a source
                </button>
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead className="bg-gray-50 border-b border-gray-100">
                  <tr>
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Source</th>
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Schema</th>
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">How its age is read</th>
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Late</th>
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Newest data</th>
                    <th className="text-left px-4 py-2 text-xs font-medium text-gray-700">Status</th>
                    <th className="w-8" />
                  </tr>
                </thead>
                <tbody>
                  {freshness.sources.map((s) => (
                    <tr key={s.unique_id} className="border-b border-gray-50 last:border-0 hover:bg-gray-50/50">
                      <td className="px-4 py-2.5 font-mono text-gray-900">{s.source_name}.{s.table_name}</td>
                      <td className="px-4 py-2.5 text-xs font-mono text-gray-700">{s.schema ?? '—'}</td>
                      <td className="px-4 py-2.5 text-xs font-mono text-gray-700">{s.loaded_at_field ?? <span className="font-sans text-gray-400">Not set</span>}</td>
                      <td className="px-4 py-2.5 text-xs">
                        {lateAfter(s.max_loaded_at_field_pass, s.max_loaded_at_field_error)}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-gray-700">
                        {s.last_loaded_at ? (
                          <>
                            <div>{new Date(s.last_loaded_at).toLocaleString()}</div>
                            {s.max_age_seconds != null && (
                              <div className="text-[10px] text-gray-500">{formatDuration(s.max_age_seconds)} ago</div>
                            )}
                          </>
                        ) : (
                          <span className="text-gray-400">Not known</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <FreshnessPill status={s.last_run_status} />
                      </td>
                      <td className="px-2 py-2.5">
                        <button
                          onClick={() => handleDeleteSource(s.source_name, s.table_name)}
                          className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded"
                          title="Remove this source"
                          aria-label={`Remove ${s.source_name}.${s.table_name}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {describing && data?.dbt_project_relative_path && (
        <DbtDescribeDialog projectId={currentProject.id} dbtPath={data.dbt_project_relative_path} models={describing.models} ask={describing.ask}
          onClose={() => setDescribing(null)} onSaved={() => { void refresh(); void syncAssetGraph(); }} />
      )}
      <AddDbtModelDialog
        open={showAddModel}
        onOpenChange={setShowAddModel}
        projectId={currentProject.id}
        dbtPath={data?.dbt_project_relative_path ?? undefined}
        onCreated={async (sqlPath) => {
          openFile?.(sqlPath);
          await refresh();
          void syncAssetGraph();
        }}
        onStepsSaved={() => void refresh()}
      />
      {diffFor && data?.dbt_project_relative_path && (
        <SqlDiffDialog
          open={!!diffFor}
          onOpenChange={(o) => !o && setDiffFor(null)}
          projectId={currentProject.id}
          dbtRelativePath={data.dbt_project_relative_path}
          relativeSqlPath={diffFor.path}
          title={diffFor.name}
        />
      )}

      {/* Query result preview modal — dbt show compiles + executes. */}
      {previewOf && (
        <PreviewModal
          model={previewOf}
          preview={previewData}
          loading={previewLoading}
          onClose={() => { setPreviewOf(null); setPreviewData(null); }}
          onRerun={() => runPreview(previewOf)}
        />
      )}
      <GitCommitDialog
        open={showGitCommit}
        onOpenChange={setShowGitCommit}
        projectId={currentProject.id}
        subpath={data?.dbt_project_relative_path}
        defaultMessage="Update dbt models"
      />

      {/* Shared model detail drawer — fixed overlay, works across
          Models / Lineage / Docs / Selectors / etc. Rendered once so
          the aesthetic stays consistent and the drawer never fights
          for space with the underlying view. */}
      {selected && data?.dbt_project_relative_path && (
        <ModelDetail
          model={selected}
          dbtRelativePath={data.dbt_project_relative_path}
          runOutput={runOutput?.uids.includes(selected.unique_id) ? runOutput : null}
          around={around}
          onOpenAsset={onOpenAsset}
          onDescribe={readOnly ? undefined : (ask) => setDescribing({ models: [selected], ask })}
          lineage={lineage}
          cost={costByUid.get(selected.unique_id) ?? null}
          onOpenFile={openFile}
          onEditSteps={isCloudProject || !selected.made_with_steps ? undefined : () => { setSelectedUniqueId(null); openDbtSteps({ dbtPath: data.dbt_project_relative_path, model: selected.unique_id, onSaved: () => void refresh() }); }}
          onClose={() => setSelectedUniqueId(null)}
          onRun={() => runOne(selected)}
          onDiff={
            selected.relative_sql_path
              && !inRepo ? () => setDiffFor({ path: selected.relative_sql_path!, name: selected.name })
              : undefined
          }
          onPreview={isCloudProject ? undefined : () => runPreview(selected)}
          onColumnLineage={() => setColumnLineageFor(selected)}
          onAddTest={readOnly ? undefined : () => setAddTestFor({ model: selected })}
          onDeleteTest={readOnly ? undefined : (uid) => handleDeleteTest(uid)}
          running={runningModels.has(selected.unique_id)}
        />
      )}

      {/* Visual column-to-column lineage modal — opens from the drawer's
          "Column lineage" button. Standalone so users can keep it open
          while comparing models. */}
      {columnLineageFor && data?.dbt_project_relative_path && (
        <DbtColumnLineageOverlay
          projectId={currentProject.id}
          dbtRelativePath={data.dbt_project_relative_path}
          modelUniqueId={columnLineageFor.unique_id}
          modelName={columnLineageFor.name}
          onClose={() => setColumnLineageFor(null)}
          onFocalChange={(uid) => {
            // Refocus on a neighboring model without closing the modal —
            // user clicked one of the upstream/downstream cards.
            const m = data.models.find((x) => x.unique_id === uid);
            if (m) {
              setColumnLineageFor(m);
            } else {
              // Not a model in this project (probably a source) — close
              // the overlay so the user isn't stranded on a dead node.
              notify.info('That node isn\'t a model in this project — closing lineage view.');
              setColumnLineageFor(null);
            }
          }}
          onOpenModel={(uid) => {
            // "Open in drawer" — switch the drawer to this model and
            // close the lineage overlay. Same click target that the
            // model row uses.
            setSelectedUniqueId(uid);
            setColumnLineageFor(null);
          }}
        />
      )}

      {/* Add dbt project — clone a repo or scaffold a fresh dbt_project.yml.
          After success we refresh the project list so the picker shows
          the new one. */}
      <AddDbtProjectDialog
        open={showAddDbtProject}
        onOpenChange={setShowAddDbtProject}
        projectId={currentProject.id}
        onAdded={async (relativePath) => {
          // Re-fetch the dbt project list so the picker updates.
          try {
            const r = await projectsApi.listDbtProjects(currentProject.id);
            setDbtProjects(r.projects);
            pickDbt(relativePath);
          } catch {}
        }}
      />

      {/* Project-wide, not dbt-specific -- no dbt_project_relative_path
          gating, unlike the dialogs below. */}
      <PostProcessingRulesDialog
        open={showPostProcessingRules}
        onOpenChange={setShowPostProcessingRules}
      />

      {/* Add selector / exposure / source — writes to selectors.yml,
          models/exposures.yml, models/sources.yml respectively.
          Refresh the relevant lists on save so the UI updates. */}
      {data?.dbt_project_relative_path && (
        <>
          <AddDbtSelectorDialog
            open={showAddSelector}
            onOpenChange={setShowAddSelector}
            projectId={currentProject.id}
            dbtRelativePath={data.dbt_project_relative_path}
            onSaved={async () => {
              try {
                const r = await projectsApi.getDbtSelectors(currentProject.id, data.dbt_project_relative_path);
                setSelectors(r);
              } catch {}
            }}
          />
          <AddDbtExposureDialog
            open={showAddExposure}
            onOpenChange={setShowAddExposure}
            projectId={currentProject.id}
            dbtRelativePath={data.dbt_project_relative_path}
            onSaved={async () => {
              try {
                const r = await projectsApi.getDbtExposures(currentProject.id, data.dbt_project_relative_path);
                setExposures(r);
              } catch {}
            }}
          />
          <AddDbtSemanticModelDialog
            open={showAddSemanticModel}
            onOpenChange={setShowAddSemanticModel}
            projectId={currentProject.id}
            dbtRelativePath={data.dbt_project_relative_path}
            onSaved={async () => {
              try {
                const r = await projectsApi.getDbtSemanticModels(currentProject.id, data.dbt_project_relative_path);
                setSemanticModels(r);
              } catch {}
            }}
          />
          <AddDbtSourceDialog
            open={showAddSource}
            onOpenChange={setShowAddSource}
            projectId={currentProject.id}
            dbtRelativePath={data.dbt_project_relative_path}
            onSaved={async () => {
              // Sources don't have a direct list refresh — the freshness
              // endpoint is what drives the view. Refetch it.
              try {
                const r = await projectsApi.getDbtSourceFreshness(currentProject.id, data.dbt_project_relative_path);
                setFreshness(r);
              } catch {}
            }}
          />
          {addTestFor && (
            <AddDbtTestDialog
              open={!!addTestFor}
              onOpenChange={(o) => { if (!o) setAddTestFor(null); }}
              projectId={currentProject.id}
              dbtRelativePath={data.dbt_project_relative_path}
              modelUniqueId={addTestFor.model.unique_id}
              modelName={addTestFor.model.name}
              columns={Object.keys(addTestFor.model.columns ?? {})}
              defaultColumn={addTestFor.column ?? null}
              onSaved={() => { void refresh(); void syncAssetGraph(); }}
            />
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tests view — cross-model list. All tests in one place, filterable by
// status + kind + free-text search. Groups by model with counts + a
// per-model "+ Add test" button. Rows are clickable to jump into the
// Models drawer.
// ---------------------------------------------------------------------------

function TestsView({
  data, onAdd, onDelete, onOpenModel,
  search, setSearch,
  statusFilter, setStatusFilter,
  kindFilter, setKindFilter,
}: {
  data: NonNullable<Awaited<ReturnType<typeof projectsApi.listDbtModels>>>;
  // undefined -> read-only mode (Dagster+); hides the Add / Delete
  // controls entirely rather than showing them disabled.
  onAdd?: (model: Model) => void;
  onDelete?: (testUniqueId: string) => void;
  onOpenModel: (uid: string) => void;
  search: string; setSearch: (v: string) => void;
  statusFilter: 'all' | TestGroup; setStatusFilter: (v: 'all' | TestGroup) => void;
  kindFilter: string; setKindFilter: (v: string) => void;
}) {
  const all = data.models.flatMap((m) =>
    (m.tests_detail ?? []).map((t) => ({ model: m, test: t })),
  );
  const kinds = Array.from(new Set(all.map((r) => r.test.test_kind))).sort();
  const q = search.trim().toLowerCase();
  const filtered = all.filter(({ model, test }) => {
    if (statusFilter !== 'all' && testGroup(test.last_run_status) !== statusFilter) return false;
    if (kindFilter !== 'all' && test.test_kind !== kindFilter) return false;
    if (q) {
      const hay = `${model.name} ${test.test_kind} ${test.target_column ?? ''} ${test.unique_id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  // Aggregate stats for the header
  const total = all.length;
  const inGroup = (g: TestGroup) => all.filter((r) => testGroup(r.test.last_run_status) === g).length;
  const groups = TEST_GROUPS.map((g) => ({ ...g, n: inGroup(g.id) })).filter((g) => g.n > 0 || g.id === 'pass' || g.id === 'fail');

  // Group by model for the render
  const byModel = new Map<string, { model: Model; tests: typeof filtered[number]['test'][] }>();
  for (const { model, test } of filtered) {
    const entry = byModel.get(model.unique_id) ?? { model, tests: [] };
    entry.tests.push(test);
    byModel.set(model.unique_id, entry);
  }

  return (
    <div className="px-8 py-6 space-y-4">
      {/* KPI band */}
      <div className="flex flex-wrap gap-4 [&>*]:min-w-[150px] [&>*]:flex-1">
        <TestKpi label="Tests" value={total} tone="neutral" />
        {groups.map((g) => <TestKpi key={g.id} label={g.label} value={g.n} tone={g.id === 'pass' ? 'success' : (g.id === 'fail' || g.id === 'broken') && g.n ? 'warning' : g.id === 'warn' ? 'caution' : 'neutral'} />)}
      </div>

      {/* Filter row */}
      <div className="bg-white border border-gray-200 rounded-lg px-3 py-2 flex items-center gap-2 flex-wrap">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2 top-1/2 -translate-y-1/2" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by model, column, kind…"
            className="w-full pl-7 pr-2 py-1.5 text-xs border border-gray-300 rounded" />
        </div>
        <div className="flex items-center gap-0.5 bg-gray-100 rounded p-0.5">
          {[{ id: 'all' as const, label: 'All' }, ...groups].map((s) => (
            <button key={s.id} type="button" aria-pressed={statusFilter === s.id} onClick={() => setStatusFilter(s.id)}
              className={`px-2 py-1 text-[11px] rounded ${statusFilter === s.id ? 'bg-white text-gray-900 shadow-sm font-medium' : 'text-gray-600'}`}>
              {s.label}
            </button>
          ))}
        </div>
        <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value)}
          className="px-2 py-1 text-xs border border-gray-300 rounded bg-white">
          <option value="all">All kinds</option>
          {kinds.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        <span className="text-[11px] text-gray-500 ml-auto">{filtered.length} / {total}</span>
      </div>

      {/* Grouped list */}
      {byModel.size === 0 ? (
        <div className="bg-white border border-dashed border-gray-300 rounded-lg p-8 text-center">
          <TestTube2 className="w-8 h-8 text-gray-300 mx-auto mb-3" />
          <p className="text-sm text-gray-700 font-medium">
            {total === 0 ? "This dbt project has no tests yet." : "No test matches."}
          </p>
          {total === 0 && (
            <p className="text-xs text-gray-500 mt-1">
              Open a model and choose “Suggest” or “Add test”.
            </p>
          )}
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          {Array.from(byModel.values()).map(({ model, tests }) => {
            const modelFailing = tests.filter((t) => ['fail', 'broken'].includes(testGroup(t.last_run_status))).length;
            return (
              <div key={model.unique_id} className="border-b border-gray-100 last:border-0">
                <div className="px-4 py-2.5 bg-gray-50/50 flex items-center gap-2 border-b border-gray-100">
                  <button
                    onClick={() => onOpenModel(model.unique_id)}
                    className="text-sm font-semibold text-gray-900 hover:text-blue-600"
                  >
                    {model.name}
                  </button>
                  <span className="text-[10px] text-gray-500">· {tests.length} test{tests.length === 1 ? '' : 's'}</span>
                  {modelFailing > 0 && (
                    <span className="text-[10px] text-rose-700 font-medium">{modelFailing} to look at</span>
                  )}
                  {onAdd && (
                    <button
                      onClick={() => onAdd(model)}
                      className="ml-auto inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-700 hover:text-emerald-900"
                    >
                      <Plus className="w-3 h-3" /> Add test
                    </button>
                  )}
                </div>
                <ul className="divide-y divide-gray-50">
                  {tests.map((t) => (
                    <li key={t.unique_id} className="px-4 py-1.5 flex items-center gap-2 text-xs group">
                      <TestStatusIcon status={t.last_run_status} />
                      <span className="text-gray-800">
                        {testAbout(t.test_kind, t.target_column, t.name)}
                      </span>
                      {t.last_run_failures != null && t.last_run_failures > 0 && (
                        <span className="text-[10px] text-rose-700 font-medium">{t.last_run_failures} {t.last_run_failures === 1 ? 'row' : 'rows'}</span>
                      )}
                      <span className="text-[10px] text-gray-500 ml-auto">
                        {testWord(t.last_run_status)}
                        {t.duration_ms != null && ` · ${(t.duration_ms / 1000).toFixed(1)}s`}
                      </span>
                      {onDelete && (
                        <button
                          onClick={() => onDelete(t.unique_id)}
                          className="opacity-0 group-hover:opacity-100 p-0.5 text-gray-400 hover:text-rose-600"
                          title="Remove test"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function TestKpi({ label, value, hint, tone }: { label: string; value: number; hint?: string; tone: 'neutral' | 'success' | 'warning' | 'caution' }) {
  const cls = {
    caution: 'text-amber-600 bg-amber-50',
    neutral: 'text-gray-500 bg-gray-100',
    success: 'text-emerald-600 bg-emerald-50',
    warning: 'text-rose-600 bg-rose-50',
  }[tone];
  return (
    <div className="bg-white border border-gray-200 rounded-lg p-3 flex items-start gap-3">
      <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${cls}`}>
        <TestTube2 className="w-4 h-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[10px] text-gray-500 uppercase tracking-wider font-medium">{label}</div>
        <div className="flex items-baseline gap-1.5">
          <div className="text-xl font-semibold text-gray-900 tabular-nums">{value.toLocaleString()}</div>
          {hint && <div className="text-[11px] text-gray-500">{hint}</div>}
        </div>
      </div>
    </div>
  );
}

function TestStatusIcon({ status }: { status: string | null }) {
  const c = classifyStatus(status);
  const Icon = c === 'success' ? CheckCircle2 : c === 'failure' ? XCircle : c === 'warning' ? AlertTriangle : c === 'skipped' ? Clock : TestTube2;
  const tone = c === 'success' ? 'text-emerald-500' : c === 'failure' ? 'text-rose-500' : c === 'warning' ? 'text-amber-500' : c === 'skipped' ? 'text-slate-400' : 'text-gray-300';
  return <Icon className={`w-3.5 h-3.5 flex-shrink-0 ${tone}`} />;
}

/** How long ago, in the fewest words. */
function ago(at: number): string {
  const s = Math.max(0, Date.now() / 1000 - at);
  return s < 60 ? 'just now' : `${formatDuration(Math.round(s))} ago`;
}
const builtAs = (m: Model) => (m.resource_type === 'seed' ? 'Seed file' : m.resource_type === 'snapshot' ? 'Snapshot' : HOW[m.materialization ?? ''] ?? m.materialization ?? 'Model');

function TestCount({ tests, n }: { tests: Model['tests_detail']; n: number }) {
  const bad = (tests ?? []).filter((t) => ['fail', 'broken'].includes(testGroup(t.last_run_status))).length, warn = (tests ?? []).filter((t) => testGroup(t.last_run_status) === 'warn').length;
  const Icon = bad ? XCircle : warn ? AlertTriangle : TestTube2;
  return <span className={`inline-flex items-center gap-1 ${bad ? 'text-rose-700' : warn ? 'text-amber-700' : 'text-gray-700'}`}><Icon className="h-3 w-3" /> {bad ? `${bad} of ${n} didn’t pass` : warn ? `${warn} of ${n} with a warning` : n}</span>;
}

function Names({ title, names, onOpen }: { title: string; names: Array<{ name: string; assetKey?: string }>; onOpen?: (assetKey: string) => void }) {
  return (
    <section>
      <h4 className="mb-1 text-[10px] uppercase tracking-wider text-gray-500">{title}</h4>
      <div className="flex flex-wrap gap-1">
        {names.map((n) => (n.assetKey && onOpen
          ? <button key={n.name} type="button" onClick={() => onOpen(n.assetKey!)} className="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-xs text-blue-700 hover:bg-gray-50">{n.name}</button>
          : <span key={n.name} className="rounded border border-gray-200 bg-gray-50 px-1.5 py-0.5 text-xs text-gray-700">{n.name}</span>))}
      </div>
    </section>
  );
}

function LastRunPill({ status, durationMs, at, message }: { status: string | null; durationMs: number | null; at?: number | null; message?: string | null }) {
  if (!status) {
    return <span className="text-xs text-gray-500">Not run yet</span>;
  }
  const c = classifyStatus(status);
  const ok = c === 'success';
  const fail = c === 'failure';
  const skip = c === 'skipped';
  const Icon = ok ? CheckCircle2 : fail ? XCircle : AlertTriangle;
  const tone = ok ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : fail ? 'bg-rose-50 text-rose-700 border-rose-200'
    : skip ? 'bg-gray-100 text-gray-700 border-gray-200'
    : 'bg-amber-50 text-amber-700 border-amber-200';
  return (
    <span className="inline-flex items-center gap-1.5"><span title={message ?? undefined} className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded border ${tone}`}>
      <Icon className="w-3 h-3" />
      {runWord(status)}
      {durationMs != null && <span className="text-[10px] opacity-70">· {(durationMs / 1000).toFixed(1)}s</span>}
    </span>{at ? <span className="text-xs text-gray-500" title={new Date(at * 1000).toLocaleString()}>{ago(at)}</span> : null}</span>
  );
}

function ModelDetail({
  model,
  dbtRelativePath,
  runOutput,
  around,
  onOpenAsset,
  onDescribe,
  lineage,
  cost,
  onEditSteps,
  onOpenFile,
  onClose,
  onRun,
  onDiff,
  onPreview,
  onColumnLineage,
  onAddTest,
  onDeleteTest,
  running,
}: {
  model: Model;
  dbtRelativePath: string;
  runOutput: DbtOutput | null;
  around: { before?: Array<{ asset_key: string; models: string[] }>; after?: Array<{ asset_key: string; models: string[] }> };
  onOpenAsset?: (assetKey: string) => void;
  /** Change its descriptions, with AI writing first or not. */
  onDescribe?: (ask: boolean) => void;
  lineage: Awaited<ReturnType<typeof projectsApi.getDbtColumnLineage>> | null;
  cost: Awaited<ReturnType<typeof projectsApi.getDbtCost>>['per_model'][number] | null;
  onOpenFile?: (path: string) => void;
  onEditSteps?: () => void;
  onClose: () => void;
  onRun: () => void;
  onDiff?: () => void;
  onPreview?: () => void;
  onColumnLineage?: () => void;
  /** Open the AddTest dialog scoped to this model. */
  onAddTest?: () => void;
  /** Remove a specific test by unique_id. */
  onDeleteTest?: (testUniqueId: string) => void;
  running: boolean;
}) {
  const cols = Object.entries(model.columns);
  const reads = model.depends_on_nodes.map((d) => ({ name: d.split('.').slice(d.startsWith('source.') ? -2 : 2).join('.') }));
  const readBy = (around.after ?? []).filter((a) => a.models.includes(model.unique_id)).map((a) => ({ name: a.asset_key, assetKey: a.asset_key }));
  // Column-level edges scoped to this model — group by which output
  // column they feed so users see "col X ← foo.col_a, bar.col_b".
  const incomingByCol = useMemo(() => {
    const map = new Map<string, Array<{ from_unique_id: string; from_column: string; confidence: number }>>();
    for (const e of lineage?.edges ?? []) {
      if (e.to_unique_id !== model.unique_id) continue;
      if (!map.has(e.to_column)) map.set(e.to_column, []);
      map.get(e.to_column)!.push({ from_unique_id: e.from_unique_id, from_column: e.from_column, confidence: e.confidence });
    }
    return map;
  }, [lineage, model.unique_id]);
  const outgoingByCol = useMemo(() => {
    const map = new Map<string, Array<{ to_unique_id: string; to_column: string; confidence: number }>>();
    for (const e of lineage?.edges ?? []) {
      if (e.from_unique_id !== model.unique_id) continue;
      if (!map.has(e.from_column)) map.set(e.from_column, []);
      map.get(e.from_column)!.push({ to_unique_id: e.to_unique_id, to_column: e.to_column, confidence: e.confidence });
    }
    return map;
  }, [lineage, model.unique_id]);
  // Cloud (Dagster+) assets have no schema.yml, so `description` is
  // whatever dagster-dbt auto-generated: "dbt model for: X" followed by
  // the raw .sql file contents. Rendering that as prose markdown reads
  // as a wall of mangled text — detect the generated shape and render
  // the SQL/Jinja body as an actual code block instead.
  const generatedDoc = model.description ? parseGeneratedDbtDescription(model.description) : null;
  // Slide-from-right drawer — matches the IngestionsPanel drawer
  // aesthetic: fixed-position, backdrop, full height, closes on
  // click-outside. Works uniformly from Models view AND the full-bleed
  // Lineage view without special positioning.
  return (
    <div className="fixed inset-0 z-50 flex" onClick={onClose}>
      <CloseOnEsc onClose={onClose} />
      <div className="flex-1 bg-black/30" />
      <div
        className="w-[440px] max-w-full bg-white h-full shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
      <div className="px-4 py-3 border-b border-gray-200 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <FileCode className="w-4 h-4 text-gray-500 flex-shrink-0" />
            <h3 className="text-sm font-semibold text-gray-900 truncate" title={model.name}>
              {model.name}
            </h3>
          </div>
          <div className="text-[11px] text-gray-500 font-mono truncate mt-0.5" title={model.unique_id}>
            {model.unique_id}
          </div>
        </div>
        <button
          onClick={onClose}
          className="p-1 hover:bg-gray-100 rounded"
          aria-label="Close"
        >
          <X className="w-4 h-4 text-gray-500" />
        </button>
      </div>

      <div className="p-4 space-y-4 overflow-y-auto flex-1">
        {/* Actions */}
        <div className="flex flex-wrap gap-2">
          <button
            onClick={onRun}
            disabled={running || !runsAlone(model)}
            title={runsAlone(model) ? undefined : 'This is part of the models that read it, so it runs with them'}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-primary text-primary-foreground rounded disabled:opacity-40"
          >
            {running ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
            {running ? 'Running…' : 'Run'}
          </button>
          {onEditSteps && (
            <button onClick={onEditSteps} className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-200 rounded hover:bg-gray-50">
              <ListOrdered className="w-3 h-3" /> Edit steps
            </button>
          )}
          {model.relative_sql_path && onOpenFile && (
            <button
              onClick={() => onOpenFile(`${dbtRelativePath}/${model.relative_sql_path!}`)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
            >
              <FileText className="w-3 h-3" /> Open SQL
            </button>
          )}
          {onDiff && (
            <button
              onClick={onDiff}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
              title="What changed since the last commit"
            >
              <GitCompare className="w-3 h-3" /> What changed
            </button>
          )}
          {onPreview && (
            <button
              onClick={onPreview}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
              title="Run the SQL and look at the first rows, without saving anything"
            >
              <Eye className="w-3 h-3" /> Preview data
            </button>
          )}
          {onColumnLineage && (
            <button
              onClick={onColumnLineage}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
              title="Where every column comes from"
            >
              <Sparkles className="w-3 h-3" /> Where columns come from
            </button>
          )}
          {model.asset_key && onOpenAsset && (
            <button
              onClick={() => onOpenAsset(model.asset_key!)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
              title="Its history, schedule and data"
            >
              <MapIcon className="w-3 h-3" /> See it on the map
            </button>
          )}
        </div>

        {runsAlone(model) && (model.last_run_status || model.last_run_message) && (
          <section>
            <div className="flex flex-wrap items-center gap-2">
              <LastRunPill status={model.last_run_status} durationMs={model.last_run_duration_ms} at={model.last_run_at} />
              {model.last_run_id && <button type="button" onClick={() => openRun(model.last_run_id!)} className="text-xs text-blue-700 hover:underline">See the run</button>}
            </div>
            {classifyStatus(model.last_run_status) === 'skipped' && <p className="mt-1 text-xs text-gray-600">Something it reads broke first, so it never started.</p>}
            {model.last_run_message && <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-rose-200 bg-rose-50 p-2 text-[11px] text-rose-900">{model.last_run_message}</pre>}
          </section>
        )}

        {/* Description — first-class, rendered markdown. dbt docs live
            here for most users, so treat it like docs, not a caption. */}
        <section>
          <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 flex items-center gap-1">
            <Book className="w-3 h-3" /> What it is
            {onDescribe && !generatedDoc && model.description && (
              <button type="button" onClick={() => onDescribe(false)} className="ml-auto inline-flex items-center gap-1 normal-case tracking-normal text-xs text-blue-700 hover:underline"><Pencil className="h-3 w-3" /> Change</button>
            )}
          </h4>
          {generatedDoc ? (
            <div>
              <div className="flex items-center justify-between mb-1">
                <p className="text-[11px] text-gray-400 italic">
                  Nobody has described this {generatedDoc.kind} yet. This is its SQL.
                </p>
                <button
                  onClick={() => { navigator.clipboard.writeText(generatedDoc.code); notify.success('SQL copied'); }}
                  className="p-1 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded flex-shrink-0"
                  title="Copy SQL"
                >
                  <Copy className="w-3 h-3" />
                </button>
              </div>
              <HighlightedSql code={generatedDoc.code} />
            </div>
          ) : model.description ? (
            <SimpleMarkdown text={model.description} />
          ) : (
            <div>
              <p className="text-xs text-gray-500">Nobody has described it yet.</p>
              {onDescribe && (
                <div className="mt-1.5 flex gap-2">
                  <button type="button" onClick={() => onDescribe(true)} className="inline-flex items-center gap-1 rounded border border-gray-200 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50"><Sparkles className="h-3 w-3 text-violet-600" /> Write it with AI</button>
                  <button type="button" onClick={() => onDescribe(false)} className="inline-flex items-center gap-1 rounded border border-gray-200 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50"><Pencil className="h-3 w-3" /> Write it myself</button>
                </div>
              )}
            </div>
          )}
          {model.tags.length > 0 && (
            <div className="flex flex-wrap gap-1 mt-2">
              {model.tags.map((t) => (
                <span key={t} className="px-1.5 py-0.5 text-[10px] rounded bg-gray-100 text-gray-700 font-mono">
                  #{t}
                </span>
              ))}
            </div>
          )}
        </section>

        {/* Facts — compact key/value grid, no header (facts speak for themselves) */}
        <div className="grid grid-cols-2 gap-2 text-xs border-t border-gray-100 pt-3">
          <Fact label="Built as" value={builtAs(model)} />
          {model.schema && <Fact label="Schema" value={model.schema} mono />}
          {model.row_count != null && <Fact label="Rows" value={model.row_count.toLocaleString()} />}
          {model.bytes_bytes != null && <Fact label="Size" value={formatBytes(model.bytes_bytes)} />}
        </div>

        {/* Cost — only when at least one run has surfaced adapter numbers. */}
        {cost && (cost.bytes_processed || cost.usd_estimate || cost.rows_processed) && (
          <section>
            <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 flex items-center gap-1">
              <DollarSign className="w-3 h-3" /> Cost estimate (last run)
            </h4>
            <div className="grid grid-cols-2 gap-2 text-xs">
              {cost.usd_estimate != null && (
                <Fact label="USD" value={`~$${cost.usd_estimate.toFixed(6)}`} />
              )}
              {cost.bytes_processed != null && (
                <Fact label="Bytes scanned" value={formatBytes(cost.bytes_processed)} />
              )}
              {cost.rows_processed != null && (
                <Fact label="Rows processed" value={cost.rows_processed.toLocaleString()} />
              )}
              {cost.slot_ms != null && (
                <Fact label="Slot time" value={`${(cost.slot_ms / 1000).toFixed(1)}s`} />
              )}
            </div>
          </section>
        )}

        {/* Tests — first-class list of individual tests with pass/fail
            from the last run. + Add test opens the authoring dialog; a
            small × per row lets users remove tests without editing yml. */}
        <section>
          <div className="flex items-center justify-between mb-1">
            <h4 className="text-[10px] uppercase tracking-wider text-gray-500 flex items-center gap-1">
              <TestTube2 className="w-3 h-3" /> Tests ({model.tests_detail?.length ?? 0})
            </h4>
            <div className="flex items-center gap-3">
              {onDescribe && <button type="button" onClick={() => onDescribe(true)} className="inline-flex items-center gap-1 text-xs text-gray-700 hover:underline"><Sparkles className="h-3 w-3 text-violet-600" /> Suggest</button>}
              {onAddTest && <button onClick={() => onAddTest()} className="inline-flex items-center gap-0.5 text-xs text-emerald-700 hover:underline"><Plus className="w-3 h-3" /> Add test</button>}
            </div>
          </div>
          {model.tests_detail && model.tests_detail.length > 0 ? (
            <div className="space-y-1">
              {model.tests_detail.map((t) => (
                <TestRow
                  key={t.unique_id}
                  test={t}
                  onDelete={onDeleteTest ? () => onDeleteTest(t.unique_id) : undefined}
                />
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-gray-500 italic px-1">
              No tests yet. A test tells you when a column is empty, a number appears twice or a value is unexpected.
            </div>
          )}
        </section>

        {reads.length > 0 && <Names title="Made from" names={reads} />}
        {readBy.length > 0 && <Names title="Used by" names={readBy} onOpen={onOpenAsset} />}

        {/* Columns — collapsed by default (can get long for wide tables). */}
        <details className="group">
          <summary className="cursor-pointer text-[10px] uppercase tracking-wider text-gray-500 flex items-center gap-1 hover:text-gray-700 select-none">
            <span className="transition-transform group-open:rotate-90">▸</span>
            Columns ({cols.length})
          </summary>
          <div className="mt-2">
            {cols.length === 0 ? (
              <p className="text-xs text-gray-400 italic">
                Its columns aren’t known yet. “Read column types” under More, Docs asks your database.
              </p>
            ) : (
              <div className="space-y-1.5">
                {cols.slice(0, 30).map(([name, col]) => (
                  <div key={name} className="rounded border border-gray-100 bg-gray-50 p-2">
                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-xs text-gray-900">{name}</span>
                      {col.data_type && (
                        <span className="text-[10px] uppercase text-gray-500">{col.data_type}</span>
                      )}
                      {col.tests?.length > 0 && (
                        <span className="ml-auto inline-flex items-center gap-1 text-[10px] text-emerald-700">
                          <TestTube2 className="w-3 h-3" /> {col.tests.length}
                        </span>
                      )}
                    </div>
                    {col.description && (
                      <p className="text-[11px] text-gray-600 mt-1">{col.description}</p>
                    )}
                  </div>
                ))}
                {cols.length > 30 && (
                  <p className="text-[11px] text-gray-500 italic">
                    +{cols.length - 30} more columns
                  </p>
                )}
              </div>
            )}
          </div>
        </details>

        {/* Column lineage — collapsed by default; power-user detail. */}
        {(incomingByCol.size > 0 || outgoingByCol.size > 0) && (
          <details className="group">
            <summary className="cursor-pointer text-[10px] uppercase tracking-wider text-gray-500 flex items-center gap-1 hover:text-gray-700 select-none">
              <span className="transition-transform group-open:rotate-90">▸</span>
              Column lineage
            </summary>
            <div className="mt-2 space-y-2">
              {incomingByCol.size > 0 && (
                <div>
                  <div className="text-[10px] text-gray-500 mb-1">Incoming — reads from</div>
                  <div className="space-y-1">
                    {Array.from(incomingByCol.entries()).slice(0, 12).map(([col, srcs]) => (
                      <div key={col} className="text-[11px] flex items-start gap-1.5">
                        <span className="font-mono text-gray-900 flex-shrink-0">{col}</span>
                        <span className="text-gray-400 flex-shrink-0">←</span>
                        <div className="flex flex-wrap gap-1 min-w-0">
                          {srcs.slice(0, 4).map((s, i) => (
                            <span
                              key={i}
                              className="px-1.5 py-0.5 text-[10px] rounded bg-emerald-50 border border-emerald-200 text-emerald-700 font-mono"
                              style={{ opacity: 0.5 + s.confidence * 0.5 }}
                              title={`Confidence ${Math.round(s.confidence * 100)}%`}
                            >
                              {s.from_unique_id.replace(/^(model|source|seed)\./, '')}.
                              <span className="text-emerald-900">{s.from_column}</span>
                            </span>
                          ))}
                          {srcs.length > 4 && (
                            <span className="text-[10px] text-gray-400 self-center">+{srcs.length - 4}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {outgoingByCol.size > 0 && (
                <div>
                  <div className="text-[10px] text-gray-500 mb-1">Outgoing — read by</div>
                  <div className="space-y-1">
                    {Array.from(outgoingByCol.entries()).slice(0, 12).map(([col, targets]) => (
                      <div key={col} className="text-[11px] flex items-start gap-1.5">
                        <span className="font-mono text-gray-900 flex-shrink-0">{col}</span>
                        <span className="text-gray-400 flex-shrink-0">→</span>
                        <div className="flex flex-wrap gap-1 min-w-0">
                          {targets.slice(0, 4).map((t, i) => (
                            <span
                              key={i}
                              className="px-1.5 py-0.5 text-[10px] rounded bg-blue-50 border border-blue-200 text-blue-700 font-mono"
                              style={{ opacity: 0.5 + t.confidence * 0.5 }}
                              title={`Confidence ${Math.round(t.confidence * 100)}%`}
                            >
                              {t.to_unique_id.replace(/^(model|source|seed)\./, '')}.
                              <span className="text-blue-900">{t.to_column}</span>
                            </span>
                          ))}
                          {targets.length > 4 && (
                            <span className="text-[10px] text-gray-400 self-center">+{targets.length - 4}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <p className="text-[10px] text-gray-400 italic">
                Heuristic lineage — pale chips are lower confidence.
              </p>
            </div>
          </details>
        )}

        {/* Run output */}
        {runOutput && (
          <section>
            <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">
              What dbt said
            </h4>
            <pre className={`text-[11px] font-mono p-2 rounded max-h-64 overflow-auto whitespace-pre-wrap ${
              runOutput.success ? 'bg-emerald-50 border border-emerald-200 text-emerald-900' : 'bg-rose-50 border border-rose-200 text-rose-900'
            }`}>
              {(runOutput.stdout || runOutput.stderr || '(no output)').slice(-4000)}
            </pre>
          </section>
        )}
      </div>
      </div>
    </div>
  );
}

/**
 * Compact single-line-per-test renderer for the drawer's Tests
 * section. Kind + column on the left, pass/fail pill on the right.
 * The unique_id becomes a tooltip so users can jump to the file if
 * needed.
 */
function TestRow({ test, onDelete }: { test: NonNullable<Model['tests_detail']>[number]; onDelete?: () => void }) {
  const c = classifyStatus(test.last_run_status);
  const ok = c === 'success';
  const fail = c === 'failure';
  const warn = c === 'warning';
  const tone = ok ? 'text-emerald-700' : fail ? 'text-rose-700' : warn ? 'text-amber-700' : c === 'skipped' ? 'text-slate-500' : 'text-gray-400';
  const Icon = ok ? CheckCircle2 : fail ? XCircle : warn ? AlertTriangle : c === 'skipped' ? Clock : TestTube2;
  return (
    <div
      className="group text-[11px] flex items-center gap-1.5 px-2 py-1 border border-gray-100 rounded hover:bg-gray-50"
      title={test.last_run_message || test.unique_id}
    >
      <Icon className={`w-3 h-3 flex-shrink-0 ${tone}`} />
      <span className="text-xs text-gray-800 truncate flex-1">
        {testAbout(test.test_kind, test.target_column, test.name)}
      </span>
      {test.last_run_failures != null && test.last_run_failures > 0 && (
        <span className="text-[10px] text-rose-700 font-medium flex-shrink-0">{test.last_run_failures} {test.last_run_failures === 1 ? 'row' : 'rows'}</span>
      )}
      <span className={`text-[10px] flex-shrink-0 ${tone}`}>
        {testWord(test.last_run_status)}
      </span>
      {onDelete && (
        <button
          onClick={onDelete}
          className="opacity-0 group-hover:opacity-100 p-0.5 text-gray-400 hover:text-rose-600 transition-opacity flex-shrink-0"
          title="Remove test"
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

// dagster-dbt's own auto-generated asset description, e.g.
// "dbt model for: orders_augmented\n\n{{ config(...) }}\nselect ...".
// Only matches that exact shape — a hand-written schema.yml description
// (local projects) or a custom Dagster+ doc never starts this way.
const GENERATED_DBT_DESC_RE = /^dbt (model|seed|snapshot) for:\s*(.+?)\s*\n/;

function parseGeneratedDbtDescription(description: string): { kind: string; target: string; code: string } | null {
  const match = description.match(GENERATED_DBT_DESC_RE);
  if (!match) return null;
  const code = description.slice(match[0].length).replace(/^\n+/, '').replace(/\s+$/, '');
  if (!code.trim()) return null;
  return { kind: match[1], target: match[2], code };
}

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'outer', 'full', 'on', 'and', 'or',
  'not', 'as', 'group', 'by', 'order', 'having', 'union', 'all', 'distinct', 'case', 'when', 'then',
  'else', 'end', 'with', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table',
  'view', 'if', 'is', 'null', 'in', 'between', 'like', 'limit', 'offset', 'asc', 'desc', 'over',
  'partition', 'qualify', 'using', 'cross', 'lateral', 'unnest',
]);

// Jinja delimiters never nest, so a non-greedy match to the next closing
// tag is safe (no catastrophic backtracking risk).
const JINJA_SPLIT_RE = /(\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\{#[\s\S]*?#\})/g;
const SQL_TOKEN_RE = /('(?:[^'\\]|\\.)*'|--[^\n]*|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

function highlightSqlSegment(segment: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let n = 0;
  SQL_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SQL_TOKEN_RE.exec(segment))) {
    if (match.index > lastIndex) nodes.push(segment.slice(lastIndex, match.index));
    const token = match[0];
    if (token.startsWith("'")) {
      nodes.push(<span key={`${keyPrefix}-${n++}`} className="text-emerald-700">{token}</span>);
    } else if (token.startsWith('--')) {
      nodes.push(<span key={`${keyPrefix}-${n++}`} className="text-gray-400 italic">{token}</span>);
    } else if (SQL_KEYWORDS.has(token.toLowerCase())) {
      nodes.push(<span key={`${keyPrefix}-${n++}`} className="text-blue-700 font-semibold">{token}</span>);
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < segment.length) nodes.push(segment.slice(lastIndex));
  return nodes;
}

/** Lightweight SQL + Jinja highlighter for auto-generated dbt descriptions.
 * No new dependency (matches SimpleMarkdown's own hand-rolled approach
 * rather than pulling in a syntax-highlighting library for one code path). */
function HighlightedSql({ code }: { code: string }) {
  const parts = code.split(JINJA_SPLIT_RE);
  const nodes: React.ReactNode[] = [];
  parts.forEach((part, idx) => {
    if (!part) return;
    if (part.startsWith('{{') || part.startsWith('{%') || part.startsWith('{#')) {
      const isComment = part.startsWith('{#');
      const isStatement = part.startsWith('{%');
      nodes.push(
        <span
          key={`j-${idx}`}
          className={
            isComment
              ? 'text-gray-400 italic'
              : isStatement
                ? 'text-purple-700 font-medium bg-purple-50 rounded'
                : 'text-indigo-700 font-medium bg-indigo-50 rounded'
          }
        >
          {part}
        </span>
      );
    } else {
      nodes.push(...highlightSqlSegment(part, `s-${idx}`));
    }
  });
  return (
    <pre className="bg-gray-50 border border-gray-200 rounded p-2.5 text-[11px] font-mono leading-relaxed overflow-x-auto whitespace-pre">
      <code>{nodes}</code>
    </pre>
  );
}


function Kpi({
  label,
  value,
  hint,
  icon: Icon,
  tone,
}: {
  label: string;
  value: number;
  hint?: string;
  icon: any;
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
        <Icon className="w-5 h-5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-gray-500 uppercase tracking-wider font-medium">{label}</div>
        <div className="flex items-baseline gap-1.5 mt-0.5">
          <div className="text-2xl font-semibold text-gray-900 tabular-nums">{value.toLocaleString()}</div>
          {hint && <div className="text-xs text-gray-500">{hint}</div>}
        </div>
      </div>
    </div>
  );
}

function Fact({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[10px] uppercase tracking-wider text-gray-500">{label}</span>
      <span className={`text-gray-800 ${mono ? 'font-mono' : ''} break-all`}>{value}</span>
    </div>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

function PreviewModal({
  model,
  preview,
  loading,
  onClose,
  onRerun,
}: {
  model: Model;
  preview: Awaited<ReturnType<typeof projectsApi.previewDbtModel>> | null;
  loading: boolean;
  onClose: () => void;
  onRerun: () => void;
}) {
  const [tab, setTab] = useState<'data' | 'sql'>('data');
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-6" onClick={onClose}>
      <CloseOnEsc onClose={onClose} />
      <div
        className="bg-white rounded-lg shadow-xl w-[1000px] max-w-full h-[80vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200">
          <div>
            <div className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
              <Eye className="w-4 h-4 text-primary" /> Preview · <span>{model.name}</span>
            </div>
            <div className="text-[11px] text-gray-500 mt-0.5">
              {preview?.success
                ? <>{preview.row_count} rows returned in {(preview.duration_ms / 1000).toFixed(1)}s</>
                : loading
                  ? 'Running dbt show…'
                  : 'Compile + execute against the dev warehouse — read-only.'}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={onRerun}
              className="inline-flex items-center gap-1 px-2 py-1 text-xs text-gray-700 border border-gray-300 rounded hover:bg-gray-50"
            >
              Rerun
            </button>
            <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded" aria-label="Close">
              <X className="w-4 h-4 text-gray-500" />
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="border-b border-gray-100 bg-gray-50 flex items-center px-2 gap-0.5">
          {(['data', 'sql'] as const).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`px-3 py-1.5 text-xs rounded-t ${tab === t ? 'bg-white text-gray-900 border-t border-l border-r border-gray-200 border-b-white -mb-px' : 'text-gray-600 hover:text-gray-800'}`}
            >
              {t === 'data' ? 'Data' : 'Compiled SQL'}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-auto">
          {loading && (
            <div className="h-full flex items-center justify-center text-sm text-gray-500 gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Running dbt show…
            </div>
          )}
          {!loading && preview && !preview.success && (
            <div className="p-4">
              <div className="p-3 bg-rose-50 border border-rose-200 rounded text-xs font-mono text-rose-900 whitespace-pre-wrap max-h-full overflow-auto">
                {preview.error || 'Unknown error'}
              </div>
            </div>
          )}
          {!loading && preview && preview.success && tab === 'data' && (
            preview.columns.length === 0 ? (
              <div className="p-8 text-center text-sm text-gray-500">
                Query returned no columns. Check the model's SQL.
              </div>
            ) : (
              <table className="w-full text-xs">
                <thead className="bg-gray-50 border-b border-gray-200 sticky top-0">
                  <tr>
                    {preview.columns.map((c) => (
                      <th key={c} className="text-left px-3 py-2 font-medium text-gray-700 whitespace-nowrap">
                        <div>{c}</div>
                        {preview.dtypes[c] && (
                          <div className="text-[10px] font-normal text-gray-400" title={preview.dtypes[c]}>{columnTypeWord(preview.dtypes[c]) ?? preview.dtypes[c]}</div>
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.data.map((row, i) => (
                    <tr key={i} className={i % 2 === 0 ? 'bg-white' : 'bg-gray-50/40'}>
                      {preview.columns.map((c) => {
                        const v = row[c];
                        return (
                          <td key={c} className="px-3 py-1.5 text-gray-800 border-b border-gray-100 max-w-xs truncate">
                            <CellValue value={v} column={c} />
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          )}
          {!loading && preview && preview.success && tab === 'sql' && (
            <pre className="p-3 text-xs font-mono text-gray-800 whitespace-pre-wrap">
              {preview.compiled_sql || <span className="text-gray-400 italic">Compiled SQL not available.</span>}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}

function FreshnessPill({ status }: { status: string | null }) {
  if (!status) {
    return <span className="text-xs text-gray-500">Not checked yet</span>;
  }
  const n = status.toLowerCase();
  const ok = n === 'pass';
  const warn = n === 'warn';
  const err = n === 'error' || n === 'fail' || n === 'runtime error';
  const Icon = ok ? CheckCircle2 : err ? XCircle : AlertTriangle;
  const tone = ok ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : warn ? 'bg-amber-50 text-amber-700 border-amber-200'
    : err ? 'bg-rose-50 text-rose-700 border-rose-200'
    : 'bg-gray-100 text-gray-700 border-gray-200';
  return (
    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded border ${tone}`}>
      <Icon className="w-3 h-3" />
      {ok ? 'On time' : warn ? 'Late' : n === 'runtime error' ? "Couldn't check" : err ? 'Too late' : status}
    </span>
  );
}
