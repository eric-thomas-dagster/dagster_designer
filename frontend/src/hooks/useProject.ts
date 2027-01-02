import { create } from 'zustand';
import { rememberLastProject } from '@/lib/lastProject';
import type { Project, GraphNode, GraphEdge, ComponentInstance, PipelineGraph } from '@/types';
import { projectsApi } from '@/services/api';
import api from '@/services/api';
import { useUnsavedChangesStore } from '@/hooks/useUnsavedChanges';
import { dbg } from '@/lib/debug';

interface ProjectStore {
  currentProject: Project | null;
  projects: Project[];
  isLoading: boolean;
  error: string | null;
  assetGenerationStatus: 'idle' | 'generating' | 'success' | 'error';
  assetGenerationError: string | null;
  validationStatus: 'idle' | 'validating' | 'success' | 'error';
  validationError: string | null;
  dependencyInstallStatus: 'idle' | 'installing' | 'success' | 'error';
  dependencyInstallError: string | null;
  dependencyInstallOutput: string;
  // `dg dev` takes a real, visible amount of time to boot (cold interpreter
  // + loading the whole component catalog -- 5-15s is typical, longer for
  // a big catalog). Without a persistent indicator, clicking "Start dg
  // dev" just shows a toast that vanishes in a few seconds, then the Runs/
  // Ingestions pages look empty with no explanation until the server
  // happens to be ready -- confirmed live, reported as "I saw nothing...
  // runs EVENTUALLY populated." Mirrors assetGenerationStatus's shape.
  devServerStartStatus: 'idle' | 'starting' | 'success' | 'error';
  devServerStartError: string | null;

  // Actions
  /** The project being opened, until it is on screen. */
  openingId: string | null;
  /** Reads the open project again. Only `open` switches to another one: work that finishes after the person has moved on
   *  must not bring them back. `silent` = don't raise isLoading (no spinner/placeholder flash). */
  loadProject: (id: string, opts?: { open?: boolean; silent?: boolean; refreshed?: boolean }) => Promise<void>;
  /** Brings an open Dagster+ project up to date behind what is on screen. */
  refreshFromPlus: (id: string) => Promise<void>;
  loadProjects: () => Promise<void>;
  /** Refreshes the list of projects, and closes the open one when it was deleted somewhere else (another window, the
   *  file explorer). Returns the name of the project it closed. */
  closeIfDeleted: () => Promise<string | null>;
  createProject: (name: string, description?: string, gitRepo?: string, gitBranch?: string) => Promise<Project>;
  /** The offline sample, or with `starterId` one of the welcome screen's ready-made outcome projects. */
  createSampleProject: (starterId?: string) => Promise<Project>;
  importProject: (path: string) => Promise<Project>;
  updateGraph: (nodes: GraphNode[], edges: GraphEdge[]) => Promise<void>;
  updateComponents: (components: ComponentInstance[]) => Promise<void>;
  setCurrentProject: (project: Project) => void;
  saveProject: () => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  dismissAssetGenerationStatus: () => void;
  dismissValidationStatus: () => void;
  dismissDependencyInstallStatus: () => void;
  dismissDevServerStartStatus: () => void;
  pollDependencyStatus: (projectId: string) => Promise<void>;
  /** Fetch stale/freshness/last-run status separately from the project and merge it in (in memory). */
  refreshLiveStatus: (id: string) => Promise<void>;
  /** Large projects only: the loaded groups' assets/edges, keyed by group name (`__extra__` = locally drawn edges). */
  lazySlices: Record<string, LazySlice>;
  /** Fetch a group's assets and add them to the graph. Resolves once they are in `currentProject.graph`. */
  loadLazyGroup: (group: string) => Promise<void>;
  /** Drop a group's assets from the graph again (frees memory; the group stays as a collapsed card). */
  unloadLazyGroup: (group: string) => void;
}

type LazySlice = { nodes: GraphNode[]; edges: GraphEdge[] };

/** Node data as the server last gave it to us, minus live-status fields -- lets a large-project save send only
 *  the nodes that really changed (a position-only edit in group view must not rewrite a 30k-asset project). */
const _lazyBaseline = new Map<string, string>();
const _EPHEMERAL = ['last_run_status', 'stale_status', 'freshness_status', 'lens', 'is_dagster_plus']; // the Map puts the last one on every box
function stableNodeData(n: GraphNode): string {
  const d: Record<string, unknown> = { ...(n.data || {}) };
  for (const f of _EPHEMERAL) delete d[f];
  if (Array.isArray(d.checks)) d.checks = d.checks.map(({ last_status: _s, last_run_at: _a, ...c }) => c); // how it went isn't part of the code
  return JSON.stringify(d);
}
/** The same steps with the same settings. Where they stand, and the lines between them, aren't part of the code. */
export function onlyMoved(before: GraphNode[], after: GraphNode[]): boolean {
  const was = new Map(before.map((n) => [n.id, n] as const));
  return before.length === after.length && after.every((n) => { const o = was.get(n.id); return !!o && (o.data === n.data || stableNodeData(o) === stableNodeData(n)); });
}
/** Nothing to save: opening the Map lays it out and measures its boxes, which reads as an edit. The ends of a line (its handles)
 *  are worked out again each time the Map opens. */
export function sameGraph(before: { nodes: GraphNode[]; edges: GraphEdge[] }, after: { nodes: GraphNode[]; edges: GraphEdge[] }): boolean {
  const was = new Map(before.nodes.map((n) => [n.id, n.position] as const));
  const lines = (edges: GraphEdge[]) => edges.map((e) => JSON.stringify([e.id, e.source, e.target, !!e.is_custom])).sort().join();
  return onlyMoved(before.nodes, after.nodes)
    && after.nodes.every((n) => { const at = was.get(n.id); return at?.x === n.position?.x && at?.y === n.position?.y; })
    && lines(before.edges) === lines(after.edges);
}
function rememberBaseline(nodes: GraphNode[]) {
  for (const n of nodes) _lazyBaseline.set(n.id, stableNodeData(n));
}

/** Base graph from the server (no assets) + the slices loaded so far = the graph the UI works with. */
function composeLazyGraph(base: PipelineGraph, slices: Record<string, LazySlice>): PipelineGraph {
  const nodes = [...base.nodes.filter((n) => n.node_kind !== 'asset')];
  const seenNodes = new Set(nodes.map((n) => n.id));
  const edges: GraphEdge[] = [];
  const seenEdges = new Set<string>();
  for (const slice of Object.values(slices)) {
    for (const n of slice.nodes) if (!seenNodes.has(n.id)) { seenNodes.add(n.id); nodes.push(n); }
    for (const e of slice.edges) if (!seenEdges.has(e.id)) { seenEdges.add(e.id); edges.push(e); }
  }
  return { ...base, nodes, edges };
}

const LIVE_STATUS_FIELDS = ['stale_status', 'freshness_status', 'last_run_status'] as const;
const _depsChecked = new Set<string>();
/** Once per project per session: components installed as a package never had their Python dependencies installed (the first
 *  run then died with "No module named ..."). This quietly installs whatever is missing and says so only if it had to. */
async function ensureComponentDependencies(projectId: string) {
  if (_depsChecked.has(projectId)) return;
  _depsChecked.add(projectId);
  try {
    let st = await projectsApi.ensureDependencies(projectId);
    // The install runs on the server in the background; poll lightly (each poll is a quick request, so nothing else queues
    // behind it) for up to ~15 minutes.
    for (let i = 0; st.state === 'running' && i < 300; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      st = await projectsApi.ensureDependenciesStatus(projectId);
    }
    const r = st.result;
    if (!r) return;
    const { notify } = await import('@/components/Notifications');
    if (r.installed.length > 0) notify.success(`Installed the packages your components needed: ${r.installed.slice(0, 6).join(', ')}${r.installed.length > 6 ? '…' : ''}`, { durationMs: 10_000 });
    if (r.failed) notify.problem(r.failed, { title: 'Some packages your components need could not be installed', kind: 'warning', durationMs: 30_000 });
  } catch {
    _depsChecked.delete(projectId); // try again next time the project is opened
  }
}

/** Matches the server's default (DESIGNER_LAZY_THRESHOLD): above this many assets a project is served in pieces. */
const LAZY_ASSET_THRESHOLD = 5000;

// Module-scoped debounce timer for auto-saving graph changes (positions,
// edges) back to the backend. Positions are UI state that must persist —
// without this, arranging + reloading loses the arrangement.
let _graphSaveTimer: ReturnType<typeof setTimeout> | null = null;
const GRAPH_SAVE_DELAY_MS = 1500;
/** The save that is waiting, for when the project is left before its time. */
let _graphSaveNow: (() => Promise<void>) | null = null;
/** Counts edits, so a check that took a while can tell there was a newer one. */
let _graphEdits = 0;
// Snapshot of the graph as it was before the CURRENT burst of edits began
// (captured once, on the first call of a burst -- not on every keystroke/
// drag event, which would otherwise make it chase its own tail and always
// equal the latest, already-possibly-broken value). Used to roll back a
// confirmed-invalid write at the end of the burst: this is the one place
// updateGraph's callers (partition config, freshness policy fields, custom
// lineage drags, node drags) all funnel through, so validating here once
// per debounced flush catches all of them without validating per-keystroke.
let _graphBeforeBurst: { nodes: GraphNode[]; edges: GraphEdge[] } | null = null;

/** How the project that was left is doing says nothing about the one that is opened. */
const NOTHING_GOING_ON = {
  dependencyInstallStatus: 'idle', dependencyInstallError: null, dependencyInstallOutput: '',
  assetGenerationStatus: 'idle', assetGenerationError: null,
  validationStatus: 'idle', validationError: null,
  devServerStartStatus: 'idle', devServerStartError: null,
} as const;

/** What a check or a refresh of one project came to. Said only while that project is still on screen. */
export function sayAbout(projectId: string, what: Partial<Pick<ProjectStore, 'assetGenerationStatus' | 'assetGenerationError' | 'validationStatus' | 'validationError'>>): void {
  if (useProjectStore.getState().currentProject?.id === projectId) useProjectStore.setState(what);
}

/** Reads the steps of a project from Dagster and shows them, saying so meanwhile. For one that came from elsewhere. */
export async function readSteps(projectId: string): Promise<void> {
  sayAbout(projectId, { assetGenerationStatus: 'generating', assetGenerationError: null });
  try {
    await projectsApi.regenerateAssets(projectId, true);
    await useProjectStore.getState().loadProject(projectId);
    sayAbout(projectId, { assetGenerationStatus: 'success' });
    setTimeout(() => { if (useProjectStore.getState().assetGenerationStatus === 'success') sayAbout(projectId, { assetGenerationStatus: 'idle' }); }, 3000);
  } catch (e: any) {
    sayAbout(projectId, { assetGenerationStatus: 'error', assetGenerationError: e?.response?.data?.detail || e?.message || 'Unknown error' });
    throw e;
  }
}

const _plusRefreshes = new Set<string>();
/** Projects whose install or first read is being watched already. */
const _watched = new Set<string>();
/** Loads can overtake each other: what an older one read never replaces what a newer one did. */
let _loadSeq = 0;
let _loadShown = 0;

export const useProjectStore = create<ProjectStore>((set, get) => ({
  currentProject: null,
  openingId: null,
  projects: [],
  isLoading: false,
  error: null,
  assetGenerationStatus: 'idle',
  assetGenerationError: null,
  validationStatus: 'idle',
  validationError: null,
  dependencyInstallStatus: 'idle',
  dependencyInstallError: null,
  dependencyInstallOutput: '',
  devServerStartStatus: 'idle',
  devServerStartError: null,
  lazySlices: {},

  loadProject: async (id, opts) => {
    const wanted = () => (get().openingId ?? get().currentProject?.id) === id;
    if (!opts?.open && !wanted()) return;
    const seq = ++_loadSeq;
    // Clear currentProject when switching to a different project so
    // the loading placeholder actually shows during the fetch.
    // Otherwise the UI keeps rendering the previous project's data
    // (stale graph, wrong tabs) until the new one lands, which is
    // especially confusing right after a fresh Dagster+ connect.
    const prev = get().currentProject;
    if (!prev || prev.id !== id) {
      void _graphSaveNow?.();
      _lazyBaseline.clear();
      set({
        currentProject: null, openingId: id, isLoading: true, error: null, lazySlices: {},
        ...NOTHING_GOING_ON,
      });
    } else if (!opts?.silent) {
      // Refreshing the project that's already open happens behind the scenes: `isLoading` puts a box over the whole app.
      set({ error: null });
    }
    try {
      // Local projects load without the live-status lookups (they were the slow part of every load) and get
      // them right after, below. Dagster+ projects hydrate their graph server-side, so they load as before.
      const prevForLive = get().currentProject;
      let project = await projectsApi.get(id, { live: false, lazy: true });
      if (!wanted()) return;
      rememberLastProject(project.id, project.name);
      let keptSlices: Record<string, LazySlice> = {};
      if (project.graph.lazy) {
        // Very large project: re-load the groups that were open so a background refresh doesn't collapse them.
        const open = prevForLive?.id === id ? Object.keys(get().lazySlices).filter((g) => g !== '__extra__') : [];
        const fetched = await Promise.all(open.map((g) => projectsApi.graphGroup(id, g).catch(() => null)));
        open.forEach((g, i) => { const f = fetched[i]; if (f) { keptSlices[g] = { nodes: f.nodes, edges: f.edges }; rememberBaseline(f.nodes); } });
        const extra = prevForLive?.id === id ? get().lazySlices['__extra__'] : undefined;
        if (extra) keptSlices['__extra__'] = extra;
        project = { ...project, graph: composeLazyGraph(project.graph, keptSlices) };
      }
      if (!(project as any).is_dagster_plus && prevForLive?.id === id) {
        // Background refresh of the same project: keep the last known live status until the new one lands
        // (otherwise every refresh would blank the "last run" colouring for a moment).
        const prevData = new Map(prevForLive.graph.nodes.map((n) => [n.id, n.data] as const));
        for (const n of project.graph.nodes) {
          const old = prevData.get(n.id) as any;
          if (!old) continue;
          for (const k of LIVE_STATUS_FIELDS) if (old[k] !== undefined && (n.data as any)[k] === undefined) (n.data as any)[k] = old[k];
        }
      }
      // For Dagster+ projects, the backend hydrates project.graph from a
      // live GraphQL call and swallows failures there (so a bad/slow
      // deployment doesn't 500 the whole project load) -- but that means
      // project.graph can silently be stale/empty with no indication why.
      // Surface the specific reason via the existing `error` banner state
      // instead of just showing an empty graph.
      if (!wanted() || seq < _loadShown) return;
      _loadShown = seq;
      const cloudError = (project as any).is_dagster_plus && (project as any).dagster_plus_last_error;
      set({
        currentProject: project,
        openingId: null,
        lazySlices: keptSlices,
        isLoading: false,
        error: cloudError ? `Couldn't load data from Dagster+: ${cloudError}` : null,
      });

      if (project.dagster_plus_refreshing && !opts?.refreshed) void get().refreshFromPlus(id);
      if (!(project as any).is_dagster_plus) {
        void get().refreshLiveStatus(id);
        void ensureComponentDependencies(id);
      }

      // Sync dependency-install state from the backend so validation is
      // blocked correctly even after an app restart or project switch.
      // Without this, dependencyInstallStatus stays 'idle' and the
      // 2-second validation timer fires while deps are still installing.
      try {
        const { status, error, output } = await projectsApi.dependencyStatus(id) as any;
        if (!wanted()) return;
        if (status === 'installing') {
          set({ dependencyInstallStatus: 'installing', dependencyInstallError: null, dependencyInstallOutput: output || '' });
          get().pollDependencyStatus(id);
        } else if (status === 'error') {
          set({ dependencyInstallStatus: 'error', dependencyInstallError: error, dependencyInstallOutput: output || '' });
        }
        // 'success' and 'idle' — leave current frontend state as-is
      } catch {
        // Non-fatal; validation will just run on its normal timer
      }
    } catch (error) {
      if (!wanted()) return;
      const opening = get().openingId === id;
      set({ error: 'Failed to load project', isLoading: false, ...(opening ? { openingId: null } : {}) });
      if (opening) {
        const { notify } = await import('@/components/Notifications');
        notify.problem(error, { title: 'Could not open the project' });
      }
      void get().closeIfDeleted();
    }
  },

  refreshFromPlus: async (id: string) => {
    if (_plusRefreshes.has(id)) return;
    _plusRefreshes.add(id);
    try {
      await projectsApi.refreshDagsterPlus(id);
      if (get().currentProject?.id === id) await get().loadProject(id, { silent: true, refreshed: true });
    } catch (e: any) {
      if (get().currentProject?.id === id) {
        set({ currentProject: { ...get().currentProject!, dagster_plus_refreshing: false }, error: `Couldn't load data from Dagster+: ${e?.response?.data?.detail || e?.message || e}. This is what was read last.` });
      }
    } finally {
      _plusRefreshes.delete(id);
    }
  },

  loadLazyGroup: async (group: string) => {
    const cur = get().currentProject;
    if (!cur || !cur.graph.lazy || get().lazySlices[group]) return;
    const slice = await projectsApi.graphGroup(cur.id, group);
    rememberBaseline(slice.nodes);
    const now = get().currentProject;
    if (!now || now.id !== cur.id) return; // user moved on
    const lazySlices = { ...get().lazySlices, [group]: { nodes: slice.nodes, edges: slice.edges } };
    set({ lazySlices, currentProject: { ...now, graph: composeLazyGraph(now.graph, lazySlices) } });
    void get().refreshLiveStatus(cur.id);
  },

  unloadLazyGroup: (group: string) => {
    const now = get().currentProject;
    if (!now || !now.graph.lazy || !get().lazySlices[group]) return;
    const { [group]: _gone, ...lazySlices } = get().lazySlices;
    set({ lazySlices, currentProject: { ...now, graph: composeLazyGraph(now.graph, lazySlices) } });
  },

  refreshLiveStatus: async (id: string) => {
    try {
      const statuses = await projectsApi.getLiveStatus(id);
      const cur = get().currentProject;
      if (!cur || cur.id !== id) return; // user moved on
      let changed = false;
      const nodes = cur.graph.nodes.map((n) => {
        const st = statuses[(n.data as any)?.asset_key] ?? statuses[n.id];
        if (!st) return n;
        const data = n.data as any;
        const { check_results: went = {}, ...now } = st;
        const newer = ((data.checks ?? []) as any[]).some((c) => went[c.name] && (went[c.name].last_status !== c.last_status || went[c.name].last_run_at !== c.last_run_at));
        if (!newer && LIVE_STATUS_FIELDS.every((k) => now[k] === undefined || data[k] === now[k])) return n;
        changed = true;
        return { ...n, data: { ...n.data, ...now, ...(newer ? { checks: data.checks.map((c: any) => ({ ...c, ...went[c.name] })) } : {}) } };
      });
      if (changed) set({ currentProject: { ...cur, graph: { ...cur.graph, nodes } } });
    } catch {
      // Best effort -- no dev server / no runs yet just means no live colouring.
    }
  },

  loadProjects: async () => {
    // A refresh with projects already listed is quiet: it shares isLoading with loadProject, so flipping it here
    // while a project was opening cleared that project's loading state midway and redrew the Open Project list
    // under the cursor (a first click on a project could do nothing).
    const quiet = get().projects.length > 0;
    if (!quiet) set({ isLoading: true, error: null });
    try {
      const data = await projectsApi.list();
      set(quiet ? { projects: data.projects } : { projects: data.projects, isLoading: false });
    } catch (error) {
      set(quiet ? {} : { error: 'Failed to load projects', isLoading: false });
    }
  },

  closeIfDeleted: async () => {
    const open = get().currentProject;
    try {
      const { projects } = await projectsApi.list();
      set({ projects });
      if (!open || projects.some((p) => p.id === open.id)) return null;
    } catch {
      return null; // can't tell: leave it open
    }
    try {
      await projectsApi.get(open.id, { live: false, lazy: true });
      return null;
    } catch (e: any) {
      if (e?.response?.status !== 404 || get().currentProject?.id !== open.id) return null;
      set({ currentProject: null, lazySlices: {}, error: null, isLoading: false });
      return open.name;
    }
  },

  createProject: async (name: string, description?: string, gitRepo?: string, gitBranch?: string) => {
    set({ isLoading: true, error: null });
    try {
      // Create project (returns immediately, but dependencies and assets generate in background)
      const project = await projectsApi.create({
        name,
        description,
        git_repo: gitRepo,
        git_branch: gitBranch || 'main',
      });

      // Set as current project and navigate (canvas will show loading state)
      set({
        currentProject: project,
        openingId: null,
        ...NOTHING_GOING_ON,
        projects: [project, ...get().projects],
        isLoading: false,
      });

      // Start polling for dependency installation status
      // Backend will install dependencies and generate assets automatically
      dbg('🔄 Starting dependency and asset generation...');
      set({ dependencyInstallStatus: 'installing', dependencyInstallError: null });
      get().pollDependencyStatus(project.id);

      return project;
    } catch (error) {
      set({ error: 'Failed to create project', isLoading: false });
      throw error;
    }
  },

  createSampleProject: async (starterId?: string) => {
    set({ isLoading: true, error: null });
    try {
      const project = starterId
        ? await projectsApi.createStarter(starterId, Intl.DateTimeFormat().resolvedOptions().timeZone)
        : await projectsApi.createSample();
      set({ currentProject: project, openingId: null, ...NOTHING_GOING_ON, projects: [project, ...get().projects], isLoading: false });
      set({ dependencyInstallStatus: 'installing', dependencyInstallError: null });
      get().pollDependencyStatus(project.id);
      return project;
    } catch (error) {
      set({ error: 'Failed to create the sample project', isLoading: false });
      throw error;
    }
  },

  importProject: async (path: string) => {
    set({ isLoading: true, error: null });
    try {
      // Import project (returns immediately without asset generation)
      const project = await projectsApi.import(path);
      set({
        currentProject: project,
        openingId: null,
        ...NOTHING_GOING_ON,
        projects: [project, ...get().projects],
        isLoading: false,
      });

      // Trigger asset generation in the background (non-blocking)
      dbg('🔄 Triggering asset generation in background...');
      set({ assetGenerationStatus: 'generating', assetGenerationError: null });

      projectsApi.regenerateAssets(project.id, true).then(() => {
        if (get().currentProject?.id !== project.id) return;
        dbg('✅ Assets generated successfully');
        set({ assetGenerationStatus: 'success', assetGenerationError: null });
        // Reload the project to get the updated graph with assets
        get().loadProject(project.id);
        // Auto-dismiss success message after 3 seconds
        setTimeout(() => {
          if (get().assetGenerationStatus === 'success') {
            set({ assetGenerationStatus: 'idle' });
          }
        }, 3000);
      }).catch(error => {
        console.error('⚠️  Asset generation failed:', error);
        if (get().currentProject?.id !== project.id) return;
        const errorMessage = error?.response?.data?.detail || error?.message || 'Unknown error';
        set({
          assetGenerationStatus: 'error',
          assetGenerationError: errorMessage
        });
        // Don't throw - project was imported successfully, just assets failed to generate
      });

      return project;
    } catch (error) {
      set({ error: 'Failed to import project', isLoading: false });
      throw error;
    }
  },

  updateGraph: async (nodes: GraphNode[], edges: GraphEdge[]) => {
    const { currentProject } = get();
    if (!currentProject) return;

    // Only capture at the start of a new burst (no save already pending) --
    // otherwise this would overwrite the snapshot with each intermediate
    // keystroke/drag and rollback would restore to the wrong (still mid-
    // edit) state instead of the state before the whole burst started.
    if (!_graphSaveTimer) {
      _graphBeforeBurst = currentProject.graph as { nodes: GraphNode[]; edges: GraphEdge[] };
    }

    // Update local state immediately. (`...currentProject.graph` keeps `lazy` for a large project: the server
    // must keep treating this as a partial view, never as the whole graph.)
    const updatedProject = {
      ...currentProject,
      graph: { ...currentProject.graph, nodes, edges },
    };
    let lazySlices = get().lazySlices;
    if (currentProject.graph.lazy) {
      // Fold the edit (a dragged node, a drawn edge) back into the loaded slices so a later re-compose keeps it.
      const byId = new Map(nodes.map((n) => [n.id, n] as const));
      lazySlices = Object.fromEntries(
        Object.entries(lazySlices)
          .filter(([g]) => g !== '__extra__')
          .map(([g, sl]) => [g, { nodes: sl.nodes.map((n) => byId.get(n.id) ?? n), edges: sl.edges }]),
      );
      const known = new Set(Object.values(lazySlices).flatMap((sl) => sl.edges.map((e) => e.id)));
      const extra = edges.filter((e) => !known.has(e.id));
      if (extra.length > 0) lazySlices['__extra__'] = { nodes: [], edges: extra };
    }
    set({ currentProject: updatedProject, lazySlices });

    // Debounced auto-save to backend so node positions, custom edges, etc.
    // survive reloads. Coalesces rapid consecutive edits (e.g. drag events,
    // arrangeGroups laying out dozens of nodes) into a single PUT. Flagged
    // as unsaved for the duration of the debounce so a quit during that
    // ~1.5s window still trips the "quit anyway?" confirmation instead of
    // silently dropping the pending save.
    if (_graphSaveTimer) clearTimeout(_graphSaveTimer);
    useUnsavedChangesStore.getState().setDirty('graph', true);
    const edit = ++_graphEdits;
    const save = async () => {
      if (_graphSaveTimer) clearTimeout(_graphSaveTimer);
      _graphSaveTimer = null;
      _graphSaveNow = null;
      const open = get().currentProject;
      // Another project may be on screen by now; what was changed here is still saved.
      const latest = open?.id === updatedProject.id ? open : updatedProject;
      const graphBeforeBurst = _graphBeforeBurst;
      _graphBeforeBurst = null;
      try {
        if (graphBeforeBurst && sameGraph(graphBeforeBurst, latest.graph)) return;
        // Strip fields GET /projects/{id} re-derives fresh every request
        // (_merge_local_asset_status / _merge_local_last_run_status /
        // _hydrate_cloud_graph in projects.py) -- live status, never
        // authored content -- ONLY from what's actually sent to the
        // server, not from `latest.graph` itself (that would also wipe
        // them from the in-memory copy the user is currently looking
        // at). Confirmed live as a real, two-part bug: (1) without any
        // stripping, the very first auto-save after a page load
        // persisted a frozen snapshot of last_run_status to project.json,
        // which then never changed again since this endpoint doesn't
        // re-run the merge; (2) an earlier fix that stripped these
        // fields before the LOCAL optimistic update above also erased
        // them from the live UI the moment the debounce fired, which is
        // the opposite of what we want.
        let lazyChanged: GraphNode[] | null = null;
        let lazyPartial: any = null;
        if (latest.graph.lazy) {
          // Large project: send ONLY what changed -- nodes whose data differs from what the server gave us, and
          // edges drawn locally. A position-only drag (group view recomputes positions anyway) sends nothing.
          const changed = latest.graph.nodes.filter((n) => {
            const base = _lazyBaseline.get(n.id);
            return base !== undefined && stableNodeData(n) !== base;
          });
          const extraEdges = get().lazySlices['__extra__']?.edges ?? [];
          if (changed.length === 0 && extraEdges.length === 0) {
            _graphBeforeBurst = null;
            return;
          }
          lazyChanged = changed;
          lazyPartial = {
            nodes: changed.map((n) => {
              const { last_run_status, stale_status, freshness_status, lens, ...restData } = (n.data || {}) as any;
              return { ...n, data: restData };
            }),
            edges: extraEdges,
            lazy: latest.graph.lazy,
          };
        }
        const sanitizedGraph = {
          nodes: latest.graph.nodes.map((n) => {
            const { last_run_status, stale_status, freshness_status, lens, ...restData } = (n.data || {}) as any;
            return { ...n, data: restData };
          }),
          edges: latest.graph.edges,
          // Tells the server this is only the loaded part of a large graph, so it merges instead of replacing.
          ...(latest.graph.lazy ? { lazy: latest.graph.lazy } : {}),
        };
        await projectsApi.update(latest.id, { graph: (lazyPartial ?? sanitizedGraph) as any });
        if (lazyChanged) rememberBaseline(lazyChanged);

        // A partition_config/freshness_policy/custom-lineage edit buried in
        // this graph write can break the whole project's load just like
        // any other component write (Dagster's definitions build is
        // all-or-nothing) -- e.g. a malformed cron string or an inline
        // freshness policy missing a required field. Node-position-only
        // drags validate too (the cheapest possible outcome: a pass), since
        // this one spot is the only place ALL graph writes funnel through,
        // and that's a better trade than wiring per-keystroke validation
        // into every individual field's onChange handler.
        // A Dagster+ project has no code on this computer to check.
        // Nor does a box that only moved: loading a project takes seconds.
        if (graphBeforeBurst && !(latest as any).is_dagster_plus && !onlyMoved(graphBeforeBurst.nodes, latest.graph.nodes)) {
          const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
          let typedOn = false;
          const result = await validateProjectOrRollback(latest.id, async () => {
            if (edit !== _graphEdits && get().currentProject?.id === latest.id) {
              // Still being changed: that is saved and checked next, and goes back to this same start if it is wrong.
              typedOn = true;
              if (_graphSaveTimer) _graphBeforeBurst = graphBeforeBurst;
              return;
            }
            await projectsApi.update(latest.id, { graph: graphBeforeBurst });
            const stillCurrent = get().currentProject;
            if (stillCurrent && stillCurrent.id === latest.id) {
              set({ currentProject: { ...stillCurrent, graph: graphBeforeBurst } });
            }
          });
          if (!result.ok && !typedOn && get().currentProject?.id === latest.id) {
            set({ validationStatus: 'error', validationError: result.error || 'Validation failed' });
          }
        }
      } catch (e) {
        console.warn('[useProject] Failed to auto-save graph:', e);
        if (get().currentProject?.id === latest.id) {
          const { notify } = await import('@/components/Notifications');
          notify.problem(e, { title: 'Your last change on the map was not saved' });
        }
      } finally {
        if (!_graphSaveTimer) useUnsavedChangesStore.getState().setDirty('graph', false);
      }
    };
    _graphSaveNow = save;
    _graphSaveTimer = setTimeout(() => void save(), GRAPH_SAVE_DELAY_MS);
  },

  updateComponents: async (components: ComponentInstance[]) => {
    dbg('[useProject] updateComponents called with', components.length, 'components');
    const { currentProject } = get();
    if (!currentProject) {
      dbg('[useProject] No current project, skipping update');
      return;
    }

    // Update local state and save to backend
    const updatedProject = {
      ...currentProject,
      components,
    };

    set({ currentProject: updatedProject });

    // Save to backend
    try {
      await projectsApi.update(currentProject.id, {
        components,
      });
      dbg('[useProject] Components saved to backend');
    } catch (error) {
      console.error('[useProject] Failed to save components:', error);
      set({ error: 'Failed to save components' });
    }
  },

  setCurrentProject: (project: Project) => {
    dbg('[useProject] setCurrentProject called');
    // Endpoints that return the whole project (update, regenerate, delete...) send every asset. For a very large
    // project, don't install that into the UI -- fetch it in pieces instead.
    // An answer about a project that was left meanwhile has nothing to show here.
    if ((get().openingId ?? get().currentProject?.id ?? project.id) !== project.id) return;
    if (!project.graph.lazy && project.graph.nodes.filter((n) => n.node_kind === 'asset').length > LAZY_ASSET_THRESHOLD) {
      void get().loadProject(project.id, { silent: true });
      return;
    }
    set({ currentProject: project });
  },

  saveProject: async () => {
    const { currentProject } = get();
    if (!currentProject) return;

    set({ error: null });
    try {
      await projectsApi.update(currentProject.id, {
        graph: currentProject.graph,
      });
      set({ isLoading: false });
    } catch (error) {
      set({ error: 'Failed to save project', isLoading: false });
    }
  },

  deleteProject: async (id: string) => {
    set({ isLoading: true, error: null });
    try {
      await projectsApi.delete(id);
      set({
        projects: get().projects.filter((p) => p.id !== id),
        currentProject: get().currentProject?.id === id ? null : get().currentProject,
        isLoading: false,
      });
    } catch (error) {
      set({ error: 'Failed to delete project', isLoading: false });
    }
  },

  dismissAssetGenerationStatus: () => {
    set({ assetGenerationStatus: 'idle', assetGenerationError: null });
  },

  dismissValidationStatus: () => {
    set({ validationStatus: 'idle', validationError: null });
  },

  dismissDependencyInstallStatus: () => {
    set({ dependencyInstallStatus: 'idle', dependencyInstallError: null });
  },

  dismissDevServerStartStatus: () => {
    set({ devServerStartStatus: 'idle', devServerStartError: null });
  },

  pollDependencyStatus: async (projectId: string) => {
    // Poll dependency status until it's done (success or error). Another project may be opened meanwhile: this one is
    // still watched, but only says so while it is on screen.
    if (_watched.has(projectId)) return;
    _watched.add(projectId);
    const onScreen = () => (get().openingId ?? get().currentProject?.id) === projectId;
    const say = (now: Partial<ProjectStore>) => { if (onScreen()) set(now); };
    const poll = async () => {
      try {
        const response = await api.get(`/projects/${projectId}/dependency-status`);
        const { status, error, output } = response.data;

        say({
          dependencyInstallStatus: status,
          dependencyInstallError: error,
          dependencyInstallOutput: output || ''
        });

        if (status === 'installing') {
          // Continue polling every 2 seconds
          setTimeout(poll, 2000);
        } else if (status === 'success') {
          // Dependencies installed! Backend is automatically generating assets
          dbg('✅ Dependencies installed, waiting for automatic asset generation...');

          // Auto-dismiss dependency success after 2 seconds
          setTimeout(() => {
            if (get().dependencyInstallStatus === 'success') {
              say({ dependencyInstallStatus: 'idle' });
            }
          }, 2000);

          // Poll for assets to be ready (backend generates them automatically)
          say({ assetGenerationStatus: 'generating', assetGenerationError: null });

          // Poll the backend's own asset-generation status instead of
          // guessing from the saved project (node count, whether
          // project.components got populated). That heuristic approach had
          // two failure modes, both confirmed live against a real imported
          // Dagster+dbt project (chicago_bulls_analytics): (1) a real
          // imported project's project.components is NEVER populated by
          // that import path regardless of whether it has assets, so
          // treating "no components" as "no assets coming" declared false
          // success before generation started; (2) even after retrying on
          // that signal, a short grace period isn't enough -- this
          // project's first `dg list defs` has to build a dbt manifest from
          // scratch and took ~30s end to end, so a 5s grace period still
          // gave a false "blank project" verdict mid-generation. Polling an
          // explicit status the backend sets itself
          // (_install_dependencies_and_generate_assets in projects.py)
          // removes the guessing entirely.
          const checkAssets = async (attempts = 0) => {
            try {
              const { data: genStatus } = await api.get(`/projects/${projectId}/asset-generation-status`);
              if (attempts < 180 && (genStatus.status === 'generating' || (genStatus.status === 'idle' && attempts < 2))) say({ assetGenerationStatus: 'generating', assetGenerationError: null });
              else _watched.delete(projectId);

              if (genStatus.status === 'success' || (genStatus.status === 'idle' && attempts >= 2)) {
                // 'idle' on the first couple of attempts can just mean the
                // background task hasn't flipped its status to 'generating'
                // yet (a narrow start-of-flow race) -- give it a couple
                // retries before trusting it as "this project never went
                // through the automatic background flow" (e.g. the backend
                // restarted mid-generation and lost its in-memory status)
                // and falling back to whatever's on disk.
                dbg(`✅ Asset generation ${genStatus.status} (${genStatus.node_count ?? '?'} nodes)`);
                say({ assetGenerationStatus: 'success', assetGenerationError: null });
                get().loadProject(projectId);
                setTimeout(() => {
                  if (get().assetGenerationStatus === 'success') {
                    say({ assetGenerationStatus: 'idle' });
                  }
                }, 3000);
              } else if (genStatus.status === 'error') {
                console.warn('⚠️  Asset generation failed:', genStatus.error);
                say({ assetGenerationStatus: 'error', assetGenerationError: genStatus.error || 'Asset generation failed' });
                get().loadProject(projectId);
              } else if (attempts < 180) {
                // status === 'generating' -- keep polling. 180 attempts at
                // 1/sec matches the backend's own `dg list defs` timeout
                // (180s, see asset_introspection_service.py) -- a lower cap
                // here was tuned against Mac's fast subprocess cold-starts and
                // gave false "timed out" errors on Windows, where uv/dg cold
                // starts (antivirus scanning, no bytecode cache yet) commonly
                // take well past 30s on a fresh project.
                setTimeout(() => checkAssets(attempts + 1), 1000);
              } else {
                console.warn('⚠️  Asset generation timed out');
                say({
                  assetGenerationStatus: 'error',
                  assetGenerationError: 'Asset generation timed out'
                });
                // Still load the project even if no assets
                get().loadProject(projectId);
              }
            } catch (error) {
              console.error('⚠️  Failed to check for assets:', error);
              _watched.delete(projectId);
              // Still load the project even on error
              get().loadProject(projectId);
            }
          };

          checkAssets();
        } else {
          _watched.delete(projectId);
        }
      } catch (error) {
        _watched.delete(projectId);
        console.error('Failed to poll dependency status:', error);
        // Don't set error state, just stop polling
      }
    };

    await poll();
  },
}));
