import type { BrandFileKind, BrandSettings, BrandingState, Deck, FoundFiles, SavedBranding } from '@/lib/branding';
import { withoutAsks } from '@/lib/agentAsks';
import type { PipelineTemplate } from '@/lib/pipelineTemplates';
import type { AgentChange, AgentHistory, WordEdit } from '@/lib/agentHistory';
import { learnComponentIds } from '@/lib/componentId';
import { trackRun } from '@/lib/runningAssets';
import axios from 'axios';
import { notify } from '@/components/Notifications';
import { openRun, openRunsList } from '@/lib/runLink';
import { RUN_ENDED_EVENT, willTell } from '@/lib/runResult';
import type {
  GraphEdge,
  GraphNode,
  Project,
  ProjectCreate,
} from '@/types';

// In the browser (dev or a plain web deploy) this stays relative and rides
// Vite's dev proxy / whatever reverse proxy fronts the app. The Tauri build
// sets VITE_API_BASE to an absolute http://127.0.0.1:PORT URL because the
// packaged webview loads the UI from a tauri:// origin, not from the
// backend's origin, so a relative path would resolve nowhere.
export const API_BASE = import.meta.env.VITE_API_BASE || '/api/v1';

const api = axios.create({
  baseURL: API_BASE,
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: 600000, // 10 minute timeout for long operations (asset generation for large projects with 500+ assets)
});

export interface BackfillStatus {
  backfill_id: string;
  state: 'running' | 'succeeded' | 'failed';
  total: number;
  launched: number;
  message: string | null;
  expanded_range: boolean;
  engine?: 'dagster' | 'cli';
  finished?: number | null;
  failed_runs?: number | null;
}

/**
 * Announce a backfill, then follow it to the end so a failure is never silent: the backend launches
 * it in the background and used to only log the outcome, so a backfill that launched nothing still
 * looked like "Backfill launched". Module-level, so it keeps going if the panel that started it unmounts.
 */
function watchBackfill(projectId: string, backfillId: string, launches: number | null, engine: 'dagster' | 'cli') {
  // A Dagster backfill tags every run it launches, so "View runs" can show exactly this backfill's runs.
  const viewRuns = engine === 'dagster'
    ? { label: "View this backfill's runs", onClick: () => openRunsList({ tagKey: 'dagster/backfill', tagValue: backfillId.replace(/^dagster:/, '') }) }
    : { label: 'View runs', onClick: () => openRunsList() };
  const runs = (n: number) => `${n} run${n === 1 ? '' : 's'}`;
  if (engine === 'dagster') {
    // A real Dagster backfill: the daemon picks it up on its next tick (~30s), then launches runs in
    // parallel, upstream unpartitioned assets first.
    notify.info(
      `Backfill started${launches ? `: up to ${runs(launches)}` : ''}. Dagster launches them in parallel; the first appear within about 30 seconds.`,
      { durationMs: 10_000, action: viewRuns },
    );
  } else {
    notify.info(
      launches && launches > 1 ? `Backfill started: ${launches} launches. Runs appear one at a time.` : 'Backfill started.',
      { durationMs: 10_000, action: viewRuns },
    );
  }
  (async () => {
    let announcedExpansion = false;
    let errors = 0;
    for (let i = 0; i < 1200 && errors < 5; i++) { // ~1h at 3s
      await new Promise((r) => setTimeout(r, 3000));
      let st: BackfillStatus;
      try {
        st = (await api.get<BackfillStatus>(`/projects/${projectId}/backfills/${backfillId}`, { timeout: 30_000 })).data;
        errors = 0;
      } catch {
        errors += 1; // 404 = from a previous app session; anything else: give up quietly after a few tries
        continue;
      }
      if (st.expanded_range && !announcedExpansion) {
        announcedExpansion = true;
        notify.info(
          `This asset has no single-run backfill policy, so its ${st.total} partitions run one at a time.`,
          { durationMs: 8_000, action: viewRuns },
        );
      }
      if (st.state === 'failed') {
        const done = st.launched ? ` after launching ${runs(st.launched)}` : '';
        notify.error(`Backfill failed${done}: ${st.message ?? 'unknown error'}`, 20_000);
        return;
      }
      if (st.state === 'succeeded') {
        notify.success(`Backfill finished: ${runs(st.launched)} ${engine === 'dagster' ? 'succeeded' : 'launched'}.`, { durationMs: 8_000, action: viewRuns });
        return;
      }
    }
    if (errors >= 5) {
      // Don't go quiet: the user was told it started, so say we can no longer see how it's going.
      notify.warning('Lost contact with the backfill\'s status (is the project\'s dev server still running?). Check the Runs page for progress.');
    }
  })();
}

/**
 * A run that takes a while gets a link to where it can be followed. The box on the map says it is running and the end is announced
 * by whoever started it, so a short run needs nothing more. The endpoint can only match by time and requested assets, so this is
 * a convenience link, never something callers rely on.
 */
function watchForStartedRun(projectId: string, assetKeys?: string[]) {
  const since = Date.now() / 1000 - 1;
  let stopped = false;
  let shown = false;

  const lookup = async (): Promise<{ run_id: string | null; status: string | null; supported: boolean } | null> => {
    try {
      return (await api.post(`/projects/${projectId}/runs/started-since`, { since, asset_keys: assetKeys ?? null }, { timeout: 30_000 })).data;
    } catch {
      return null; // never let the convenience link interfere with the launch itself
    }
  };
  const show = (runId: string, status: string | null) => {
    if (shown) return;
    shown = true;
    if (status && ['SUCCESS', 'FAILURE', 'CANCELED'].includes(status)) return;
    notify.info('This one takes a while. You can carry on.', { durationMs: 12_000, action: { label: 'See how it’s going', onClick: () => openRun(runId) } });
  };

  (async () => {
    for (let i = 0; i < 24 && !stopped && !shown; i++) {
      await new Promise((r) => setTimeout(r, i ? 5000 : 20_000));
      if (stopped) break;
      const r = await lookup();
      if (r && !r.supported) return; // e.g. Dagster+ projects
      if (r?.run_id) show(r.run_id, r.status);
    }
  })();

  return {
    stop: () => { stopped = true; },
  };
}

// Components API
// Opening a project asks for one schema per component type, and each can take seconds on the backend (a `dg` call). Browsers allow
// about six connections per host, so firing them all at once left no room for anything else (lazy panels never loaded). Two at a time.
const SCHEMA_FETCH_LIMIT = 2;
let schemaFetchesRunning = 0;
const schemaFetchQueue: Array<() => void> = [];
async function limitSchemaFetches<T>(run: () => Promise<T>): Promise<T> {
  if (schemaFetchesRunning >= SCHEMA_FETCH_LIMIT) await new Promise<void>((resolve) => schemaFetchQueue.push(resolve));
  schemaFetchesRunning += 1;
  try {
    return await run();
  } finally {
    schemaFetchesRunning -= 1;
    schemaFetchQueue.shift()?.();
  }
}

export const componentsApi = {
  list: async (category?: string) => {
    const params = category ? { category } : {};
    const response = await api.get<{ components: ComponentSchema[]; total: number }>(
      '/components',
      { params }
    );
    return response.data;
  },

  get: (componentType: string, projectId?: string) => limitSchemaFetches(async () => {
    const params = projectId ? { project_id: projectId } : {};
    const response = await api.get<ComponentSchema>(`/components/${componentType}`, { params });
    return response.data;
  }),
};

// Projects API
export interface MaterializeRequest {
  asset_keys?: string[];
  config?: Record<string, any>;
  tags?: Record<string, string>;
}

export interface MaterializeResponse {
  success: boolean;
  message: string;
  stdout: string;
  stderr: string;
}

/** The org's web UI base URL (not GraphQL) -- e.g. `https://hooli.dagster.cloud`
 *  or `https://hooli.eu.dagster.cloud`. Mirrors the backend's
 *  `dagster_plus_client.org_base_url` so every "Open in Dagster+" deep
 *  link respects the project's region instead of assuming US. */
export function dagsterPlusOrgBaseUrl(project: { dagster_plus_org?: string | null; dagster_plus_region?: string | null } | null | undefined): string {
  const org = (project?.dagster_plus_org || '')
    .replace(/^https?:\/\//, '')
    .replace(/\.eu\.dagster\.cloud.*$/, '')
    .replace(/\.dagster\.(cloud|plus).*$/, '')
    .split('/')[0];
  const suffix = (project?.dagster_plus_region || 'us').toLowerCase() === 'eu' ? 'eu.dagster.cloud' : 'dagster.cloud';
  return `https://${org}.${suffix}`;
}

/** Late when older than `hours`, or not updated `by` a time of day. */
export interface LateRule { hours?: number | null; by?: string | null; weekdays?: boolean; timezone?: string }

export type LiveStatus = { stale_status?: string; freshness_status?: string; last_run_status?: string; check_results?: Record<string, { last_status: string; last_run_at: string | null }> };

export interface DbtNeighbour { asset_key: string; models: string[] }
export interface DbtSuggestedTest { kind: 'not_null' | 'unique' | 'accepted_values' | 'relationships'; column: string; values: string[] | null; to_model: string | null; to_field: string | null; why: string }
export interface DbtSuggestion { unique_id: string; name: string; description: string; columns: Record<string, string>; tests: DbtSuggestedTest[] }

export const projectsApi = {
  list: async () => {
    // Use /projects/summary for faster list loading (only loads minimal metadata)
    const response = await api.get<{ projects: Project[]; total: number }>('/projects/summary');
    return response.data;
  },

  get: async (id: string, opts?: { live?: boolean; lazy?: boolean }) => {
    // live=false skips the backend's per-load status lookups (a Dagster GraphQL query + a run-history
    // subprocess: ~0.6-3s even for a tiny project). Pair with getLiveStatus().
    // lazy=true lets the server answer a very large project with a group summary instead of every asset
    // (`graph.lazy`); load a group's assets with graphGroup() when it is opened.
    const params: Record<string, boolean> = {};
    if (opts?.live === false) params.live = false;
    if (opts?.lazy) params.lazy = true;
    const response = await api.get<Project>(`/projects/${id}`, Object.keys(params).length ? { params } : undefined);
    return response.data;
  },

  /** One group's assets (in full) plus every edge touching it -- large projects only. */
  graphGroup: async (id: string, group: string): Promise<{ group: string; nodes: GraphNode[]; edges: GraphEdge[] }> => {
    const response = await api.get(`/projects/${id}/graph/groups/${encodeURIComponent(group)}`);
    return response.data;
  },

  /** Page through a large project's assets by text / group / kind. */
  graphSearch: async (
    id: string,
    params: { q?: string; group?: string; kind?: string; offset?: number; limit?: number },
  ): Promise<{ total: number; offset: number; rows: Array<{ id: string; asset_key: string; group_name: string; kinds: string[]; description: string; owners: string[]; tags: string[]; checks: number; deps: number }> }> => {
    const response = await api.get(`/projects/${id}/graph-search`, { params });
    return response.data;
  },

  /** Start installing the Python packages this project's community components need but its venv lacks. Returns at once
   *  (it can take minutes server-side); poll ensureDependenciesStatus for the outcome. */
  ensureDependencies: async (id: string): Promise<{ state: 'running' | 'done' | 'idle'; result: { checked: string[]; installed: string[]; failed: string | null } | null }> =>
    (await api.post(`/projects/${id}/ensure-dependencies`)).data,
  ensureDependenciesStatus: async (id: string): Promise<{ state: 'running' | 'done' | 'idle'; result: { checked: string[]; installed: string[]; failed: string | null } | null }> =>
    (await api.get(`/projects/${id}/ensure-dependencies`)).data,

  /** Stale / freshness / last-run status per asset key (local projects), fetched separately from the project. */
  getLiveStatus: async (id: string): Promise<Record<string, LiveStatus>> => {
    const response = await api.get<{ statuses: Record<string, LiveStatus> }>(`/projects/${id}/asset-live-status`);
    return response.data.statuses || {};
  },

  /** When each asset was last made, for the catalog. `at`: seconds. Not `ready`: Dagster is still starting. */
  lastMade: async (id: string): Promise<{ assets: Record<string, { at: number | null; ok: boolean; run_id?: string | null }>; ready: boolean }> => (await api.get(`/projects/${id}/last-made`, { timeout: 60_000 })).data,

  create: async (data: ProjectCreate) => {
    const response = await api.post<Project>('/projects', data);
    return response.data;
  },

  /** Creates the offline sample project (a small pipeline that runs with nothing to install or configure). */
  createSample: async () => {
    const response = await api.post<Project>('/projects/sample', { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    return response.data;
  },

  /** Creates a ready-made project for an outcome ("Daily sales summary", ...) from the welcome screen. Its sample data
   *  comes from a public URL, so it runs here and deploys to Dagster+ as is. `timezone` makes its schedule run at the
   *  hour the card names, in the person's own time zone. */
  createStarter: async (starterId: string, timezone?: string) => {
    const response = await api.post<Project>(`/projects/starters/${encodeURIComponent(starterId)}`, { timezone });
    return response.data;
  },

  /** Which project a folder on disk is: a Designer project ("existing"), Designer's copy of a folder imported earlier
   *  ("imported"), or a Dagster project Designer doesn't have yet ("importable"). 400 when it isn't a Dagster project. */
  resolveFolder: async (path: string) => {
    const response = await api.post<{ status: 'existing' | 'imported' | 'importable'; path: string; project_id?: string; name: string }>(
      '/projects/resolve-folder',
      { path },
    );
    return response.data;
  },
  /** Applies a batch of files changed outside Designer (from the live-refresh stream) to the stored component list. */
  syncFromDisk: async (id: string, changes: { kind: string; path: string }[]) => {
    const response = await api.post<{ added: string[]; updated: string[]; removed: string[] }>(`/projects/${id}/sync-from-disk`, { changes });
    return response.data;
  },
  /** The project's folder on this machine (404 for a Dagster+ project, which has none). */
  folder: async (id: string) => {
    const response = await api.get<{ path: string }>(`/projects/${id}/folder`);
    return response.data;
  },

  import: async (path: string) => {
    const response = await api.post<Project>('/projects/import', { path });
    return response.data;
  },

  /** Moves or deletes every project in the current projects folder, ahead
   * of switching to a new one. Must be called before that switch -- it
   * acts on wherever the backend is currently pointed. */
  migrateFolder: async (targetDir: string, action: 'move' | 'delete') => {
    const response = await api.post<{ moved: number; deleted: number; skipped: { id: string; name: string; reason: string }[] }>(
      '/projects/migrate-folder',
      { target_dir: targetDir, action }
    );
    return response.data;
  },

  update: async (id: string, data: Partial<Project>) => {
    const response = await api.put<Project>(`/projects/${id}`, data);
    return response.data;
  },

  delete: async (id: string) => {
    await api.delete(`/projects/${id}`);
  },

  /** `cascade` (default on): also fix what else names the deleted asset -- a job/schedule/check over it is removed, a key is
   *  dropped from a list that names several -- so the project still loads. Without it a leftover reference stops the WHOLE
   *  project loading ("Selected keys must be a subset of existing executable asset keys"). */
  /** `refresh: false` skips the project reload, for a caller removing several steps that reloads once at the end. */
  deleteComponentInstance: async (projectId: string, componentId: string, opts?: { cascade?: boolean; refresh?: boolean }) => {
    const response = await api.delete<Project>(`/projects/${projectId}/component-instances/${componentId}`, {
      params: { cascade: opts?.cascade ?? true, refresh: opts?.refresh ?? true },
    });
    return response.data;
  },

  /** What else names the asset a component produces (for the delete confirmation). */
  assetReferences: async (projectId: string, componentId: string): Promise<{
    asset_key: string;
    references: Array<{ component: string; type: string; automation: boolean; removed_with_it: boolean; scalar_fields: string[]; list_fields: string[] }>;
  }> => (await api.get(`/projects/${projectId}/asset-references/${encodeURIComponent(componentId)}`)).data,

  /** Heals a project that won't load because something names an asset that no longer exists (a schedule, job, check or
   *  dependency left behind by a delete). `dryRun` only reports what would change. */
  resolveMissingAssets: async (projectId: string, dryRun = false): Promise<{
    ok: boolean;
    dry_run: boolean;
    rounds: number;
    error?: string | null;
    healed: Record<string, { removed: string[]; edited: string[]; left: string[] }>;
  }> => (await api.post(`/projects/${projectId}/resolve-missing-assets`, { dry_run: dryRun })).data,

  materialize: async (
    projectId: string,
    assetKeys?: string[],
    config?: Record<string, any>,
    tags?: Record<string, string>,
    partition?: string
  ) => {
    // `dg launch` blocks until the run finishes, so while it does, watch for the run
    // it creates and offer a "View run" link right away (to follow it live).
    const watcher = watchForStartedRun(projectId, assetKeys);
    const finished = trackRun(projectId, assetKeys);
    try {
      const response = await api.post<MaterializeResponse>(
        `/projects/${projectId}/materialize`,
        { asset_keys: assetKeys, config, tags, partition },
        { timeout: 0 }, // a run takes as long as it takes: an agent can need most of an hour
      );
      return response.data;
    } finally {
      willTell(assetKeys ?? []);
      finished();
      watcher.stop();
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(RUN_ENDED_EVENT));
    }
  },

  regenerateAssets: async (projectId: string, recalculateLayout: boolean = false) => {
    const url = `/projects/${projectId}/regenerate-assets${recalculateLayout ? '?recalculate_layout=true' : ''}`;
    const response = await api.post<Project>(url);
    return response.data;
  },
  dependencyStatus: async (
    projectId: string,
  ): Promise<{ status: 'idle' | 'installing' | 'success' | 'error'; error: string | null }> => {
    const response = await api.get(`/projects/${projectId}/dependency-status`);
    return response.data as any;
  },

  discoverComponents: async (projectId: string) => {
    const response = await api.post<Project>(`/projects/${projectId}/discover-components`);
    return response.data;
  },

  prepareCheck: async (projectId: string) => {
    await api.post(`/projects/${projectId}/prepare-check`);
  },

  validate: async (projectId: string) => {
    const response = await api.post<{
      valid: boolean | null;  // null indicates pending/unknown status
      pending?: boolean;  // true if dependencies are still installing
      message?: string;
      error?: string;
      failing_components?: string[];
      details?: {
        stdout?: string;
        stderr?: string;
        validation_error?: string;
        asset_count?: number;
      } | null;
    }>(`/projects/${projectId}/validate`);
    return response.data;
  },

  updateProject: async (projectId: string, updates: Partial<Project>) => {
    const response = await api.put<Project>(`/projects/${projectId}`, updates);
    return response.data;
  },

  addCustomLineage: async (projectId: string, source: string, target: string) => {
    const response = await api.post<Project>(`/projects/${projectId}/custom-lineage`, {
      source,
      target,
    });
    return response.data;
  },

  /** Connect a step that was just added to the steps it was dropped between (or after, or before). */
  /** Undo of adding steps. `after`/`before` are its neighbours on the map, which are joined up again. */
  takeOutSteps: async (projectId: string, what: { components: string[]; after?: string; before?: string }) =>
    (await api.post<{ project: Project; token: string }>(`/projects/${projectId}/take-out-steps`, what)).data,
  putBackSteps: async (projectId: string, token: string) =>
    (await api.post<Project>(`/projects/${projectId}/put-back-steps`, { token })).data,

  insertStep: async (projectId: string, place: { step: string; after?: string; before?: string }) =>
    (await api.post<Project>(`/projects/${projectId}/insert-step`, place)).data,

  removeCustomLineage: async (projectId: string, source: string, target: string) => {
    const response = await api.delete<Project>(`/projects/${projectId}/custom-lineage`, {
      data: { source, target },
    });
    return response.data;
  },

  /** Set (or clear, by passing every field empty) group_name/owners/tags
   *  overrides for one asset -- applied via the same defs.yaml
   *  post_processing mechanism as custom lineage. */
  setAssetFieldOverrides: async (
    projectId: string,
    assetKey: string,
    overrides: { description?: string | null; group_name?: string | null; owners?: string[] | null; tags?: Record<string, string> | null; kinds?: string[] | null },
  ) => {
    // assetKey can contain literal "/" (dbt asset keys, e.g.
    // "models/stg_customers") -- the backend route uses a `:path`
    // converter specifically so those pass through as real path segments,
    // not a single encoded component, so this is NOT encodeURIComponent'd.
    const response = await api.put<Project>(
      `/projects/${projectId}/asset-field-overrides/${assetKey}`,
      overrides,
    );
    return response.data;
  },

  /** Represents one project-wide post_processing rule. `target` is a real
   *  Dagster selection expression (e.g. "tag:critical=true",
   *  "key:core/stg_*", "*"), not a single literal asset key -- the one
   *  mechanism that can apply group_name/owners/tags to MANY assets in a
   *  single rule. */

  /** Replaces the project's ENTIRE list of post_processing rules in one
   *  call -- matches a list-editor UI (add/edit/remove rows, one Save). */
  setPostProcessingRules: async (
    projectId: string,
    rules: Array<{ target: string; group_name?: string | null; owners?: string[] | null; tags?: Record<string, string> | null }>,
  ) => {
    const response = await api.put<Project>(
      `/projects/${projectId}/post-processing-rules`,
      { rules },
    );
    return response.data;
  },

  // dbt authoring: discover the dbt project(s) inside this Dagster
  // project (local + git-cloned repos), scaffold new models, commit
  // changes back to the origin remote.
  listDbtProjects: async (projectId: string): Promise<{
    projects: Array<{
      name: string;
      relative_path: string;
      model_paths: string[];
      profile: string | null;
      version: string | null;
      is_git_repo: boolean;
      is_remote_git: boolean;
      remote_git_url: string | null;
      remote_git_relative_path: string;
      /** False: in a repository Dagster hasn't copied yet. */
      copied?: boolean;
      /** A folder on this computer outside the Dagster project. */
      elsewhere?: boolean;
    }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-projects`);
    return response.data as any;
  },

  listDbtModels: async (
    projectId: string,
    dbtRelativePath?: string,
  ): Promise<{
    dbt_project_relative_path: string;
    project_name: string | null;
    models: Array<{
      unique_id: string;
      name: string;
      resource_type: string;
      schema: string | null;
      database: string | null;
      description: string | null;
      materialization: string | null;
      tags: string[];
      depends_on_nodes: string[];
      package_name: string | null;
      relative_sql_path: string | null;
      columns: Record<string, { description?: string | null; data_type?: string | null; tests: string[] }>;
      tests: string[];
      tests_detail: Array<{
        unique_id: string;
        name: string;
        test_kind: string;
        target_column: string | null;
        last_run_status: string | null;
        last_run_message: string | null;
        last_run_failures: number | null;
        duration_ms: number | null;
        last_run_at?: number | null;
      }>;
      last_run_status: string | null;
      last_run_duration_ms: number | null;
      last_run_at?: number | null;
      /** Why its last run broke. */
      /** Made on the transform screen, which can open its steps. */
      made_with_steps?: boolean;
      last_run_message?: string | null;
      /** The Dagster run, when Dagster ran it last. */
      last_run_id?: string | null;
      /** The same model as a Dagster asset. */
      asset_key?: string | null;
      row_count: number | null;
      bytes_bytes: number | null;
    }>;
    stats: Record<string, number>;
    /** Assets of this project that load a source, and that read a model. */
    made_by?: DbtNeighbour[];
    used_by?: DbtNeighbour[];
    /** False when Dagster+ didn't say how the last runs went. */
    runs_known?: boolean;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-models`, {
      params: dbtRelativePath ? { dbt_relative_path: dbtRelativePath } : {},
    });
    return response.data as any;
  },

  previewDbtModel: async (
    projectId: string,
    body: { dbt_relative_path: string; model_name: string; limit?: number; target?: string | null },
  ): Promise<{
    success: boolean;
    columns: string[];
    dtypes: Record<string, string>;
    data: Array<Record<string, any>>;
    row_count: number;
    compiled_sql: string | null;
    error: string | null;
    duration_ms: number;
  }> => {
    const response = await api.post(`/projects/${projectId}/dbt-model-preview`, body);
    return response.data as any;
  },

  getDbtCost: async (
    projectId: string,
    dbtRelativePath?: string,
  ): Promise<{
    dbt_project_relative_path: string;
    project_name: string | null;
    total_bytes: number;
    total_rows: number;
    total_usd: number;
    per_model: Array<{
      unique_id: string;
      name: string;
      duration_ms: number | null;
      bytes_processed: number | null;
      rows_processed: number | null;
      slot_ms: number | null;
      query_id: string | null;
      warehouse: string | null;
      usd_estimate: number | null;
      raw_adapter_response: Record<string, any>;
    }>;
    pricing_note: string;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-cost`, {
      params: dbtRelativePath ? { dbt_relative_path: dbtRelativePath } : {},
    });
    return response.data as any;
  },

  getDbtModelDiff: async (
    projectId: string,
    dbtRelativePath: string,
    relativeSqlPath: string,
  ): Promise<{ current: string; committed: string; committed_sha: string | null; is_dirty: boolean }> => {
    const response = await api.get(`/projects/${projectId}/dbt-model-diff`, {
      params: { dbt_relative_path: dbtRelativePath, relative_sql_path: relativeSqlPath },
    });
    return response.data as any;
  },

  getDbtSourceFreshness: async (
    projectId: string,
    dbtRelativePath?: string,
  ): Promise<{
    dbt_project_relative_path: string;
    project_name: string | null;
    sources: Array<{
      unique_id: string;
      source_name: string;
      table_name: string;
      schema: string | null;
      loaded_at_field: string | null;
      max_loaded_at_field_pass: { count: number; period: string } | null;
      max_loaded_at_field_error: { count: number; period: string } | null;
      last_run_status: string | null;
      last_loaded_at: string | null;
      max_age_seconds: number | null;
    }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-source-freshness`, {
      params: dbtRelativePath ? { dbt_relative_path: dbtRelativePath } : {},
    });
    return response.data as any;
  },

  getDbtColumnLineage: async (
    projectId: string,
    dbtRelativePath?: string,
  ): Promise<{
    dbt_project_relative_path: string;
    project_name: string | null;
    columns_by_model: Record<string, string[]>;
    edges: Array<{
      from_unique_id: string;
      from_column: string;
      to_unique_id: string;
      to_column: string;
      confidence: number;
    }>;
    warnings: string[];
    manifest_found: boolean;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-column-lineage`, {
      params: dbtRelativePath ? { dbt_relative_path: dbtRelativePath } : {},
    });
    return response.data as any;
  },

  getDbtDocs: async (
    projectId: string,
    dbtRelativePath?: string,
  ): Promise<{
    dbt_project_relative_path: string;
    overview_markdown: string | null;
    overview_relative_path: string | null;
    blocks: Array<{ name: string; content: string; relative_path: string }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-docs`, {
      params: dbtRelativePath ? { dbt_relative_path: dbtRelativePath } : {},
    });
    return response.data as any;
  },

  scaffoldDbtDocs: async (
    projectId: string,
    body: { dbt_relative_path: string; generate_blocks?: boolean },
  ): Promise<{
    success: boolean;
    overview_written: string | null;
    blocks_written: string | null;
    already_existed: boolean;
  }> => {
    const response = await api.post(`/projects/${projectId}/dbt-docs/scaffold`, body);
    return response.data as any;
  },

  generateDbtDocs: async (
    projectId: string,
    body: { dbt_relative_path: string },
  ): Promise<{ success: boolean; duration_ms: number; stdout: string; stderr: string }> => {
    const response = await api.post(`/projects/${projectId}/dbt-docs/generate`, body);
    return response.data as any;
  },

  addDbtProject: async (
    projectId: string,
    body: {
      mode: 'clone' | 'scaffold';
      name: string;
      git_url?: string;
      git_token?: string;
      git_branch?: string;
      subpath?: string;
      profile?: string;
      adapter?: string;
    },
  ): Promise<{ success: boolean; relative_path: string; message: string | null }> => {
    const response = await api.post(`/projects/${projectId}/dbt-project/add`, body);
    return response.data as any;
  },

  getDbtSelectors: async (
    projectId: string,
    dbtRelativePath?: string,
  ): Promise<{
    dbt_project_relative_path: string;
    selectors: Array<{
      name: string;
      description: string | null;
      definition: Record<string, any>;
      default: boolean;
    }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-selectors`, {
      params: dbtRelativePath ? { dbt_relative_path: dbtRelativePath } : {},
    });
    return response.data as any;
  },

  addDbtSelector: async (
    projectId: string,
    body: {
      dbt_relative_path: string;
      name: string;
      description?: string | null;
      definition: Record<string, any>;
      default?: boolean;
    },
  ): Promise<{
    dbt_project_relative_path: string;
    selectors: Array<{ name: string; description: string | null; definition: Record<string, any>; default: boolean }>;
  }> => {
    const response = await api.post(`/projects/${projectId}/dbt-selectors`, body);
    return response.data as any;
  },

  addDbtExposure: async (
    projectId: string,
    body: {
      dbt_relative_path: string;
      name: string;
      type?: string;
      label?: string | null;
      description?: string | null;
      owner_name?: string | null;
      owner_email?: string | null;
      url?: string | null;
      maturity?: string | null;
      depends_on?: string[];
    },
  ): Promise<{
    dbt_project_relative_path: string;
    exposures: any[];
  }> => {
    const response = await api.post(`/projects/${projectId}/dbt-exposures`, body);
    return response.data as any;
  },

  addDbtTest: async (
    projectId: string,
    body: {
      dbt_relative_path: string;
      model_unique_id: string;
      kind: 'not_null' | 'unique' | 'accepted_values' | 'relationships' | 'dbt_utils' | 'singular';
      column?: string | null;
      values?: string[] | null;
      to_model_name?: string | null;
      to_field?: string | null;
      package_test_name?: string | null;
      package_test_config?: Record<string, any> | null;
      test_name?: string | null;
      sql?: string | null;
      description?: string | null;
    },
  ): Promise<{ success: boolean; relative_path: string; detail: string | null }> => {
    const response = await api.post(`/projects/${projectId}/dbt-test`, body);
    return response.data as any;
  },

  deleteDbtTest: async (
    projectId: string,
    body: { dbt_relative_path: string; test_unique_id: string },
  ): Promise<{ success: boolean; relative_path: string; detail: string | null }> => {
    const response = await api.post(`/projects/${projectId}/dbt-test/delete`, body);
    return response.data as any;
  },

  deleteDbtSelector: async (
    projectId: string,
    body: { dbt_relative_path: string; name: string },
  ): Promise<{ dbt_project_relative_path: string; selectors: any[] }> => {
    const response = await api.post(`/projects/${projectId}/dbt-selectors/delete`, body);
    return response.data as any;
  },

  deleteDbtExposure: async (
    projectId: string,
    body: { dbt_relative_path: string; name: string },
  ): Promise<{ dbt_project_relative_path: string; exposures: any[] }> => {
    const response = await api.post(`/projects/${projectId}/dbt-exposures/delete`, body);
    return response.data as any;
  },

  deleteDbtSource: async (
    projectId: string,
    body: { dbt_relative_path: string; source_name: string; table_name: string },
  ): Promise<{ success: boolean; relative_path: string }> => {
    const response = await api.post(`/projects/${projectId}/dbt-sources/delete`, body);
    return response.data as any;
  },

  deleteMonitor: async (
    projectId: string,
    body: { kind: 'dbt_test' | 'enhanced_check' | 'asset_check'; monitor_id: string; dbt_relative_path?: string | null },
  ): Promise<{ success: boolean; detail: string | null }> => {
    const response = await api.post(`/projects/${projectId}/monitors/delete`, body);
    return response.data as any;
  },

  // Generic per-page AI Assistant endpoints. Same response shape
  // across dbt / ingestions / automation / pipelines so the shared
  // AiAssistantPanel component doesn't care which page it's on.
  // ------------ Dagster+ (cloud) integration ---------------------------
  testDagsterPlusConnection: async (
    body: { name: string; description?: string; org: string; region?: 'us' | 'eu'; deployment: string; token: string },
  ): Promise<{
    ok: boolean;
    version: string | null;
    detail: string | null;
    deployments: Array<{ deployment_name: string; deployment_type: string | null; deployment_status: string | null }>;
    default_deployment: string | null;
  }> => {
    const response = await api.post(`/projects/dagster-plus/test`, body);
    return response.data as any;
  },

  connectDagsterPlus: async (
    body: { name: string; description?: string; org: string; region?: 'us' | 'eu'; deployment: string; token: string },
  ): Promise<{ id: string; name: string; is_dagster_plus: boolean; dagster_plus_org: string | null; dagster_plus_region: string | null; dagster_plus_deployment: string | null }> => {
    const response = await api.post(`/projects/dagster-plus/connect`, body);
    return response.data as any;
  },

  // connectDagsterPlus only runs at project creation -- this is the only
  // way to set/rotate a token on an already-connected project (e.g. one
  // connected without a token, or whose token went stale).
  updateDagsterPlusToken: async (
    projectId: string,
    token: string,
    useAccount = false,
  ): Promise<{ id: string }> => {
    const response = await api.put(`/projects/${projectId}/dagster-plus/token`, { token, use_account: useAccount });
    return response.data as any;
  },

  listDagsterPlusDeployments: async (
    projectId: string,
  ): Promise<{ current: string | null; deployments: Array<{ deployment_name: string; deployment_id: string | null; deployment_type: string | null; deployment_status: string | null }>; default_deployment: string | null }> => {
    const response = await api.get(`/projects/${projectId}/dagster-plus/deployments`);
    return response.data as any;
  },

  switchDagsterPlusDeployment: async (
    projectId: string,
    deployment: string,
  ): Promise<any> => {
    const response = await api.post(`/projects/${projectId}/dagster-plus/switch-deployment`, { deployment });
    return response.data as any;
  },

  getDagsterPlusRuns: async (
    projectId: string,
    limit = 25,
  ): Promise<{
    runs: Array<{
      run_id: string;
      status: string;
      pipeline_name: string | null;
      start_time: number | null;
      end_time: number | null;
      steps_succeeded: number | null;
      steps_failed: number | null;
      materializations: number | null;
    }>;
    total: number;
  }> => {
    const response = await api.get(`/projects/${projectId}/dagster-plus/runs`, { params: { limit } });
    return response.data as any;
  },

  pageInsights: async (
    projectId: string,
    surface: 'dbt' | 'ingestions' | 'automation' | 'pipelines' | 'activate',
  ): Promise<{
    summary: string;
    insights: Array<{ kind: string; title: string; detail: string; action: string | null; refs: string[] }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/${surface}/insights`);
    return response.data as any;
  },

  pageAsk: async (
    projectId: string,
    surface: 'dbt' | 'ingestions' | 'automation' | 'pipelines' | 'activate',
    body: { question: string; history?: Array<{ role: 'user' | 'assistant'; content: string }> },
  ): Promise<{ answer: string; tools_used?: string[] }> => {
    const response = await api.post(`/projects/${projectId}/${surface}/ask`, body);
    return response.data as any;
  },

  monitorFleetInsights: async (
    projectId: string,
  ): Promise<{
    summary: string;
    insights: Array<{
      kind: 'concern' | 'suggestion' | 'observation' | string;
      title: string;
      detail: string;
      action: string | null;
      monitor_ids: string[];
      asset_keys: string[];
    }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/monitors/insights`);
    return response.data as any;
  },

  askMonitorFleet: async (
    projectId: string,
    body: { question: string; history?: Array<{ role: 'user' | 'assistant'; content: string }> },
  ): Promise<{ answer: string; used_context: Record<string, any> }> => {
    const response = await api.post(`/projects/${projectId}/monitors/ask-fleet`, body);
    return response.data as any;
  },

  askMonitor: async (
    projectId: string,
    monitorId: string,
    body: { question: string; history?: Array<{ role: 'user' | 'assistant'; content: string }> },
  ): Promise<{ answer: string; used_context: Record<string, any> }> => {
    const response = await api.post(`/projects/${projectId}/monitors/${encodeURIComponent(monitorId)}/ask`, body);
    return response.data as any;
  },

  generateMonitors: async (
    projectId: string,
    body: { asset_key: string; max_proposals?: number; focus?: string | null },
  ): Promise<{
    asset_key: string;
    proposals: Array<{
      name: string;
      check_kind: string;
      implementation: string;
      column: string | null;
      severity: string;
      description: string;
      reasoning: string;
      params: Record<string, any>;
      schedule_cron: string | null;
      run_on_materialization: boolean;
    }>;
  }> => {
    const response = await api.post(`/projects/${projectId}/monitors/generate`, body);
    return response.data as any;
  },

  // Cheap heuristic ranker (no LLM) — surfaces assets that need
  // monitors the most. Used as the pre-step to "Generate with AI" so
  // the user can pick a good candidate before spending a Claude call.
  coverageRecommendations: async (
    projectId: string,
    limit: number = 10,
  ): Promise<{
    recommendations: Array<{
      asset_key: string;
      label: string | null;
      current_monitor_count: number;
      downstream_count: number;
      upstream_count: number;
      has_freshness_check: boolean;
      has_row_count_check: boolean;
      has_null_check: boolean;
      score: number;
      reasons: string[];
    }>;
    total_assets: number;
    unmonitored_asset_count: number;
  }> => {
    const response = await api.get(`/projects/${projectId}/monitors/coverage-recommendations`, { params: { limit } });
    return response.data as any;
  },

  getMonitorImpact: async (
    projectId: string,
    monitorId: string,
  ): Promise<{
    affected_assets: string[];
    affected_exposures: Array<{ unique_id: string; name: string; type: string | null; label: string | null; url: string | null; owner: string | null }>;
    affected_monitors: string[];
    hop_counts: Record<string, number>;
  }> => {
    // The monitor id can contain slashes (test.jaffle_shop.foo/bar) so
    // encode carefully.
    const response = await api.get(`/projects/${projectId}/monitors/${encodeURIComponent(monitorId)}/impact`);
    return response.data as any;
  },

  getMonitorHistory: async (
    projectId: string,
    monitorId: string,
    limit = 200,
  ): Promise<{
    monitor_id: string;
    events: Array<{
      ts: string;
      status: string;
      duration_ms: number | null;
      failures: number | null;
      message: string | null;
      value: number | null;
      value_label: string | null;
      expected_min: number | null;
      expected_max: number | null;
      run_id: string | null;
      metadata: MetadataEntry[];
    }>;
    numeric_series: Array<{ ts: string; value: number; expected_min?: number | null; expected_max?: number | null }>;
    numeric_label: string | null;
    numeric_metrics: Array<{
      label: string;
      points: Array<{ ts: string; value: number }>;
      is_default: boolean;
    }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/monitors/history`, {
      params: { monitor_id: monitorId, limit },
    });
    return response.data as any;
  },

  addMonitor: async (
    projectId: string,
    body: {
      implementation: 'dbt_test' | 'enhanced_check';
      name: string;
      target_asset_key: string;
      check_kind: string;
      description?: string | null;
      severity?: 'error' | 'warn' | 'info';
      max_age_seconds?: number | null;
      min_row_count?: number | null;
      max_row_count?: number | null;
      row_count_z_score?: number | null;
      column?: string | null;
      max_null_ratio?: number | null;
      accepted_values?: string[] | null;
      min_value?: number | null;
      max_value?: number | null;
      custom_sql?: string | null;
      custom_python?: string | null;
      schedule_cron?: string | null;
      schedule_interval_minutes?: number | null;
      schedule_timezone?: string | null;
      run_on_materialization?: boolean;
      slack_channel?: string | null;
      email?: string | null;
      dbt_relative_path?: string | null;
      dbt_model_unique_id?: string | null;
      params_json?: Record<string, any> | null;
      check_kind_override?: string | null;
    },
  ): Promise<{ success: boolean; kind: string; relative_path: string; detail: string | null; draft?: boolean }> => {
    const response = await api.post(`/projects/${projectId}/monitors`, body);
    return response.data as any;
  },

  /** The columns of a table or file, as Dagster knows them. */
  assetColumns: async (projectId: string, assetKey: string): Promise<string[]> =>
    (await api.get<{ columns: string[] }>(`/projects/${projectId}/asset-columns`, { params: { asset_key: assetKey } })).data.columns,

  /** Waits until what the server knows about a Dagster+ deployment is up to date; a large one takes half a minute. */
  refreshDagsterPlus: async (projectId: string): Promise<void> => {
    await api.post(`/projects/${projectId}/dagster-plus/refresh`, null, { timeout: 180_000 });
  },

  /** How the last runs of a Dagster+ project's checks went, by monitor id. */
  monitorTrends: async (projectId: string): Promise<Record<string, { statuses: string[]; times: string[] }>> =>
    (await api.get(`/projects/${projectId}/monitors/trends`, { timeout: 120_000 })).data.trends,

  /** Put the programs the steps need in the project's Dockerfile. */
  dockerfileTools: async (projectId: string): Promise<void> => { await api.post(`/projects/${projectId}/dockerfile-tools`); },

  /** When these tables and files count as late. null takes the rule off. */
  setLateRule: async (projectId: string, assets: string[], rule: LateRule | null): Promise<void> => { await api.put(`/projects/${projectId}/late-rule`, { assets, rule }, { timeout: 180_000 }); },

  /** The same for a project on Dagster+, as a draft. `off`: what loses its rule in the same change. */
  draftLateRule: async (projectId: string, code_location: string, assets: string[], rule: LateRule | null, off: string[] = []): Promise<Draft> => (await api.post(`/projects/${projectId}/late-rule/draft`, { code_location, assets, rule, off }, { timeout: 90_000 })).data,

  listMonitors: async (
    projectId: string,
  ): Promise<{
    monitors: Array<{
      id: string;
      kind: 'dbt_test' | 'asset_check' | 'enhanced_check';
      label: string;
      check_kind: string | null;
      target_asset_keys: string[];
      severity: string;
      last_status: string | null;
      last_run_at: string | null;
      last_run_message: string | null;
      last_run_failures: number | null;
      duration_ms: number | null;
      source_location: string | null;
      source_project: string | null;
      code_location: string | null;
      schedule: string | null;
      tags: string[];
      description: string | null;
      recent_statuses: string[];
      /** When each of those ran (ISO-8601, same order); empty when unknown. */
      recent_times?: string[];
    }>;
    stats: Record<string, number>;
  }> => {
    const response = await api.get(`/projects/${projectId}/monitors`);
    return response.data as any;
  },

  /** dbt models / exposures that directly depend on a model (tests excluded). */
  dbtModelDependents: async (
    projectId: string,
    body: { dbt_relative_path: string; model_unique_id: string },
  ): Promise<{ dependents: Array<{ name: string; kind: string; unique_id: string }> }> => {
    const response = await api.post(`/projects/${projectId}/dbt-model/dependents`, body);
    return response.data as any;
  },

  deleteDbtModel: async (
    projectId: string,
    body: { dbt_relative_path: string; model_unique_id: string; delete_schema_entry?: boolean; force?: boolean },
  ): Promise<{ success: boolean; deleted_sql: string | null; schema_yml_updated: string | null; detail: string | null }> => {
    const response = await api.post(`/projects/${projectId}/dbt-model/delete`, body);
    return response.data as any;
  },

  addDbtSource: async (
    projectId: string,
    body: {
      dbt_relative_path: string;
      source_name: string;
      schema?: string | null;
      database?: string | null;
      table_name: string;
      description?: string | null;
      loaded_at_field?: string | null;
      warn_after?: { count: number; period: 'minute' | 'hour' | 'day' } | null;
      error_after?: { count: number; period: 'minute' | 'hour' | 'day' } | null;
      columns?: Array<{ name: string; description?: string | null; tests?: string[] }>;
    },
  ): Promise<{ success: boolean; relative_path: string }> => {
    const response = await api.post(`/projects/${projectId}/dbt-sources`, body);
    return response.data as any;
  },

  getDbtExposures: async (
    projectId: string,
    dbtRelativePath?: string,
  ): Promise<{
    dbt_project_relative_path: string;
    exposures: Array<{
      unique_id: string;
      name: string;
      type: string | null;
      label: string | null;
      description: string | null;
      owner_name: string | null;
      owner_email: string | null;
      url: string | null;
      maturity: string | null;
      tags: string[];
      depends_on_nodes: string[];
    }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-exposures`, {
      params: dbtRelativePath ? { dbt_relative_path: dbtRelativePath } : {},
    });
    return response.data as any;
  },

  getDbtSemanticModels: async (
    projectId: string,
    dbtRelativePath?: string,
  ): Promise<{
    dbt_project_relative_path: string;
    semantic_models: Array<{
      unique_id: string;
      name: string;
      description: string | null;
      model: string | null;
      primary_entity: string | null;
      entities: Array<{ name: string; type: string | null; expr: string | null; description: string | null }>;
      dimensions: Array<{ name: string; type: string | null; expr: string | null; description: string | null }>;
      measures: Array<{ name: string; agg: string | null; expr: string | null; description: string | null; agg_time_dimension: string | null }>;
      tags: string[];
      depends_on_nodes: string[];
    }>;
  }> => {
    const response = await api.get(`/projects/${projectId}/dbt-semantic-models`, {
      params: dbtRelativePath ? { dbt_relative_path: dbtRelativePath } : {},
    });
    return response.data as any;
  },

  addDbtSemanticModel: async (
    projectId: string,
    body: {
      dbt_relative_path: string;
      name: string;
      model: string;
      description?: string | null;
      primary_entity?: string | null;
      default_agg_time_dimension?: string | null;
      entities: Array<{ name: string; type?: string; expr?: string | null; description?: string | null }>;
      dimensions: Array<{ name: string; type?: string; time_granularity?: string | null; expr?: string | null; description?: string | null }>;
      measures: Array<{ name: string; agg?: string; expr?: string | null; description?: string | null; agg_time_dimension?: string | null }>;
    },
  ): Promise<{
    dbt_project_relative_path: string;
    semantic_models: any[];
  }> => {
    const response = await api.post(`/projects/${projectId}/dbt-semantic-models`, body);
    return response.data as any;
  },

  deleteDbtSemanticModel: async (
    projectId: string,
    body: { dbt_relative_path: string; name: string },
  ): Promise<{ dbt_project_relative_path: string; semantic_models: any[] }> => {
    const response = await api.post(`/projects/${projectId}/dbt-semantic-models/delete`, body);
    return response.data as any;
  },

  /** The models a saved selector picks. */
  dbtSelectorPicks: async (projectId: string, body: { dbt_relative_path: string; selector: string }): Promise<string[]> =>
    (await api.post(`/projects/${projectId}/dbt/which`, body)).data.unique_ids,
  /** Descriptions and tests from AI. Nothing is saved by this. */
  suggestDbtDocs: async (projectId: string, body: { dbt_relative_path: string; unique_ids: string[]; ai_model?: string }): Promise<DbtSuggestion[]> =>
    (await api.post(`/projects/${projectId}/dbt/suggest`, body, { timeout: 0 })).data.models,
  saveDbtDocs: async (projectId: string, body: { dbt_relative_path: string; models: Array<{ unique_id: string; description: string | null; columns: Record<string, string>; tests: Array<Omit<DbtSuggestedTest, 'why'>> }> }): Promise<{ files: string[] }> =>
    (await api.post(`/projects/${projectId}/dbt/describe`, body)).data,
  /** Makes every model of a dbt project an asset of this one. */
  putDbtOnMap: async (projectId: string, dbtRelativePath: string): Promise<{ file: string }> =>
    (await api.post(`/projects/${projectId}/dbt/on-map`, { dbt_relative_path: dbtRelativePath }, { timeout: 0 })).data,
  /** Has dbt look how old the data of every source is. */
  checkDbtFreshness: async (projectId: string, dbtRelativePath: string): Promise<void> => {
    await api.post(`/projects/${projectId}/dbt/freshness`, { dbt_relative_path: dbtRelativePath }, { timeout: 0 });
  },

  runDbtModel: async (
    projectId: string,
    body: {
      dbt_relative_path: string;
      select: string;
      exclude?: string | null;
      defer?: boolean;
      state_dir?: string | null;
      full_refresh?: boolean;
      target?: string | null;
    },
  ): Promise<{ success: boolean; duration_ms: number; stdout: string; stderr: string }> => {
    const response = await api.post(`/projects/${projectId}/dbt/run`, body);
    return response.data as any;
  },

  addDbtModel: async (
    projectId: string,
    body: {
      dbt_project_relative_path: string;
      model_name: string;
      subfolder?: string | null;
      materialization: 'view' | 'table' | 'incremental' | 'ephemeral';
      sql: string;
      description?: string | null;
      tests?: Array<Record<string, any>> | null;
    },
  ): Promise<{ success: boolean; sql_path: string; schema_written: boolean }> => {
    const response = await api.post(`/projects/${projectId}/dbt-model`, body);
    return response.data as any;
  },

  generateDbtModelSql: async (
    projectId: string,
    body: {
      dbt_relative_path: string;
      model_name: string;
      materialization: string;
      task: string;
      ai_model?: string | null;
    },
  ): Promise<{ sql: string }> => {
    const response = await api.post(`/projects/${projectId}/dbt-model/generate-sql`, body);
    return response.data as any;
  },

  /** The steps of a dbt model made with them, or where new ones begin (`start`). */
  openDbtSteps: async (projectId: string, at: { dbt_path: string; start?: string; model?: string }): Promise<DbtSteps> =>
    (await api.get(`/projects/${projectId}/dbt-steps`, { params: at })).data,
  /** What new steps can begin at. */
  dbtStepStarts: async (projectId: string, dbtPath: string): Promise<Array<{ unique_id: string; name: string; kind: 'model' | 'seed' | 'snapshot' | 'source' }>> =>
    (await api.get(`/projects/${projectId}/dbt-steps/starts`, { params: { dbt_path: dbtPath } })).data.starts,
  /** The dbt model behind something on the map, and where steps that read it begin; null when it isn't one. */
  dbtModelOfAsset: async (projectId: string, assetKey: string): Promise<{
    model: { dbt_path: string; unique_id: string; sent_to: string | null; made_with_steps: boolean; /** To open in the code editor. */ file: string | null };
    steps: DbtSteps | null;
  } | null> => {
    const { data } = await api.get(`/projects/${projectId}/dbt-steps/for-asset`, { params: { asset_key: assetKey } });
    return data?.model ? data : null;
  },
  previewDbtSteps: async (projectId: string, body: { dbt_path: string; start: string; operations: Array<Record<string, any>>; limit?: number }): Promise<AssetDataPreview & { failed_step?: number | null }> =>
    (await api.post(`/projects/${projectId}/dbt-steps/preview`, body, { timeout: 10 * 60 * 1000 })).data,
  saveDbtSteps: async (projectId: string, body: { dbt_path: string; start: string; operations: Array<Record<string, any>>; name: string; built_as?: 'view' | 'table'; model?: string }): Promise<{
    name: string; file: string; unique_id?: string; pull_request: string | null; sent_to?: string; added_to_open?: boolean;
  }> => (await api.post(`/projects/${projectId}/dbt-steps/save`, body, { timeout: 10 * 60 * 1000 })).data,
  /** Has Dagster copy a dbt project again that lives in a repository of its own. */
  getLatestDbt: async (projectId: string, dbtPath: string): Promise<void> => {
    await api.post(`/projects/${projectId}/dbt-steps/latest`, { dbt_path: dbtPath }, { timeout: 11 * 60 * 1000 });
  },
  addDbtModelRemote: async (
    projectId: string,
    body: {
      dbt_relative_path: string;
      model_name: string;
      subfolder?: string | null;
      materialization: 'view' | 'table' | 'incremental' | 'ephemeral';
      sql: string;
    },
  ): Promise<{ success: boolean; pr_url: string; branch: string; base_branch: string; file: string }> => {
    const response = await api.post(`/projects/${projectId}/dbt-model/remote`, body);
    return response.data as any;
  },

  projectGitStatus: async (
    projectId: string,
    subpath?: string,
  ): Promise<{
    is_git_repo: boolean;
    branch: string | null;
    ahead: number;
    behind: number;
    modified: string[];
    untracked: string[];
    staged: string[];
  }> => {
    const response = await api.get(`/projects/${projectId}/git/status`, {
      params: subpath ? { subpath } : {},
    });
    return response.data as any;
  },

  projectGitCommitPush: async (
    projectId: string,
    body: {
      subpath?: string | null;
      files: string[];
      message: string;
      token?: string | null;
      push?: boolean;
      /** Branch off the current branch, push that, and open a PR against
       *  where you started — instead of pushing straight to the current
       *  branch. Requires push=true and a GitHub token. */
      open_pr?: boolean;
      pr_title?: string | null;
      branch_name?: string | null;
    },
  ): Promise<{
    success: boolean;
    committed_sha: string | null;
    pushed: boolean;
    detail?: string | null;
    branch?: string | null;
    pr_url?: string | null;
  }> => {
    const response = await api.post(`/projects/${projectId}/git/commit-push`, body);
    return response.data as any;
  },

  projectGitCreateRemote: async (
    projectId: string,
    body: {
      subpath?: string | null;
      repo_name: string;
      private?: boolean;
      token?: string | null;
    },
  ): Promise<{ success: boolean; repo_url: string; html_url: string; created: boolean; detail?: string | null }> => {
    const response = await api.post(`/projects/${projectId}/git/create-remote`, body);
    return response.data as any;
  },

  // Local-project counterpart to designerLocApi.publishServerless (which
  // only applies to Dagster+-connected projects and their sandbox). A
  // plain local project has no stored org/token/deployment, so those are
  // collected here instead of assumed.
  publishServerless: async (
    projectId: string,
    body: { organization: string; api_token: string; deployment: string; location_name?: string | null },
  ): Promise<{ location_name: string; deployment: string; log_tail: string[] }> => {
    const response = await api.post(`/projects/${projectId}/publish-serverless`, body, { timeout: 900_000 });
    return response.data as any;
  },

  /** What works on this computer but won't on Dagster+. */
  readyForPlus: async (projectId: string): Promise<{ findings: PlusFinding[] }> => (await api.get(`/projects/${projectId}/ready-for-plus`)).data,
  /** Copies what a step needs into the project, and points the step to it. */
  fixForPlus: async (projectId: string, id: string): Promise<{ step: string; now_at: string }> => (await api.post(`/projects/${projectId}/ready-for-plus/fix`, { id }, { timeout: 120_000 })).data,

  /** The same for everything that can be copied: all of it, or nothing. */
  fixAllForPlus: async (projectId: string, steps?: string[]): Promise<{ steps: string[] }> => (await api.post(`/projects/${projectId}/ready-for-plus/fix-all`, steps ? { steps } : null, { timeout: 600_000 })).data,
  /** What it makes goes to cloud storage (moveOnline in templateFiles.ts): all of it, or nothing. */
  keepOnline: async (projectId: string, body: { changes: Record<string, Record<string, any>>; items: unknown[]; needs_version: string }): Promise<{ steps: string[]; added: string[] }> =>
    (await api.post(`/projects/${projectId}/ready-for-plus/keep-online`, body, { timeout: 600_000 })).data,

  /** Whether this computer can publish by itself, and whether GitHub deploys this project already. */
  publishWays: async (projectId: string): Promise<{ directly: boolean; set_up: boolean }> => (await api.get(`/projects/${projectId}/publish-github`)).data,
  /** Save it to GitHub, which deploys it now and at every later save. */
  publishThroughGitHub: async (
    projectId: string, body: { organization: string; region: string; api_token: string; deployment: string; location_name: string; replace?: boolean; send_keys?: boolean },
  ): Promise<GitHubPublish> => (await api.post(`/projects/${projectId}/publish-github`, body, { timeout: 300_000 })).data,
  publishProgress: async (projectId: string, p: GitHubPublish): Promise<{ state: 'waiting' | 'running' | 'done' | 'failed'; url: string; reason?: string | null }> =>
    (await api.get(`/projects/${projectId}/publish-github/progress`, { params: { repository: p.repository, commit: p.commit, organization: p.organization, region: p.region, deployment: p.deployment, code_location: p.code_location } })).data,

  exportYAML: async (projectId: string) => {
    const response = await api.get<{ yaml_content: string; filename: string }>(
      `/projects/${projectId}/export-yaml`
    );
    return response.data;
  },

  importYAML: async (projectId: string, yamlContent: string) => {
    const response = await api.post<Project>(`/projects/${projectId}/import-yaml`, {
      yaml_content: yamlContent,
    });
    return response.data;
  },
};

// Codegen API
export const codegenApi = {
  preview: async (projectId: string) => {
    const response = await api.get<{ files: Record<string, string>; project_name: string }>(
      `/codegen/preview/${projectId}`
    );
    return response.data;
  },

  generate: async (projectId: string, includeDeployment = true) => {
    const response = await api.post(
      '/codegen/generate',
      { project_id: projectId, include_deployment: includeDeployment },
      { responseType: 'blob' }
    );
    return response.data;
  },
};

// Git API
export const gitApi = {
  clone: async (repoUrl: string, token?: string, branch = 'main') => {
    const response = await api.post<{ repo_path: string; repo_name: string }>(
      '/git/clone',
      { repo_url: repoUrl, token, branch }
    );
    return response.data;
  },

  commitPush: async (
    repoName: string,
    files: string[],
    message: string,
    token?: string
  ) => {
    const response = await api.post('/git/commit-push', {
      repo_name: repoName,
      files,
      message,
      token,
    });
    return response.data;
  },

  pull: async (repoName: string, token?: string) => {
    const response = await api.post('/git/pull', { repo_name: repoName, token });
    return response.data;
  },

  status: async (repoName: string) => {
    const response = await api.get(`/git/status/${repoName}`);
    return response.data;
  },
};

// Dagster CLI API
export interface AssetInfo {
  key: string;
  group_name?: string;
  description?: string;
  deps: string[];
  metadata: Record<string, any>;
}

export interface AssetPreviewResponse {
  success: boolean;
  assets: AssetInfo[];
  asset_count: number;
  error?: string;
}

export const dagsterApi = {
  createProject: async (projectId: string, projectName: string) => {
    const response = await api.post('/dagster/create-project', {
      project_id: projectId,
      project_name: projectName,
    });
    return response.data;
  },

  scaffoldComponent: async (
    projectId: string,
    componentType: string,
    componentName: string,
    options: Record<string, any>
  ) => {
    const response = await api.post('/dagster/scaffold-component', {
      project_id: projectId,
      component_type: componentType,
      component_name: componentName,
      options,
    });
    return response.data;
  },

  previewAssets: async (projectId: string): Promise<AssetPreviewResponse> => {
    const response = await api.get<AssetPreviewResponse>(
      `/dagster/preview-assets/${projectId}`
    );
    return response.data;
  },

  validateProject: async (projectId: string) => {
    const response = await api.get(`/dagster/validate-project/${projectId}`);
    return response.data;
  },

  listComponents: async () => {
    const response = await api.get('/dagster/list-components');
    return response.data;
  },

  getComponentOptions: async (componentType: string) => {
    const response = await api.get(`/dagster/component-options/${componentType}`);
    return response.data;
  },
};

// Files API
export interface FileTreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  children?: FileTreeNode[];
}

export interface FileListResponse {
  project_id: string;
  path: string;
  tree: {
    children: FileTreeNode[];
  };
}

export interface FileReadResponse {
  project_id: string;
  path: string;
  content: string | null;
  size: number;
  is_binary: boolean;
  message?: string;
}

export interface FileWriteResponse {
  project_id: string;
  path: string;
  size: number;
  message: string;
}

export interface ExecuteCommandRequest {
  command: string;
  timeout?: number;
}

export interface ExecuteCommandResponse {
  project_id: string;
  command: string;
  stdout: string;
  stderr: string;
  return_code: number;
  success: boolean;
}

export const filesApi = {
  list: async (projectId: string, path: string = ''): Promise<FileListResponse> => {
    const response = await api.get<FileListResponse>(`/files/list/${projectId}`, {
      params: { path },
    });
    return response.data;
  },

  /** The tabs of a workbook on this computer and their column names. A CSV file has one tab, without a name. */
  tabs: async (projectId: string, path: string): Promise<{ name: string; columns: string[]; text: string[] }[]> =>
    (await api.get(`/files/tabs/${projectId}`, { params: { path }, timeout: 60_000 })).data.tabs,

  /** The first rows of a spreadsheet in the project. */
  sheet: async (projectId: string, filePath: string, sheet?: string): Promise<{ sheets: string[]; sheet: string; rows: string[][]; total_rows: number; more_columns: number }> =>
    (await api.get(`/files/sheet/${projectId}/${filePath.split('/').map(encodeURIComponent).join('/')}`, { params: { sheet }, timeout: 60_000 })).data,

  read: async (projectId: string, filePath: string): Promise<FileReadResponse> => {
    const response = await api.get<FileReadResponse>(`/files/read/${projectId}/${filePath}`);
    return response.data;
  },

  write: async (projectId: string, filePath: string, content: string): Promise<FileWriteResponse> => {
    const response = await api.post<FileWriteResponse>(
      `/files/write/${projectId}/${filePath}`,
      { content }
    );
    return response.data;
  },

  delete: async (projectId: string, filePath: string): Promise<{ message: string }> => {
    const response = await api.delete<{ message: string }>(`/files/delete/${projectId}/${filePath}`);
    return response.data;
  },

  createDirectory: async (projectId: string, dirPath: string): Promise<{ message: string }> => {
    const response = await api.post<{ message: string }>(`/files/mkdir/${projectId}/${dirPath}`);
    return response.data;
  },

  deleteDirectory: async (projectId: string, dirPath: string): Promise<{ message: string }> => {
    const response = await api.delete<{ message: string }>(`/files/rmdir/${projectId}/${dirPath}`);
    return response.data;
  },

  rename: async (projectId: string, oldPath: string, newPath: string): Promise<{ message: string; old_path: string; new_path: string }> => {
    const response = await api.post<{ message: string; old_path: string; new_path: string }>(
      `/files/rename/${projectId}/${oldPath}`,
      { new_path: newPath }
    );
    return response.data;
  },

  execute: async (
    projectId: string,
    command: string,
    timeout: number = 30
  ): Promise<ExecuteCommandResponse> => {
    const response = await api.post<ExecuteCommandResponse>(`/files/execute/${projectId}`, {
      command,
      timeout,
    });
    return response.data;
  },
};

// Templates API
export type PrimitiveType = 'python_asset' | 'sql_asset' | 'schedule' | 'job' | 'sensor' | 'asset_check' | 'io_manager' | 'resource' | 'freshness_policy';

export interface PythonAssetParams {
  asset_name: string;
  group_name?: string;
  description?: string;
  compute_kind?: string;
  code?: string;
  deps?: string[];
  owners?: string[];
  tags?: Record<string, string>;
}

export interface SQLAssetParams {
  asset_name: string;
  query: string;
  group_name?: string;
  description?: string;
  io_manager_key?: string;
  deps?: string[];
}

export interface ScheduleParams {
  schedule_name: string;
  cron_expression: string;
  job_name?: string;
  asset_selection?: string[];
  description?: string;
  timezone?: string;
}

export interface JobParams {
  job_name: string;
  asset_selection: string[];
  description?: string;
  tags?: Record<string, string>;
  project_id?: string;  // For partition validation
}

export interface SensorParams {
  sensor_name: string;
  sensor_type: 'file' | 'run_status' | 'asset' | 'custom' | 's3' | 'email' | 'filesystem' | 'database' | 'webhook';
  job_name: string;
  description?: string;
  file_path?: string;
  asset_key?: string;
  monitored_job_name?: string;
  run_status?: 'SUCCESS' | 'FAILURE' | 'CANCELED';
  minimum_interval_seconds?: number;
  // S3 sensor params
  bucket_name?: string;
  prefix?: string;
  pattern?: string;
  aws_region?: string;
  since_key?: string;
  // Email sensor params
  imap_host?: string;
  imap_port?: number;
  email_user?: string;
  email_password?: string;
  mailbox?: string;
  subject_pattern?: string;
  from_pattern?: string;
  mark_as_read?: boolean;
  // Filesystem sensor params
  directory_path?: string;
  file_pattern?: string;
  recursive?: boolean;
  move_after_processing?: boolean;
  archive_directory?: string;
  // Database sensor params
  connection_string?: string;
  table_name?: string;
  timestamp_column?: string;
  query_condition?: string;
  batch_size?: number;
  // Webhook sensor params
  webhook_path?: string;
  auth_token?: string;
  validate_signature?: boolean;
  signature_header?: string;
  secret_key?: string;
  // Community sensor params (allows passthrough of community component fields)
  component_type?: string;
  [key: string]: any;
}

export interface AssetCheckParams {
  check_name: string;
  asset_name: string;
  check_type: 'row_count' | 'freshness' | 'schema' | 'custom';
  description?: string;
  threshold?: number;
  max_age_hours?: number;
}

export interface FreshnessPolicyParams {
  policy_name: string;
  description?: string;
  maximum_lag_minutes?: number;
  maximum_lag_env_var?: string;
  cron_schedule?: string;
  cron_env_var?: string;
}

export interface TemplateResponse {
  code: string;
}

export interface SaveTemplateRequest {
  project_id: string;
  primitive_type: PrimitiveType;
  name: string;
  code: string;
}

export type Produces =
  | 'asset'
  | 'multi_asset'
  | 'asset_check'
  | 'job'
  | 'schedule'
  | 'sensor'
  | 'resource'
  | 'io_manager'
  | 'partitions_def'
  | 'other';

export interface CommunityTemplate {
  id: string;
  name: string;
  category: string;
  description: string;
  path: string;
  schema_url?: string | null;
  example_url: string;
  component_url: string;
  requirements_url?: string | null;
  icon?: string | null;
  component_type?: string;
  vendor?: string | null;
  /** One plain sentence. */
  summary?: string;
  keywords?: string[];
  tags?: string[];
  /** Optional manifest-declared list of Dagster primitives this component
   *  creates when loaded. Landed 2026-07-15 in the eric-thomas-dagster
   *  community-templates repo. Consumers should degrade to schema-field
   *  heuristics when absent. */
  produces?: Produces[];
  /** Replaced by another component (`superseded_by`): no longer offered. */
  deprecated?: unknown;
}

export const communityTemplatesApi = {
  manifest: async (): Promise<{ components: CommunityTemplate[] }> => {
    const r = await api.get('/templates/manifest');
    learnComponentIds(r.data?.components);
    return r.data as { components: CommunityTemplate[] };
  },
};


export const templatesApi = {
  preview: async (primitiveType: PrimitiveType, params: any): Promise<TemplateResponse> => {
    const response = await api.post<TemplateResponse>('/templates/preview', {
      primitive_type: primitiveType,
      params,
    });
    return response.data;
  },

  generatePythonAsset: async (params: PythonAssetParams): Promise<TemplateResponse> => {
    const response = await api.post<TemplateResponse>('/templates/python-asset', params);
    return response.data;
  },

  generateSQLAsset: async (params: SQLAssetParams): Promise<TemplateResponse> => {
    const response = await api.post<TemplateResponse>('/templates/sql-asset', params);
    return response.data;
  },

  generateSchedule: async (params: ScheduleParams): Promise<TemplateResponse> => {
    const response = await api.post<TemplateResponse>('/templates/schedule', params);
    return response.data;
  },

  generateJob: async (params: JobParams): Promise<TemplateResponse> => {
    const response = await api.post<TemplateResponse>('/templates/job', params);
    return response.data;
  },

  generateSensor: async (params: SensorParams): Promise<TemplateResponse> => {
    const response = await api.post<TemplateResponse>('/templates/sensor', params);
    return response.data;
  },

  generateAssetCheck: async (params: AssetCheckParams): Promise<TemplateResponse> => {
    const response = await api.post<TemplateResponse>('/templates/asset-check', params);
    return response.data;
  },

  generateFreshnessPolicy: async (params: FreshnessPolicyParams): Promise<TemplateResponse> => {
    const response = await api.post<TemplateResponse>('/templates/freshness-policy', params);
    return response.data;
  },

  createPythonAsset: async (params: {
    project_id: string;
    asset_name: string;
    group_name?: string;
    description?: string;
    deps?: string[];
  }): Promise<{ message: string; file_path: string; asset_name: string }> => {
    const response = await api.post<{ message: string; file_path: string; asset_name: string }>(
      '/templates/create-python-asset',
      params
    );
    return response.data;
  },

  save: async (request: SaveTemplateRequest): Promise<{ message: string; file_path: string }> => {
    const response = await api.post<{ message: string; file_path: string }>(
      '/templates/save',
      request
    );
    return response.data;
  },

  getExamples: async (primitiveType: PrimitiveType): Promise<{ examples: any[] }> => {
    const response = await api.get<{ examples: any[] }>(
      `/templates/examples/${primitiveType}`
    );
    return response.data;
  },

  // Get installed community components
  getInstalled: async (projectId: string): Promise<{ components: InstalledComponent[] }> => {
    const response = await api.get<{ components: InstalledComponent[] }>(
      `/templates/installed/${projectId}`
    );
    return response.data;
  },

  // Get schema for an installed community component
  getInstalledComponentSchema: async (projectId: string, componentId: string): Promise<ComponentSchema> => {
    const response = await api.get<ComponentSchema>(
      `/templates/installed/${projectId}/${componentId}/schema`
    );
    return response.data;
  },
};

// Installed Community Component types
export interface InstalledComponent {
  id: string;
  name: string;
  description: string;
  component_type: string;
  category: string;
  version: string;
}

export interface ComponentSchema {
  type: string;
  name: string;
  category: string;
  description: string;
  version?: string;
  attributes: Record<string, ComponentAttribute>;
  outputs?: any[];
  dependencies?: any;
  tags?: string[];
  schema?: Record<string, any>;
  icon?: string;
  module?: string;
  'x-dagster-io'?: Record<string, any>;
}

export interface ComponentAttribute {
  type: 'string' | 'number' | 'boolean' | 'select';
  required: boolean;
  label: string;
  description: string;
  default?: any;
  placeholder?: string;
  sensitive?: boolean;
  enum?: string[];
  min?: number;
  max?: number;
}

// Primitives API
export type PrimitiveCategory = 'schedule' | 'job' | 'sensor' | 'asset_check' | 'freshness_policy';

/** A schedule or sensor as Dagster knows it. `next`: seconds. */
/** One time a schedule or sensor went off. `at` is in seconds. */
export interface PastTick { at: number; status: 'STARTED' | 'SKIPPED' | 'SUCCESS' | 'FAILURE'; why: string | null; problem: string | null; runs: Array<{ id: string; status: string }> }
export interface Automation { name: string; kind: 'schedule' | 'sensor'; on: boolean; code_location: string; repository: string; cron?: string; timezone?: string; next?: number | null; about?: string | null;
  /** Dagster's kind of sensor, how often it looks, and the steps it waits for. */
  type?: string | null; looks_every_seconds?: number | null; watches?: string[];
  /** What it starts: jobs with a name, or steps on their own. */
  jobs?: string[]; steps?: string[] }

export const automationsApi = {
  list: async (projectId: string): Promise<Automation[]> => (await api.get(`/automations/${projectId}`)).data.automations,
  past: async (projectId: string, a: Automation, every = false): Promise<{ ticks: PastTick[]; looked: PastTick | null }> =>
    (await api.get(`/automations/${projectId}/past`, { params: { kind: a.kind, name: a.name, code_location: a.code_location, repository: a.repository, every } })).data,
  /** What all of them did in the last days, by kind, code location and name. */
  timeline: async (projectId: string, days: number): Promise<Record<string, PastTick[]>> => (await api.get(`/automations/${projectId}/timeline`, { params: { days } })).data.past,
  /** The tasks of a job as Dagster has loaded it, for one that is written in Python. */
  tasks: async (projectId: string, job: string, codeLocation?: string): Promise<Array<{ id: string; does: string; about: string; after: string[] }>> =>
    (await api.get(`/automations/${projectId}/tasks`, { params: { job, code_location: codeLocation } })).data.tasks,
  turn: async (projectId: string, a: Pick<Automation, 'kind' | 'name' | 'code_location'>, on: boolean): Promise<{ on: boolean }> =>
    (await api.post(`/automations/${projectId}/turn`, { kind: a.kind, name: a.name, code_location: a.code_location, on })).data,
  changeWhen: async (projectId: string, a: Automation, cron: string, timezone: string): Promise<{ pull_request: string; number: number }> =>
    (await api.post(`/automations/${projectId}/when`, { name: a.name, code_location: a.code_location, now: a.cron, cron, timezone })).data,
};

export interface PrimitiveItem {
  name: string;
  file: string;
  description: string;
  [key: string]: any; // Additional fields based on type
}

export interface PrimitivesListResponse {
  project_id: string;
  category: PrimitiveCategory;
  primitives: PrimitiveItem[];
  total: number;
}

export interface AllPrimitivesResponse {
  project_id: string;
  primitives: {
    schedules: PrimitiveItem[];
    jobs: PrimitiveItem[];
    sensors: PrimitiveItem[];
    asset_checks: PrimitiveItem[];
    freshness_policies?: PrimitiveItem[];
  };
}

export interface PrimitiveDetailsResponse {
  project_id: string;
  category: PrimitiveCategory;
  primitive: PrimitiveItem & { code: string };
}

export interface StatisticsResponse {
  project_id: string;
  statistics: {
    schedules: number;
    jobs: number;
    sensors: number;
    asset_checks: number;
    total: number;
  };
}

// Dagster UI API
export interface DagsterUIStatus {
  running: boolean;
  url: string;
  port: number;
  pid?: number;
}

/** Poll status until the project's dev server is listening (up to ~3 minutes; first loads on Windows can be slow). */
export async function waitForDagsterUI<T extends { url: string; port: number; pid: number }>(projectId: string, fallback: T): Promise<T> {
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const status = await dagsterUIApi.getStatus(projectId).catch(() => null);
    if (status?.running && status.port) return { ...fallback, url: status.url, port: status.port, pid: status.pid ?? fallback.pid };
  }
  throw new Error('Dagster is taking too long to start. Check the Dagster log in the project for errors.');
}

/** A project that isn't on screen and keeps its Dagster, and what for. */
export interface StillRunning { project_id: string; busy: boolean; schedules: string[]; triggers: string[] }

export const dagsterUIApi = {
  /** Says which project is on screen; the others stop after a few minutes, except these. */
  stillRunning: async (onScreen?: string): Promise<StillRunning[]> =>
    (await api.get<StillRunning[]>('/dagster-ui/still-running', { params: { on_screen: onScreen } })).data,

  getStatus: async (projectId: string): Promise<DagsterUIStatus> => {
    const response = await api.get<DagsterUIStatus>(`/dagster-ui/status/${projectId}`);
    return response.data;
  },

  start: async (projectId: string): Promise<{ message: string; url: string; port: number; pid: number }> => {
    const response = await api.post<{ message: string; url: string; port: number; pid: number; starting?: boolean }>(
      `/dagster-ui/start/${projectId}`
    );
    // A dev server for this project is already on its way up (the backend no longer spawns a second one beside it):
    // wait for it instead of returning without an address.
    if (response.data.starting) return waitForDagsterUI(projectId, response.data);
    return response.data;
  },

  stop: async (projectId: string): Promise<{ message: string; pid: number }> => {
    const response = await api.post<{ message: string; pid: number }>(
      `/dagster-ui/stop/${projectId}`
    );
    return response.data;
  },
};


// DBT Adapters API
export interface AdapterInfo {
  adapter_type: string;
  required: boolean;
  installed: boolean;
  package_name: string;
  version?: string | null;
}

export interface AdapterStatusResponse {
  project_id: string;
  adapters: AdapterInfo[];
  dbt_project_path?: string | null;
}

export interface InstallAdapterResponse {
  success: boolean;
  message: string;
  stdout: string;
  stderr: string;
}

export const dbtAdaptersApi = {
  getStatus: async (projectId: string): Promise<AdapterStatusResponse> => {
    const response = await api.get<AdapterStatusResponse>(`/dbt-adapters/${projectId}/status`);
    return response.data;
  },

  install: async (projectId: string, adapterType: string): Promise<InstallAdapterResponse> => {
    const response = await api.post<InstallAdapterResponse>(
      `/dbt-adapters/${projectId}/install`,
      { adapter_type: adapterType }
    );
    return response.data;
  },
};

export interface IntegrationStatusResponse {
  package: string;
  installed: boolean;
  version?: string | null;
}

export interface InstallIntegrationResponse {
  success: boolean;
  message: string;
  stdout: string;
  stderr: string;
}

export const integrationsApi = {
  getStatus: async (projectId: string, packageName: string): Promise<IntegrationStatusResponse> => {
    const response = await api.get<IntegrationStatusResponse>(`/integrations/${projectId}/status/${packageName}`);
    return response.data;
  },

  install: async (projectId: string, packageName: string): Promise<InstallIntegrationResponse> => {
    const response = await api.post<InstallIntegrationResponse>(
      `/integrations/${projectId}/install`,
      { package: packageName }
    );
    return response.data;
  },
};

export interface DefinitionJob {
  name: string;
  description: string;
  source: string | null;
}

export interface DefinitionSchedule {
  name: string;
  cron_schedule: string;
  source: string | null;
}

export interface DefinitionSensor {
  name: string;
  source: string | null;
}

export interface DefinitionAssetCheck {
  key: string;
  asset_key: string;
  name: string;
  additional_deps: string[];
  description: string | null;
  source: string | null;
}

export interface AllDefinitionsResponse {
  project_id: string;
  jobs: DefinitionJob[];
  schedules: DefinitionSchedule[];
  sensors: DefinitionSensor[];
  asset_checks: DefinitionAssetCheck[];
  freshness_policies?: any[];
  using_fallback?: boolean;
  validation_error?: string;
}

export interface PrimitiveSearchResult {
  found: boolean;
  file_path?: string;
  line_number?: number;
  primitive_type: string;
  name: string;
}

export const primitivesApi = {
  list: async (
    projectId: string,
    category: PrimitiveCategory
  ): Promise<PrimitivesListResponse> => {
    const response = await api.get<PrimitivesListResponse>(
      `/primitives/list/${projectId}/${category}`
    );
    return response.data;
  },

  listAll: async (projectId: string): Promise<AllPrimitivesResponse> => {
    const response = await api.get<AllPrimitivesResponse>(`/primitives/list/${projectId}`);
    return response.data;
  },

  getDetails: async (
    projectId: string,
    category: PrimitiveCategory,
    name: string,
    assetKey?: string,
  ): Promise<PrimitiveDetailsResponse> => {
    const response = await api.get<PrimitiveDetailsResponse>(
      `/primitives/details/${projectId}/${category}/${encodeURIComponent(name)}`,
      { params: assetKey ? { asset_key: assetKey } : undefined },
    );
    return response.data;
  },

  delete: async (
    projectId: string,
    category: PrimitiveCategory,
    name: string
  ): Promise<{ message: string }> => {
    const response = await api.delete<{ message: string }>(
      `/primitives/delete/${projectId}/${category}/${encodeURIComponent(name)}`
    );
    return response.data;
  },

  getStatistics: async (projectId: string): Promise<StatisticsResponse> => {
    const response = await api.get<StatisticsResponse>(`/primitives/statistics/${projectId}`);
    return response.data;
  },

  getAllDefinitions: async (projectId: string): Promise<AllDefinitionsResponse> => {
    const response = await api.get<AllDefinitionsResponse>(`/primitives/definitions/${projectId}`);
    return response.data;
  },

  searchPrimitiveDefinition: async (
    projectId: string,
    primitiveType: string,
    name: string
  ): Promise<PrimitiveSearchResult> => {
    const response = await api.get<PrimitiveSearchResult>(
      `/primitives/definitions/${projectId}/search/${primitiveType}/${name}`
    );
    return response.data;
  },
};

// Environment Variables API
export interface EnvVariable {
  key: string;
  value: string;
  is_sensitive: boolean;
}

export interface EnvVarsResponse {
  variables: EnvVariable[];
}

// Mirrors Dagster+'s SecretScopesInput -- distinct from location_names,
// which further restricts to specific code locations within whichever of
// these scopes is chosen.
export interface CloudSecretScopes {
  full_deployment_scope: boolean;
  all_branch_deployments_scope: boolean;
  specific_branch_deployment_scope: string | null;
  local_deployment_scope: boolean;
}

export interface CloudEnvVariable extends EnvVariable {
  id: string;
  scopes: CloudSecretScopes;
  location_names: string[];
  can_edit: boolean;
  can_view: boolean;
}

/** What became of a project's keys: names only. `still_needed` are the ones a person has to add in Dagster+. */
export interface SentKeys { sent: string[]; kept: string[]; still_needed: string[]; problem: string | null }

/** `here`: whether this project has it on this computer, and with the same value. `for_local`: Dagster+ says it is meant for working locally. */
export interface KeyToBring { name: string; here: 'no' | 'same' | 'other'; for_local: boolean; used: boolean; can_view: boolean }

export const envVarsApi = {
  /** The names of the keys this project uses, and what it's called on Dagster+ once published. */
  keys: async (projectId: string, on?: { deployment: string; location_name: string }): Promise<{ keys: { name: string; filled_in: boolean }[]; location_name: string | null; /** Those that this deployment has already. */ there?: string[] | null }> => (await api.get(`/env/${projectId}/keys`, { params: on })).data,
  /** Put them in Dagster+, for this project only. The ones that are there already stay as they are. */
  sendKeys: async (projectId: string, body: { deployment: string; location_name: string; organization?: string; region?: string; api_token?: string }): Promise<SentKeys> =>
    (await api.post(`/env/${projectId}/send-keys`, body, { timeout: 120_000 })).data,

  get: async (projectId: string): Promise<EnvVarsResponse> => {
    const response = await api.get<EnvVarsResponse>(`/env/${projectId}`);
    return response.data;
  },

  update: async (projectId: string, variables: EnvVariable[]): Promise<{ message: string }> => {
    const response = await api.put<{ message: string }>(
      `/env/${projectId}`,
      { variables }
    );
    return response.data;
  },

  /** What a deployment has for this project, next to what is here already. Never the values. */
  toBring: async (projectId: string, deployment: string): Promise<KeyToBring[]> => (await api.get(`/env/${projectId}/bring-keys`, { params: { deployment }, timeout: 60_000 })).data.keys,
  /** Copy these into the project's .env; `onlyMissing` leaves those alone that are here already. */
  bring: async (projectId: string, deployment: string, names: string[], onlyMissing = false): Promise<string[]> => (await api.post(`/env/${projectId}/bring-keys`, { deployment, names, only_missing: onlyMissing }, { timeout: 60_000 })).data.copied,

  /** Lists only carry names; this asks for one value. */
  cloudSecretValue: async (projectId: string, secretId: string, deployment?: string): Promise<string> =>
    (await api.post(`/env/${projectId}/cloud-secrets/${encodeURIComponent(secretId)}/value`, null, { params: { deployment } })).data.value,

  createCloudSecret: async (
    projectId: string,
    key: string,
    value: string,
    scopes: CloudSecretScopes,
    locationNames: string[],
    deployment?: string,
  ): Promise<{ variables: CloudEnvVariable[] }> => {
    const response = await api.post(`/env/${projectId}/cloud-secrets`, { key, value, scopes, location_names: locationNames }, { params: { deployment } });
    return response.data;
  },

  updateCloudSecret: async (
    projectId: string,
    secretId: string,
    key: string,
    /** null keeps the value it has. */
    value: string | null,
    scopes: CloudSecretScopes,
    locationNames: string[],
    deployment?: string,
  ): Promise<{ variables: CloudEnvVariable[] }> => {
    const response = await api.put(`/env/${projectId}/cloud-secrets/${encodeURIComponent(secretId)}`, { key, value, scopes, location_names: locationNames }, { params: { deployment } });
    return response.data;
  },

  deleteCloudSecret: async (projectId: string, secretId: string, deployment?: string): Promise<{ variables: CloudEnvVariable[] }> => {
    const response = await api.delete(`/env/${projectId}/cloud-secrets/${encodeURIComponent(secretId)}`, { params: { deployment } });
    return response.data;
  },
};

// Pipelines API
export interface PipelineCreateRequest {
  name: string;
  description: string;
  asset_selection: string[];
  trigger_type: 'manual' | 'schedule' | 'sensor';
  cron_schedule?: string;
  sensor_config?: any;
}

export interface PipelineResponse {
  id: string;
  name: string;
  description: string;
  asset_selection: string[];
  trigger_type: string;
  cron_schedule?: string;
  files_created: string[];
}

export interface PipelineListItem {
  id: string;
  name: string;
  description: string;
  file?: string;
  // Only present for Dagster+ (cloud) jobs -- needed to launch one (a
  // bare job name doesn't uniquely identify a job across code locations
  // the way it does locally) and to show where it lives.
  location_name?: string;
  repository_name?: string;
  schedules?: string[];
  sensors?: string[];
}

export interface PipelinesListResponse {
  project_id: string;
  pipelines: PipelineListItem[];
  total: number;
}

export interface LaunchJobRequest {
  config?: Record<string, any>;
  tags?: Record<string, string>;
}

export interface LaunchJobResponse {
  /** Ask with it how it went (`pipelinesApi.launched`). */
  launch_id?: string | null;
  success: boolean;
  message: string;
  stdout: string;
  stderr: string;
}

// -------- Alerts (Dagster+ alert policies, authored locally) ----------
export type AlertPolicyType = 'asset' | 'run' | 'code_location' | 'automation' | 'agent_downtime' | 'insight_metric';

export interface AlertPolicy {
  name: string;
  description?: string | null;
  enabled?: boolean;
  type: AlertPolicyType;
  asset?: {
    asset_selection?: string | string[] | null;
    asset_group?: string | null;
    events?: string[];
    tags?: Record<string, string> | null;
  } | null;
  run?: {
    events?: string[];
    tags?: Record<string, string> | null;
    time_limit_seconds?: number | null;
  } | null;
  code_location?: Record<string, never> | null;
  automation?: {
    events?: string[];
    include_schedules?: boolean;
    include_sensors?: boolean;
  } | null;
  agent_downtime?: Record<string, never> | null;
  insight_metric?: {
    metric: string;
    threshold?: number | null;
    comparison?: string | null;
  } | null;
  notification_service?: {
    email?: { email_addresses: string[] } | null;
    slack?: { slack_workspace_name?: string | null; slack_channel_name: string } | null;
    ms_teams?: { ms_teams_webhook_url: string } | null;
    pagerduty?: { integration_key: string } | null;
    webhook?: { url: string; headers?: Record<string, string> | null } | null;
  };
  extra_config?: Record<string, any> | null;
}

export interface AlertsFile {
  path: string;
  policies: AlertPolicy[];
}

// Dagster+ (cloud) alert policies, fetched + edited live -- a deliberately
// simpler shape than AlertPolicy above (see the backend's CloudAlertsFile
// docstring for why it isn't forced into that one). `document` is the raw
// per-policy config in the exact shape Dagster+'s save mutation expects
// back -- editing means handing this same object back, tweaked.
export interface CloudAlertPolicy {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  event_types: string[];
  notification_type: string | null;
  target_types: string[];
  source?: string | null;
  is_code_backed: boolean;
  muted_until: number | null;
  document: Record<string, any> | null;
}

export interface CloudAlertsFile {
  path: string;
  policies: CloudAlertPolicy[];
  is_cloud: true;
}

export const alertsApi = {
  list: async (projectId: string): Promise<AlertsFile | CloudAlertsFile> => {
    const r = await api.get(`/projects/${projectId}/alerts`);
    return r.data as AlertsFile | CloudAlertsFile;
  },
  save: async (projectId: string, policies: AlertPolicy[]): Promise<AlertsFile> => {
    const r = await api.put(`/projects/${projectId}/alerts`, { policies });
    return r.data as AlertsFile;
  },
  remove: async (projectId: string, name: string): Promise<AlertsFile> => {
    const r = await api.delete(`/projects/${projectId}/alerts/${encodeURIComponent(name)}`);
    return r.data as AlertsFile;
  },
  preview: async (projectId: string, policies: AlertPolicy[]): Promise<{ yaml: string }> => {
    const r = await api.post(`/projects/${projectId}/alerts/preview`, { policies });
    return r.data as { yaml: string };
  },
  syncToCloud: async (projectId: string, confirmed: boolean): Promise<{ success: boolean; detail: string; policies_pushed: number; stdout?: string | null; stderr?: string | null }> => {
    const r = await api.post(`/projects/${projectId}/alerts/sync-to-cloud`, { confirmed });
    return r.data as any;
  },
  syncFromCloud: async (projectId: string): Promise<AlertsFile> => {
    const r = await api.post(`/projects/${projectId}/alerts/sync-from-cloud`);
    return r.data as AlertsFile;
  },
  saveCloud: async (projectId: string, document: Record<string, any>): Promise<CloudAlertsFile> => {
    const r = await api.post(`/projects/${projectId}/alerts/cloud`, { document });
    return r.data as CloudAlertsFile;
  },
  // Lets the cloud alerts UI reuse the same wizard/AlertPolicy shape the
  // local YAML editor already builds -- the backend does the translation
  // into Dagster+'s document schema (different event-type vocabulary and
  // target shape), instead of duplicating that translation here.
  saveCloudFromWizard: async (projectId: string, policy: AlertPolicy): Promise<CloudAlertsFile> => {
    const r = await api.post(`/projects/${projectId}/alerts/cloud/from-wizard`, policy);
    return r.data as CloudAlertsFile;
  },
  // Decodes an existing Dagster+ document (CloudAlertPolicy.document) back
  // into the typed AlertPolicy shape, so editing a cloud policy can open
  // the same wizard CREATE uses instead of only the raw JSON editor.
  decodeCloudDocument: async (projectId: string, document: Record<string, any>): Promise<AlertPolicy> => {
    const r = await api.post(`/projects/${projectId}/alerts/cloud/decode`, { document });
    return r.data as AlertPolicy;
  },
  removeCloud: async (projectId: string, name: string): Promise<CloudAlertsFile> => {
    const r = await api.delete(`/projects/${projectId}/alerts/cloud/${encodeURIComponent(name)}`);
    return r.data as CloudAlertsFile;
  },
  muteCloud: async (projectId: string, alertId: string, muteForSeconds: number | null): Promise<CloudAlertsFile> => {
    const r = await api.post(`/projects/${projectId}/alerts/cloud/${encodeURIComponent(alertId)}/mute`, { mute_for_seconds: muteForSeconds });
    return r.data as CloudAlertsFile;
  },
};

// -------- Runs (local dagster dev + Dagster+ GraphQL) -----------------
export interface Run {
  run_id: string;
  partition?: string | null; // the day (or other part) it was for
  job_name: string | null;
  pipeline_name: string | null;
  status: string;
  start_time: number | null;
  end_time: number | null;
  steps_succeeded: number | null;
  steps_failed: number | null;
  materializations: number | null;
  /** The first few assets the run was asked to make, and how many in all (local projects). */
  assets?: string[];
  asset_count?: number;
}

export interface NotPassed {
  asset: string;
  check: string;
  result: 'fail' | 'warn' | 'error';
  text?: string | null;
}

export interface RunsListResponse {
  runs: Run[];
  next_cursor: string | null;
  source: 'cloud' | 'local';
  error?: string | null;
}

export interface RunStep {
  step_key: string;
  status: string;
  start_time: number | null;
  end_time: number | null;
}
export interface RunMaterialization {
  asset_key: string;
  partition: string | null;
  timestamp: number | null;
  metadata: Array<{ label: string; description: string | null; type: string }>;
}
export interface StepEdge {
  from_step: string;
  to_step: string;
}
export interface RunDetail {
  run_id: string;
  partition?: string | null; // the day (or other part) it was for
  job_name: string | null;
  pipeline_name: string | null;
  status: string;
  start_time: number | null;
  end_time: number | null;
  run_config_yaml: string | null;
  tags: Record<string, string>;
  steps: RunStep[];
  step_edges: StepEdge[];
  materializations: RunMaterialization[];
  steps_succeeded: number | null;
  steps_failed: number | null;
  source: 'cloud' | 'local';
  external_url: string | null;
  assets?: string[];
  asset_count?: number;
}

// Dagster+ Custom Metrics + threshold alerts.
export const metricsApi = {
  list: async (projectId: string): Promise<{ metrics: Array<{
    id: string; metadata_key: string; display_name: string | null; description: string | null; unit_type: string | null;
  }> }> => {
    const r = await api.get(`/projects/${projectId}/custom-metrics`);
    return r.data as any;
  },
  ensure: async (projectId: string, body: {
    metadata_key: string;
    unit_type?: string;
    display_name?: string | null;
    description?: string | null;
  }): Promise<{ id: string; metadata_key: string; display_name: string | null; description: string | null; unit_type: string | null }> => {
    const r = await api.post(`/projects/${projectId}/custom-metrics/ensure`, body);
    return r.data as any;
  },
  createThresholdAlert: async (projectId: string, body: {
    name: string;
    description?: string | null;
    metadata_key: string;
    asset_key: string;
    threshold: number;
    operator?: 'GREATER_THAN' | 'LESS_THAN' | 'GREATER_THAN_OR_EQUAL' | 'LESS_THAN_OR_EQUAL';
    lookback_window_hours?: number;
    aggregation?: 'MAX' | 'MIN' | 'AVG' | 'LATEST' | 'SUM';
    notify_emails?: string[];
    notify_slack_channel?: string | null;
    notify_slack_workspace?: string | null;
    enabled?: boolean;
  }): Promise<{ id: string; name: string; enabled: boolean; event_types: string[] }> => {
    const r = await api.post(`/projects/${projectId}/alerts/metric-threshold`, body);
    return r.data as any;
  },
};

export const runsApi = {
  query: async (
    projectId: string,
    params: {
      limit?: number;
      cursor?: string | null;
      statuses?: string[] | null;
      job_name?: string | null;
      tags?: Array<{ key: string; value: string }> | null;
      code_location?: string | null;
      created_after?: number | null;
      created_before?: number | null;
      updated_after?: number | null;
    },
  ): Promise<RunsListResponse> => {
    const r = await api.post(`/projects/${projectId}/runs/query`, params);
    return r.data as RunsListResponse;
  },
  /** What happened, in plain words, or the answer to a question about the run. */
  explain: async (projectId: string, runId: string, question?: string, history: Array<{ role: 'user' | 'assistant'; content: string }> = []): Promise<{ answer: string; tools_used: string[]; read?: Array<{ file: string; line: number | null; url: string | null }>; code_note?: string | null }> =>
    (await api.post(`/projects/${projectId}/runs/${runId}/explain`, { question, history })).data,
  /** A change to one file that would fix a run that failed on Dagster+. Saves and sends nothing. */
  planFix: async (projectId: string, runId: string, said: string): Promise<{ id: string; repository: string; path: string; url: string; difference: string; why: string }> =>
    (await api.post(`/projects/${projectId}/runs/${runId}/fix/plan`, { said }, { timeout: 180_000 })).data,
  draftFix: async (projectId: string, runId: string, plan: string, title: string): Promise<Draft> => (await api.post(`/projects/${projectId}/runs/${runId}/fix/draft`, { plan, title })).data,
  /** Checks of a run that didn't pass ('fail', 'warn') or couldn't run ('error'). */
  checksNotPassed: async (projectId: string, runId: string): Promise<NotPassed[]> => {
    const r = await api.get(`/projects/${projectId}/runs/${runId}/checks-not-passed`);
    return r.data as NotPassed[];
  },
  detail: async (projectId: string, runId: string): Promise<RunDetail> => {
    const r = await api.get(`/projects/${projectId}/runs/${runId}`);
    return r.data as RunDetail;
  },
  logs: async (
    projectId: string,
    runId: string,
    params: { cursor?: string | null; limit?: number } = {},
  ): Promise<{
    events: Array<{ type_name: string; message: string | null; level: string | null; timestamp: number | null; step_key: string | null }>;
    cursor: string | null;
    has_more: boolean;
    source: string;
    error?: string | null;
  }> => {
    const search = new URLSearchParams();
    if (params.cursor) search.set('cursor', params.cursor);
    if (params.limit) search.set('limit', String(params.limit));
    const qs = search.toString();
    const r = await api.get(`/projects/${projectId}/runs/${runId}/logs${qs ? '?' + qs : ''}`);
    return r.data as any;
  },
  status: async (projectId: string, runId: string): Promise<{ run_id: string; status: string; error?: string | null }> => {
    const r = await api.get(`/projects/${projectId}/runs/${runId}/status`);
    return r.data as any;
  },
  reexecute: async (
    projectId: string,
    runId: string,
    strategy: 'ALL_STEPS' | 'FROM_FAILURE',
    stepKeys?: string[],
  ): Promise<{ success: boolean; new_run_id: string | null; status: string | null; detail: string | null }> => {
    const r = await api.post(`/projects/${projectId}/runs/${runId}/reexecute`, {
      strategy,
      step_keys: stepKeys && stepKeys.length > 0 ? stepKeys : null,
    });
    return r.data as any;
  },
  terminate: async (
    projectId: string,
    runId: string,
  ): Promise<{ success: boolean; status: string | null; detail: string | null }> => {
    const r = await api.post(`/projects/${projectId}/runs/${runId}/terminate`);
    return r.data as any;
  },
  codeLocations: async (
    projectId: string,
  ): Promise<{ code_locations: string[]; source: 'local' | 'cloud' }> => {
    const r = await api.get(`/projects/${projectId}/runs/code-locations`);
    return r.data as any;
  },
  jobNames: async (
    projectId: string,
  ): Promise<{ job_names: string[]; source: 'local' | 'cloud' }> => {
    const r = await api.get(`/projects/${projectId}/runs/job-names`);
    return r.data as any;
  },
  tagKeys: async (projectId: string): Promise<{ tag_keys: string[] }> => {
    const r = await api.get(`/projects/${projectId}/runs/tag-keys`);
    return r.data as any;
  },
  tagValues: async (projectId: string, key: string): Promise<{ key: string; values: string[] }> => {
    const r = await api.get(`/projects/${projectId}/runs/tag-values`, { params: { key } });
    return r.data as any;
  },
};

export const pipelinesApi = {
  /** How a run that was started in the background is doing. `started` is false when it never got as far as a run. */
  launched: async (projectId: string, launchId: string): Promise<{ state: 'running' | 'ok' | 'failed'; started: boolean; stdout: string; stderr: string }> =>
    (await api.get(`/pipelines/${projectId}/launches/${launchId}`)).data,
  create: async (projectId: string, pipeline: PipelineCreateRequest): Promise<PipelineResponse> => {
    const response = await api.post<PipelineResponse>(
      `/pipelines/create/${projectId}`,
      pipeline
    );
    return response.data;
  },

  list: async (projectId: string): Promise<PipelinesListResponse> => {
    const response = await api.get<PipelinesListResponse>(`/pipelines/list/${projectId}`);
    return response.data;
  },

  getDetails: async (projectId: string, pipelineName: string): Promise<any> => {
    const response = await api.get(`/pipelines/details/${projectId}/${pipelineName}`);
    return response.data;
  },

  getSensorTypes: async (projectId: string): Promise<any> => {
    const response = await api.get(`/pipelines/sensor-types/${projectId}`);
    return response.data;
  },

  launch: async (
    projectId: string,
    jobName: string,
    config?: Record<string, any>,
    tags?: Record<string, string>,
    // Only meaningful for Dagster+ (cloud) jobs -- see PipelineItem's
    // location_name/repository_name, which a cloud job list result carries
    // and a local one doesn't.
    locationName?: string,
    repositoryName?: string,
    // Required when the job's own assets are partitioned -- `dg launch
    // --job` rejects a partitioned job with no partition the same way it
    // does a partitioned asset (confirmed live).
    partition?: string,
  ): Promise<LaunchJobResponse> => {
    const response = await api.post<LaunchJobResponse>(
      `/pipelines/${projectId}/${jobName}/launch`,
      { config, tags, location_name: locationName, repository_name: repositoryName, partition }
    );
    return response.data;
  },
};

// ============================================================================
// Partition & Backfill Types and API
// ============================================================================

export interface PartitionDef {
  type: string;
  partition_keys?: string[];
  partition_count?: number;
  start_date?: string;
  end_date?: string;
  cron_schedule?: string;
  date_format?: string;
  timezone?: string;
  sample_note?: string;
}

export interface PartitionInfoResponse {
  asset_key: string;
  is_partitioned: boolean;
  partitions_def?: PartitionDef | null;
}

/** One thing a step can be told for a single run. */
export interface RunSetting {
  name: string;
  kind: 'text' | 'whole' | 'number' | 'yes_no' | 'choice' | 'list' | 'other';
  description?: string | null;
  required: boolean;
  default?: unknown;
  choices?: string[] | null;
}

export interface StepRunSettings {
  asset_key: string;
  op_name: string;
  fields: RunSetting[];
}

export interface BackfillRequest {
  asset_keys: string[];
  partition_selection?: string[] | null;
  partition_range?: {
    start: string;
    end: string;
  } | null;
  /** Several ranges -- one launch each, however many partitions they span. */
  partition_ranges?: { start: string; end: string }[] | null;
  /** Steps that need only some of the partitions asked for, and which. */
  asset_ranges?: Record<string, { start: string; end: string }[]> | null;
  config?: Record<string, any> | null;
  tags?: Record<string, string> | null;
}

export interface BackfillResponse {
  success: boolean;
  message: string;
  stdout: string;
  stderr: string;
  /** Handle for getBackfillStatus: the launch runs in the background, so `success` only means accepted. */
  backfill_id?: string | null;
  launches?: number | null;
  /** "dagster" = a real Dagster backfill (parallel, dependency-ordered); "cli" = one dg launch per partition. */
  engine?: 'dagster' | 'cli' | null;
}

export const partitionsApi = {
  getPartitionInfo: async (projectId: string, assetKey: string): Promise<PartitionInfoResponse> => {
    const response = await api.get<PartitionInfoResponse>(
      `/projects/${projectId}/assets/${encodeURIComponent(assetKey)}/partitions`
    );
    return response.data;
  },

  /** Best-effort "does this asset need a partition to materialize" check --
   *  every single-asset quick-materialize button (Run to here, the node's
   *  own materialize action, ...) needs this same check before calling
   *  materialize() with no partition, which `dg launch` rejects outright
   *  ("Asset has partitions, but no '--partition' option was provided") for
   *  any asset that has one. A lookup failure returns false rather than
   *  throwing -- shouldn't block a plain, unpartitioned run from a flaky
   *  partition-info call. */
  isPartitioned: async (projectId: string, assetKey: string): Promise<boolean> => {
    try {
      const info = await partitionsApi.getPartitionInfo(projectId, assetKey);
      return !!info.is_partitioned;
    } catch {
      return false;
    }
  },

  /** Partition info for every asset from ONE project load -- per-asset
   *  getPartitionInfo calls each pay a full (7-30s) load, serialized. Also
   *  warms the backend's per-asset cache, so follow-up getPartitionInfo
   *  calls are instant. */
  getPartitionSummary: async (projectId: string): Promise<Record<string, PartitionInfoResponse>> => {
    const response = await api.get<{ assets: Record<string, PartitionInfoResponse> }>(
      `/projects/${projectId}/partitions-summary`
    );
    return response.data.assets;
  },

  /** What can be set for one run of these assets. Steps that take no run settings are left out. */
  getRunSettings: async (projectId: string, assetKeys: string[]): Promise<{ steps: StepRunSettings[] }> =>
    (await api.post<{ steps: StepRunSettings[] }>(`/projects/${projectId}/run-settings`, { asset_keys: assetKeys })).data,

  launchBackfill: async (projectId: string, request: BackfillRequest): Promise<BackfillResponse> => {
    const response = await api.post<BackfillResponse>(
      `/projects/${projectId}/backfill`,
      request
    );
    // The launch itself runs in the background (one `dg launch` per partition), so "accepted" isn't
    // "worked". Say it started, with a link to the Runs page, then report how it really went.
    if (response.data.success && response.data.backfill_id) {
      watchBackfill(projectId, response.data.backfill_id, response.data.launches ?? null, response.data.engine ?? 'cli');
    }
    return response.data;
  },

  getBackfillStatus: async (projectId: string, backfillId: string): Promise<BackfillStatus> =>
    (await api.get<BackfillStatus>(`/projects/${projectId}/backfills/${backfillId}`)).data,

  /** Per-partition materialization status matrix -- works for both local
   *  (queries the project's own `dagster dev`) and Dagster+ (cloud). */
  getPartitionStatus: async (projectId: string, assetKey: string): Promise<PartitionStatusResponse> => {
    const response = await api.get<PartitionStatusResponse>(
      `/projects/${projectId}/assets/${encodeURIComponent(assetKey)}/partition-status`
    );
    return response.data;
  },

  /** What happened to one specific partition last -- its most recent
   *  run and materialization timestamp. Fetched on click, not prefetched
   *  for the whole matrix (too expensive for assets with 1000s of keys). */
  getPartitionDetail: async (projectId: string, assetKey: string, partition: string): Promise<PartitionDetailResponse> => {
    const response = await api.get<PartitionDetailResponse>(
      `/projects/${projectId}/assets/${encodeURIComponent(assetKey)}/partitions/${encodeURIComponent(partition)}/detail`
    );
    return response.data;
  },

  /** Materialize one asset for one partition on Dagster+ (cloud). Local
   *  projects should use launchBackfill/materialize instead -- this
   *  fires a real launchRun mutation against the live deployment. */
  /** Starts a real run of one asset on Dagster+, or in the project's sandbox. Answers when it has started, not when it is done. */
  runOnDagsterPlus: async (projectId: string, assetKey: string, sandbox = false): Promise<MaterializePartitionResponse> =>
    (await api.post<MaterializePartitionResponse>(`/projects/${projectId}/assets/${assetKey.split('/').map(encodeURIComponent).join('/')}/run`, null, { params: { sandbox } })).data,
  materializePartitionCloud: async (projectId: string, assetKey: string, partition: string): Promise<MaterializePartitionResponse> => {
    const response = await api.post<MaterializePartitionResponse>(
      `/projects/${projectId}/assets/${encodeURIComponent(assetKey)}/partitions/${encodeURIComponent(partition)}/materialize`
    );
    return response.data;
  },
};

export interface PartitionKeyStatus {
  key: string;
  status: 'materialized' | 'failed' | 'materializing' | 'missing';
}

export interface PartitionStatusResponse {
  asset_key: string;
  is_partitioned: boolean;
  total: number;
  materialized: number;
  failed: number;
  materializing: number;
  missing: number;
  keys: PartitionKeyStatus[];
  truncated: boolean;
  /** Contiguous runs of missing/failed partitions over the FULL key list. */
  missing_runs?: PartitionRun[];
  failed_runs?: PartitionRun[];
  supported: boolean;
}

export interface PartitionRun {
  start: string;
  end: string;
  count: number;
}

export interface PartitionDetailResponse {
  asset_key: string;
  partition: string;
  last_run_id: string | null;
  last_run_status: string | null;
  last_run_start_time: number | null;
  last_run_end_time: number | null;
  last_materialized_at: number | null;
  last_materialization_run_id: string | null;
}

export interface MaterializePartitionResponse {
  success: boolean;
  message: string;
  run_id: string | null;
}

// Assets API
export interface DbtSteps {
  dbt_path: string;
  dbt_project: string;
  dialect: string;
  /** The unique id and the name of what the steps start from. */
  start: string;
  start_name: string;
  operations: Array<{ op: string; [field: string]: any }>;
  model: { unique_id: string; name: string } | null;
  /** The repository a change goes to as a pull request; null when the files are on this computer. */
  sent_to: string | null;
}

export interface AssetDataPreview {
  /** Whether it is a table, and not a text or a file. */
  table?: boolean;
  success: boolean;
  data: Record<string, any>[] | null;
  columns: string[] | null;
  dtypes: Record<string, string> | null;
  shape: [number, number] | null;
  row_count: number | null;
  column_count: number | null;
  error: string | null;
  sample_limit: number | null;
  /** What the step returned when that isn't a table: a dictionary, a text, a number. */
  value?: unknown;
  /** The step sends or saves something, so this is what its last run gave. Looking never runs it. */
  from_last_run?: boolean;
  /** Only the few rows a run records with its result. */
  sample?: boolean;
  /** On Dagster+, without rows: the table its last run wrote, which can be read when asked. */
  live_table?: string;
  /** When that run was. Rows read after it are good until the next one. */
  live_run?: string;
  /** Only on a saved copy (see previewSaved): when these rows were read. */
  saved_at?: string | null;
}

export interface MediaProbeResult {
  available: boolean;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  video_codec: string | null;
  has_audio: boolean | null;
  audio_codec: string | null;
  sample_rate: number | null;
  channels: number | null;
  error: string | null;
}

/** One step of a pipeline component, for the editor's step picker. */
export type MapIdea =
  | { kind: 'unused'; component: string; step: string; index: number }
  | { kind: 'twice'; component: string; step: string; index: number; what: string; places: Array<{ component: string; step: string; index: number }> }
  | { kind: 'slow'; step: string; run_id: string; seconds: number; total: number };

export interface PipelineRecipeStep {
  index: number;
  id: string;
  source_kind: string | null;
  /** What the step starts from, in words: "asset orders", "URL contacts.csv", "step clean". */
  source_label: string;
  upstream_asset_key: string | null;
  /** The project's connection it reads through. */
  connection?: string | null;
  op_count: number;
  editable: boolean;
  reason: string | null;
}

export interface PipelineRecipe {
  component_id: string;
  component_type: string | null;
  engine: 'pandas' | 'polars' | 'warehouse' | null;
  asset_name: string | null;
  /** The chosen step's upstream asset, when it reads one (null for a file/URL source or an earlier step). */
  upstream_asset_key: string | null;
  /** warehouse_pipeline only: the table it reads, its SQL dialect and connection env var. */
  upstream_table?: string | null;
  dialect?: string | null;
  database_url_env_var?: string | null;
  /** The chosen step's ops, as written. */
  operations: Array<{ op: string; [field: string]: any }>;
  shape: 'flat' | 'steps' | null;
  steps: PipelineRecipeStep[];
  step_index: number | null;
  step_id: string | null;
  source_kind: string | null;
  source_label: string | null;
  /** At least one step can be edited (the "Edit steps" button shows). */
  editable: boolean;
  reason: string | null;
}

export interface CreateTransformerRequest {
  sourceAssetKey: string;
  newAssetName: string;
  transformConfig: {
    columnsToKeep: string[] | null;
    filters: {
      column: string;
      operator: string;
      value: string;
    }[];
  };
}

export interface ResultOutputFile {
  path: string;
  kind: string;
  exists: boolean;
  size_bytes: number | null;
  modified_at: string | null;
}

export interface AssetResult {
  asset_key: string;
  files: ResultOutputFile[];
  /** Rows read from the first output file that exists; null when the asset writes no file. */
  table: {
    columns: string[];
    rows: Record<string, any>[];
    row_count: number | null;
    source_path: string;
    error: string | null;
  } | null;
  /** The asset's latest run through Designer, with the metadata it reported. For a step that makes no table, this is the result. */
  last_run?: { ts: string; status: string; rows: number | null; duration_ms: number | null; metadata: MetadataEntry[]; /** The step's settings have been changed since. */ settings_changed?: boolean | null } | null;
  /** What an AI step wrote, in full. */
  text?: string | null;
  /** It made a website: where its first page is, below API_BASE. */
  site?: string | null;
}

/** "See the result" after a run (backend/app/api/results.py). */
export interface KnowledgePassage {
  id: string;
  text: string;
  source: string;
  title: string;
  url: string | null;
  /** It kept being rated badly, so agents don't get it. */
  left_out?: boolean;
  /** Its place on the map, 0 to 1, and the ids of the passages most like it. */
  x?: number;
  y?: number;
  similar?: string[];
  /** How close it is to the question, up to 1. */
  score?: number;
}
export interface KnowledgeAnswer {
  status: 'ok' | 'empty' | 'busy' | 'unsupported' | 'error';
  error?: string;
  passages?: KnowledgePassage[];
  total?: number;
}
/** What a deployment says about its knowledge bases. `sensors`: by code location, the one that counts. */
export interface DeployedKnowledgeUse { knowledge: DeployedKnowledge[]; sensors: Record<string, { name: string; on: boolean }> }
export interface DeployedKnowledge {
  asset: string; code_location: string; passages: number | null; built: boolean;
  /** There is a step in the deployment that looks a question up in it. */
  can_ask: boolean;
  lookups: number; ratings: number; last: number | null;
  /** It leaves out what keeps being rated badly, and how many passages it does that with now. */
  learns: boolean; left_out: number;
  /** When the counting starts, if that is later than the days asked for. */
  since: number | null;
  /** Whether anything was ever counted, and whether this is all there ever was and not only the days asked for. */
  counted: boolean; all: boolean;
  /** The last ratings, newest first. null: the library there is too old to say them one by one. */
  recent: Array<{ at: string; good: boolean; passages: string[] }> | null;
  /** Passages that were part of answers rated badly. */
  wrong: Array<{ passage: string; says: string; rated: number }>;
}
/** How much a knowledge base was used, by the receipts of its lookups. */
export interface KnowledgeUse {
  asset_key: string; receipts: number; rated_receipts: number; good_receipts: number; last_retrieved_at: string | null;
  /** Passages that keep being part of answers that were no good. */
  failing_chunks: Array<{ chunk_id: string; retrievals: number; rated: number; mean_outcome: number | null }>; failing_chunk_count: number;
}
/** `old`: it has the knowledge base, but with settings from before something changed. */
export interface OutsideApp { id: string; name: string; found: boolean; connected: boolean; old: boolean }
export const knowledgeApi = {
  /** The AI apps on this computer that can ask a knowledge base, and what to paste in others. `tool` is its search tool's name. */
  outside: async (projectId: string, tool: string): Promise<{ name: string; apps: OutsideApp[]; paste: string; team: string | null; only_here: string | null }> =>
    (await api.get(`/projects/${projectId}/knowledge-base/outside/${encodeURIComponent(tool)}`, { timeout: 130_000 })).data,
  changeOutside: async (projectId: string, tool: string, app: string, connect: boolean): Promise<{ message: string; apps: OutsideApp[] }> =>
    (await api.put(`/projects/${projectId}/knowledge-base/outside/${encodeURIComponent(tool)}/${app}`, { connect }, { timeout: 130_000 })).data,
  use: async (projectId: string, days: number): Promise<{ status: 'ok' | 'empty' | 'unsupported_backend'; detail: string; knowledge_bases: KnowledgeUse[] }> =>
    (await api.get(`/projects/${projectId}/knowledge-base/health`, { params: { days } })).data,
  /** Reads a knowledge base's own store: what's in it, or the passages closest to a question. */
  read: async (projectId: string, assetKey: string, op: 'passages' | 'search' | 'warm', query = ''): Promise<KnowledgeAnswer> =>
    (await api.post<KnowledgeAnswer>(`/projects/${projectId}/knowledge-base/read`, { asset_key: assetKey, op, query }, { timeout: 200_000 })).data,
};

export const resultsApi = {
  asset: async (projectId: string, assetKey: string, limit = 50): Promise<AssetResult> =>
    (await api.get<AssetResult>(`/results/${projectId}/asset`, { params: { asset_key: assetKey, limit: String(limit) } })).data,
  /** What the last run saved, without loading the project. `success` is false when only the regular preview can tell. */
  saved: async (projectId: string, assetKey: string, limit = 50): Promise<AssetDataPreview> =>
    (await api.get<AssetDataPreview>(`/results/${projectId}/saved`, { params: { asset_key: assetKey, limit: String(limit) } })).data,
  /** Opens (or reveals) one of the asset's declared output files with the OS -- the fallback when the desktop shell can't. */
  open: async (projectId: string, assetKey: string, path: string, reveal = false): Promise<void> => {
    await api.post(`/results/${projectId}/open`, { asset_key: assetKey, path, reveal });
  },
};

export const assetsApi = {
  previewData: async (
    projectId: string,
    assetKey: string,
    opts?: { sampleLimit?: number; noCache?: boolean },
  ): Promise<AssetDataPreview> => {
    const params: Record<string, string> = {};
    if (opts?.sampleLimit) params.sample_limit = String(opts.sampleLimit);
    if (opts?.noCache) params.no_cache = 'true';
    const response = await api.get<AssetDataPreview>(
      `/assets/${projectId}/${encodeURIComponent(assetKey)}/preview`,
      { params },
    );
    return response.data;
  },

  /** The names of the database keys in the sandbox that a live table can be read with. */
  liveRowsKeys: async (projectId: string): Promise<string[]> => (await api.get(`/projects/${projectId}/live-rows/keys`)).data.keys,
  /** The table a live step says it makes, or null. */
  liveTable: async (projectId: string, assetKey: string): Promise<string | null> => (await api.get(`/projects/${projectId}/live-rows/table`, { params: { asset_key: assetKey }, timeout: 30_000 })).data.table,
  /** The first rows of a table that a live project made. */
  liveRows: async (projectId: string, table: string, key: string): Promise<AssetDataPreview> => (await api.post(`/projects/${projectId}/live-rows`, { table, key }, { timeout: 120_000 })).data,
  /** The rows shown last time for this asset, at once and without running anything; null when there are none. */
  previewSaved: async (projectId: string, assetKey: string, sampleLimit: number): Promise<AssetDataPreview | null> => {
    const { data } = await api.get<AssetDataPreview>(
      `/assets/${projectId}/${encodeURIComponent(assetKey)}/preview`,
      { params: { sample_limit: String(sampleLimit), saved: 'true' } },
    );
    return data.success ? data : null;
  },

  /** List up to `limit` files matching a raw fsspec path/glob directly --
   *  no Dagster involved, so it works before the source asset has ever
   *  been materialized. Powers the document preview in the Document
   *  Extraction wizard's config step. */
  sampleFiles: async (
    projectId: string,
    path: string,
    limit = 6,
  ): Promise<{ files: { path: string; name: string }[]; error?: string }> => {
    const response = await api.get<{ files: { path: string; name: string }[]; error?: string }>(
      `/assets/${projectId}/sample-files`,
      { params: { path, limit: String(limit) } },
    );
    return response.data;
  },

  /** Real ffprobe metadata (duration/resolution/fps/codecs) for one local
   *  video/audio file -- powers the "analyze and suggest" banner in the
   *  video/audio config steps. `available: false` (with `error`) when
   *  ffprobe isn't installed or the path isn't a local file it can read. */
  mediaProbe: async (projectId: string, path: string): Promise<MediaProbeResult> => {
    const response = await api.get<MediaProbeResult>(
      `/assets/${projectId}/media-probe`,
      { params: { path } },
    );
    return response.data;
  },

  /** Read up to `limit` rows straight from a raw CSV/JSON/Parquet file --
   *  no Dagster involved, so it works before the source asset has ever
   *  been materialized. Powers the Classification wizard's config step
   *  preview for tabular (non-image) sources. */
  sampleRows: async (
    projectId: string,
    path: string,
    limit = 8,
  ): Promise<{ columns: string[]; rows: Record<string, any>[]; error?: string }> => {
    const response = await api.get<{ columns: string[]; rows: Record<string, any>[]; error?: string }>(
      `/assets/${projectId}/sample-rows`,
      { params: { path, limit: String(limit) } },
    );
    return response.data;
  },

  /** The first rows of a file that isn't a step yet, and how it has to be read: {delimiter: ';'} for one saved by a German Excel. */
  peekFile: async (projectId: string, path: string, delimiter?: string, encoding?: string): Promise<{ columns: string[]; rows: Record<string, any>[]; error?: string; read_as?: { delimiter?: string; encoding?: string } }> =>
    (await api.get(`/assets/${projectId}/sample-rows`, { params: { path, limit: '5', find_out: 'true', ...(delimiter ? { delimiter } : {}), ...(encoding ? { encoding } : {}) } })).data,

  createTransformerAsset: async (projectId: string, request: CreateTransformerRequest): Promise<Project> => {
    const response = await api.post<Project>(
      `/assets/${projectId}/create-transformer`,
      request
    );
    return response.data;
  },

  /** Save a Transform-editor recipe as a new polars_pipeline asset (`upstream_asset_key` + `operations`). */
  createPipelineAsset: async (
    projectId: string,
    request: { sourceAssetKey: string; newAssetName: string; operations: Array<Record<string, any>>; engine?: 'polars' | 'warehouse'; check_later?: boolean },
  ): Promise<Project> => {
    const response = await api.post<Project>(`/assets/${projectId}/create-pipeline`, request, { timeout: 15 * 60 * 1000 });
    return response.data;
  },

  /** Whether an upstream asset lives in a warehouse, and the table / SQL dialect / connection env var a new
   *  warehouse_pipeline on it would use. `supported` false (with `reason`) keeps the SqlTransformer path. */
  getWarehouseTarget: async (projectId: string, assetKey: string): Promise<{
    warehouse: boolean; table: string | null; dialect: string | null; database_url_env_var: string | null;
    supported: boolean; reason: string | null;
  }> => {
    const response = await api.get(`/assets/${projectId}/warehouse-target`, { params: { asset_key: assetKey } });
    return response.data;
  },

  /** A pandas_pipeline / polars_pipeline / warehouse_pipeline component's steps, for "Edit steps". */
  getPipelineRecipe: async (projectId: string, componentId: string, step?: number): Promise<PipelineRecipe> => {
    const response = await api.get<PipelineRecipe>(`/assets/${projectId}/pipeline-recipe/${encodeURIComponent(componentId)}`,
      step === undefined ? undefined : { params: { step: String(step) } });
    return response.data;
  },

  /** Save edited steps into the component's own defs.yaml, in place. */
  updatePipelineRecipe: async (projectId: string, componentId: string, operations: Array<Record<string, any>>, stepIndex?: number): Promise<Project> => {
    const response = await api.put<Project>(`/assets/${projectId}/pipeline-recipe/${encodeURIComponent(componentId)}`, { operations, stepIndex });
    return response.data;
  },

  /** Have one step read through another of the project's connections. */
  useStepConnection: async (projectId: string, componentId: string, stepIndex: number, connection: string): Promise<Project> =>
    (await api.put<Project>(`/assets/${projectId}/pipeline-recipe/${encodeURIComponent(componentId)}/connection`, { stepIndex, connection })).data,

  /** What could be simpler in a project, from its files and its last runs. */
  mapIdeas: async (projectId: string): Promise<MapIdea[]> => (await api.get<{ ideas: MapIdea[] }>(`/assets/${projectId}/map-ideas`)).data.ideas,
  /** Take out a step whose rows nothing uses. */
  removeUnusedStep: async (projectId: string, componentId: string, step: string): Promise<Project> =>
    (await api.delete<Project>(`/assets/${projectId}/pipeline-recipe/${encodeURIComponent(componentId)}/steps/${encodeURIComponent(step)}`)).data,

  /** Pipeline ops applied by the library's own code (in the project's Python): on an upstream asset, or on one step
   *  of a pipeline component (componentId + stepIndex), whose input is built the way a run builds it. */
  previewPipelineOps: async (
    projectId: string,
    request: {
      upstreamAssetKey?: string; componentId?: string; stepIndex?: number;
      engine: 'pandas' | 'polars' | 'warehouse'; operations: Array<Record<string, any>>; sampleLimit?: number;
    },
  ): Promise<AssetDataPreview & { failed_step?: number | null }> => {
    const response = await api.post<AssetDataPreview & { failed_step?: number | null }>(
      `/assets/${projectId}/pipeline-preview`, request, { timeout: 3 * 60 * 1000 },
    );
    return response.data;
  },

  /** Start a SQL transform straight from a resource or a bare connection
   *  string -- no existing Dagster asset needed, unlike createTransformerAsset
   *  above. Always writes a SqlTransformerComponent (a raw SQL source is
   *  definitionally warehouse-backed). Set exactly one of resourceKey /
   *  connectionUrlEnvVar. transformConfig is loosely typed to match the
   *  same real backend TransformConfig shape createTransformerAsset's
   *  caller already casts around (see DataPreviewModal). */
  createSqlSourceTransformer: async (projectId: string, request: {
    sourceSql: string;
    resourceKey?: string;
    connectionUrlEnvVar?: string;
    newAssetName: string;
    transformConfig: Record<string, any>;
  }): Promise<Project> => {
    const response = await api.post<Project>(
      `/assets/${projectId}/create-sql-transformer`,
      request
    );
    return response.data;
  },

  /** Join two existing DataFrame assets via the community dataframe_join
   *  component. Set exactly one of `on` or `leftOn`+`rightOn`. */
  createJoinAsset: async (projectId: string, request: {
    leftAssetKey: string;
    rightAssetKey: string;
    newAssetName: string;
    how: 'inner' | 'left' | 'right' | 'outer' | 'cross';
    on?: string[];
    leftOn?: string[];
    rightOn?: string[];
    suffixes?: string[];
    keepColumns?: string[];
    rename?: Record<string, string>;
    // Real, unrenamed upstream column lists for each side -- lets the
    // backend build an unambiguous SQL projection (aliasing conflicts,
    // applying rename/keepColumns) when it routes to a warehouse-native
    // join, without needing a live schema-reflection connection of its own.
    leftColumns?: string[];
    rightColumns?: string[];
  }): Promise<Project> => {
    const response = await api.post<Project>(
      `/assets/${projectId}/create-join`,
      request
    );
    return response.data;
  },

  /** Fetch the schema cache — `{asset_key: {columns: [...], dtypes: {...}}}`
   *  for every asset that's been previewed at least once. Powers the
   *  column-picker dropdowns in ComponentConfigModal so `*_column` fields
   *  don't force users to type column names blindly. */
  knownSchemas: async (
    projectId: string,
  ): Promise<Record<string, { columns: string[]; dtypes: Record<string, string> }>> => {
    const response = await api.get<Record<string, { columns: string[]; dtypes: Record<string, string> }>>(
      `/assets/${projectId}/known-schemas`,
    );
    return response.data;
  },

  /** Sifflet-style Auto Coverage. Given an asset key, returns a batch
   *  of proposed monitors (freshness / row_count anomaly / uniqueness
   *  on id-shaped columns / null_ratio per column). Deterministic
   *  heuristics; frontend shows them in a preview modal and applies
   *  the selected subset via coverageApply. */
  coverageSuggest: async (
    projectId: string,
    assetKey: string,
  ): Promise<{
    asset_key: string;
    suggestions: Array<{
      name: string;
      check_kind: string;
      description: string;
      severity: string;
      target_column: string | null;
      max_age_seconds: number | null;
      min_row_count: number | null;
      max_row_count: number | null;
      row_count_z_score: number | null;
      max_null_ratio: number | null;
      rationale: string;
      confidence: string;
    }>;
    note?: string | null;
  }> => {
    const response = await api.post(`/projects/${projectId}/assets/coverage-suggest`, {
      asset_key: assetKey,
    });
    return response.data as any;
  },

  coverageApply: async (
    projectId: string,
    assetKey: string,
    suggestions: any[],
  ): Promise<{ applied: number; drafts?: number; failed: Array<{ name: string; error: string }> }> => {
    const response = await api.post(`/projects/${projectId}/assets/coverage-apply`, {
      asset_key: assetKey,
      suggestions,
    });
    return response.data as any;
  },

  coverageSuggestBulk: async (
    projectId: string,
    assetKeys: string[],
  ): Promise<{ per_asset: Array<{ asset_key: string; suggestions: any[] }> }> => {
    const response = await api.post(`/projects/${projectId}/assets/coverage-suggest-bulk`, {
      asset_keys: assetKeys,
    });
    return response.data as any;
  },

  coverageApplyBulk: async (
    projectId: string,
    perAsset: Array<{ asset_key: string; suggestions: any[] }>,
  ): Promise<{ applied: number; drafts?: number; failed: Array<{ asset_key: string; name: string; error: string }> }> => {
    const response = await api.post(`/projects/${projectId}/assets/coverage-apply-bulk`, {
      per_asset: perAsset,
    });
    return response.data as any;
  },

  /** Heuristic column-level lineage for one asset, generated from the
   *  preview cache (name-match passthrough + derived/dropped tagging).
   *  Universal across every component in the catalog — no
   *  per-component instrumentation needed to light this up. */
  columnLineage: async (
    projectId: string,
    assetKey: string,
  ): Promise<{
    asset_key: string;
    upstream: Array<{ asset_key: string; columns: string[] }>;
    downstream: Array<{ asset_key: string; columns: string[] }>;
    columns: string[];
    dtypes: Record<string, string>;
    upstream_edges: Array<{ from_asset: string; from_column: string; to_asset: string; to_column: string; confidence: number }>;
    downstream_edges: Array<{ from_asset: string; from_column: string; to_asset: string; to_column: string; confidence: number }>;
    derived_columns: string[];
    dropped_from_upstream: string[];
  }> => {
    const response = await api.get(`/assets/${projectId}/column-lineage`, {
      params: { asset_key: assetKey },
    });
    return response.data as any;
  },

  /** Read the ingestion event log — every materialize and every successful
   *  preview appends a record. The Ingestions tab computes its KPIs and
   *  the trend chart client-side from this list. */
  ingestionHistory: async (
    projectId: string,
    limit: number = 1000,
    assetKey?: string,
  ): Promise<{ events: IngestionEvent[]; per_asset?: number }> => {
    // On Dagster+ this is the ingestions' runs, unless one table or file is named; `per_asset` is how many of each it has at most.
    const response = await api.get<{ events: IngestionEvent[]; per_asset?: number }>(
      `/assets/${projectId}/ingestion-history`,
      { params: { limit, asset_key: assetKey } },
    );
    return response.data;
  },

  /** Manually mark/unmark an asset as an ingestion source — overrides the
   *  Ingestions tab's automatic heuristic, which has no way to notice
   *  e.g. a plain Python asset that calls a REST API and writes to
   *  Snowflake. Works for local and cloud projects alike. */
  tagAsIngestion: async (projectId: string, assetKey: string): Promise<{ manual_ingestion_asset_keys: string[] }> => {
    const response = await api.post(`/assets/${projectId}/${encodeURIComponent(assetKey)}/tag-ingestion`);
    return response.data as any;
  },

  untagAsIngestion: async (projectId: string, assetKey: string): Promise<{ manual_ingestion_asset_keys: string[] }> => {
    const response = await api.delete(`/assets/${projectId}/${encodeURIComponent(assetKey)}/tag-ingestion`);
    return response.data as any;
  },

  /** Live Dagster+ Insights usage/cost/reliability metrics for one asset,
   *  fetched directly via MCP tools (no LLM involved) -- there's no
   *  GraphQL equivalent for this. Cloud projects only. */
  getInsightsMetrics: async (projectId: string, assetKey: string, days: number = 30): Promise<AssetInsightsResponse> => {
    const response = await api.get<AssetInsightsResponse>(
      `/assets/${projectId}/${encodeURIComponent(assetKey)}/insights-metrics`,
      { params: { days } },
    );
    return response.data;
  },

  /** Deploy-over-deploy diff history for one asset's definition.
   *  Dagster+ only, and plan-gated on Dagster+'s side -- `available:
   *  false` means "not offered for this org", not an error. */
  getChangeHistory: async (projectId: string, assetKey: string, limit: number = 50): Promise<AssetChangeHistoryResponse> => {
    const response = await api.get<AssetChangeHistoryResponse>(
      `/assets/${projectId}/${encodeURIComponent(assetKey)}/change-history`,
      { params: { limit } },
    );
    return response.data;
  },

  /** Deployment-wide Insights metrics -- the top-level view before
   *  drilling into a specific asset. Direct MCP call, no LLM. */
  getDeploymentInsights: async (projectId: string, days: number = 30): Promise<DeploymentInsightsResponse> => {
    const response = await api.get<DeploymentInsightsResponse>(
      `/assets/${projectId}/insights/deployment`,
      { params: { days } },
    );
    return response.data;
  },

  /** Per-asset breakdown for one metric across every asset, sorted
   *  highest first -- powers the "top assets by ..." drill-down list. */
  getInsightsBreakdown: async (projectId: string, metricName: string, days: number = 30): Promise<AssetBreakdownResponse> => {
    const response = await api.get<AssetBreakdownResponse>(
      `/assets/${projectId}/insights/breakdown`,
      { params: { metric_name: metricName, days } },
    );
    return response.data;
  },

  /** Per-job breakdown for one metric across every job in the
   *  deployment, sorted highest first -- powers the "top jobs by ..."
   *  cards. */
  getJobInsightsBreakdown: async (projectId: string, metricName: string, days: number = 30): Promise<JobBreakdownResponse> => {
    const response = await api.get<JobBreakdownResponse>(
      `/assets/${projectId}/insights/job-breakdown`,
      { params: { metric_name: metricName, days } },
    );
    return response.data;
  },

  /** Live Dagster+ Insights metrics for a single job over a trailing
   *  window -- the job-level counterpart to getInsightsMetrics. */
  getJobInsightsMetrics: async (projectId: string, jobName: string, days: number = 30): Promise<JobInsightsResponse> => {
    const response = await api.get<JobInsightsResponse>(
      `/assets/${projectId}/insights/job-metrics`,
      { params: { job_name: jobName, days } },
    );
    return response.data;
  },
  // Materialization / observation events. Powers the Activity tab.
  // Backend dispatches to Dagster+ or local `dg dev` GraphQL based on
  // project kind. Same event shape either way.
  getAssetEvents: async (
    projectId: string,
    assetKey: string,
    limit: number = 200,
  ): Promise<{ events: Array<{ ts: string; kind: string; message?: string | null; run_id?: string | null; partition?: string | null; step_key?: string | null; metadata?: Array<{ label: string; type: string; value: any; description?: string | null }> }> }> => {
    const r = await api.get(`/assets/${projectId}/${encodeURIComponent(assetKey)}/events`, { params: { limit } });
    return r.data as any;
  },

  // Partition list + per-key status. Powers the Partitions tab.
  getAssetPartitions: async (
    projectId: string,
    assetKey: string,
    limit: number = 500,
  ): Promise<{
    partitions: Array<{
      key: string;
      status?: string | null;
      last_materialization_ts?: string | null;
      run_id?: string | null;
      step_key?: string | null;
      label?: string | null;
      description?: string | null;
      metadata?: Array<{ label: string; type: string; value: any; description?: string | null }>;
    }>;
    total_count: number;
    materialized_count: number;
    missing_count: number;
    failed_count: number;
  }> => {
    const r = await api.get(`/assets/${projectId}/${encodeURIComponent(assetKey)}/partitions`, { params: { limit } });
    return r.data as any;
  },
};

export interface JobInsightsResponse {
  job_name: string;
  window_days: number;
  metrics: AssetInsightMetric[];
}

export interface AssetInsightMetric {
  metric_name: string;
  label: string;
  unit: 'count' | 'credits' | 'ms' | 'percent' | string;
  aggregate_value: number | null;
  previous_aggregate_value: number | null;
  timestamps: number[];
  values: number[];
  // Daily values for the prior period, aligned by day-offset (not
  // calendar date) so it overlays cleanly against `values` on one chart.
  previous_values: number[];
}

export interface AssetInsightsResponse {
  asset_key: string;
  window_days: number;
  metrics: AssetInsightMetric[];
}

export interface AssetChangeEntry {
  timestamp: number;
  code_location: string;
  git_commit_hash: string | null;
  change_types: string[];
  code_version_old: string | null;
  code_version_new: string | null;
  partitions_definition_old: string | null;
  partitions_definition_new: string | null;
  dependencies_added: string[];
  dependencies_changed: string[];
  dependencies_removed: string[];
  tags_added: string[];
  tags_changed: string[];
  tags_removed: string[];
  metadata_added: string[];
  metadata_changed: string[];
  metadata_removed: string[];
}

export interface AssetChangeHistoryResponse {
  asset_key: string;
  available: boolean;
  entries: AssetChangeEntry[];
}

export interface DeploymentInsightsResponse {
  window_days: number;
  metrics: AssetInsightMetric[];
}

export interface AssetBreakdownRow {
  asset_key: string;
  value: number;
}

export interface AssetBreakdownResponse {
  metric_name: string;
  label: string;
  unit: string;
  window_days: number;
  rows: AssetBreakdownRow[];
}

/** Same curated metric catalog as the backend's _ASSET_INSIGHT_METRICS --
 *  kept in sync by hand since it's small and stable; powers the
 *  "top assets by ..." cards on the deployment-level Insights page. */
export const INSIGHTS_BREAKDOWN_METRICS: Array<{ name: string; label: string }> = [
  { name: '__dagster_dagster_credits', label: 'Dagster Credits' },
  { name: '__dagster_materializations', label: 'Materializations' },
  { name: '__dagster_execution_time_ms', label: 'Execution Time' },
  { name: '__dagster_asset_success_rate', label: 'Success Rate' },
  { name: '__dagster_run_failures', label: 'Run Failures' },
  { name: '__dagster_observations', label: 'Observations' },
  { name: '__dagster_failed_to_materialize', label: 'Failed to Materialize' },
  { name: '__dagster_step_retries', label: 'Step Retries' },
  { name: '__dagster_asset_check_errors', label: 'Check Errors' },
  { name: 'row_count', label: 'Row Count' },
  { name: '__dagster_asset_check_success_rate', label: 'Check Success Rate' },
  { name: '__dagster_freshness_pass_rate', label: 'Freshness Pass Rate' },
];

export interface JobBreakdownRow {
  job_name: string;
  code_location: string | null;
  value: number;
}

export interface JobBreakdownResponse {
  metric_name: string;
  label: string;
  unit: string;
  window_days: number;
  rows: JobBreakdownRow[];
}

/** Same catalog as the backend's _JOB_BREAKDOWN_METRICS -- job-flavored
 *  (run health/cost), reusing deployment-level metric labels since
 *  asset-only concepts (freshness, observations) don't apply to a job. */
export const INSIGHTS_JOB_BREAKDOWN_METRICS: Array<{ name: string; label: string }> = [
  { name: '__dagster_dagster_credits', label: 'Dagster Credits' },
  { name: '__dagster_materializations', label: 'Materializations' },
  { name: '__dagster_run_successes', label: 'Run Successes' },
  { name: '__dagster_run_failures', label: 'Run Failures' },
  { name: '__dagster_run_duration_ms', label: 'Run Duration' },
  { name: '__dagster_step_failures', label: 'Step Failures' },
  { name: '__dagster_failed_to_materialize', label: 'Failed to Materialize' },
  { name: '__dagster_run_queue_time_ms', label: 'Run Queue Time' },
  { name: '__dagster_observations', label: 'Observations' },
  { name: 'row_count', label: 'Row Count' },
];

export interface MetadataEntry {
  label: string;
  description: string | null;
  type: 'float' | 'int' | 'text' | 'markdown' | 'url' | 'path' | 'json' | 'bool' | 'timestamp' | 'other';
  value: string | number | boolean | null;
}

export interface IngestionEvent {
  ts: string;                          // ISO-8601 UTC
  type: 'materialize' | 'preview';
  asset_key: string;
  component?: string;
  rows?: number;
  bytes?: number;
  duration_ms?: number;
  status: 'success' | 'failure' | 'running';
  /** The Dagster run that produced this event -- only populated for
   *  Dagster+ (cloud) materializations; local materializes aren't
   *  always wrapped in a full run. */
  run_id?: string;
  /** Typed metadata Dagster attached to the materialization (row
   *  counts, a markdown summary, a dashboard link, etc.). Populated for
   *  Dagster+ (cloud) materializations, and for local ones too as of the
   *  DAGSTER_HOME pinning in materialize_assets (backend/scripts/
   *  extract_run_metadata.py normalizes both into this same shape) --
   *  local materializes from before that change won't have it. */
  metadata?: MetadataEntry[];
}

export interface AiProvidersStatus {
  openai_available: boolean;
  anthropic_available: boolean;
  any_available: boolean;
  anthropic_workspace_id_configured: boolean;
  /** Claude Code (the CLI) can plan without an API key: found on this machine, and switched on in Settings. */
  claude_code_installed: boolean;
  claude_code_version: string | null;
  claude_code_enabled: boolean;
  /** From `claude auth status`: false = installed but not signed in (planning with it would fail); null/absent = unknown. */
  claude_code_signed_in?: boolean | null;
  // A local / self-hosted OpenAI-compatible server (Ollama, LM Studio, vLLM, ...). Optional so older callers and mocks still type-check.
  local_available?: boolean;
  local_base_url?: string;
  local_model?: string;
  local_api_key_configured?: boolean;
  local_prefer?: boolean;
  /** The programs that can take Claude Code's place. At most one of them all is on. */
  other_programs?: AiProgram[];
}

export interface AiProgram {
  id: 'codex' | 'vibe' | 'opencode' | 'agy' | 'pi';
  name: string;
  found: boolean;
  /** Where to get it. */
  get: string;
  on: boolean;
  /** null = can't be told. */
  signed_in: boolean | null;
  /** Signed in, but with free models only, which Designer leaves off. `signed_in` is false then. */
  only_free?: boolean;
}

export interface ProjectNote {
  id: string;
  text: string;
  created_at: string;
}

let askingProviders: Promise<AiProvidersStatus> | null = null;
export const aiApi = {
  /** `refresh` re-checks the Claude Code sign-in now instead of using the backend's answer from the last minute. */
  providers: async (refresh = false): Promise<AiProvidersStatus> => {
    if (refresh) return (await api.get<AiProvidersStatus>('/ai/providers', { params: { refresh: true } })).data;
    // Several places ask while the app opens: one answer for all of them.
    askingProviders ??= api.get<AiProvidersStatus>('/ai/providers').then((r) => r.data).finally(() => { askingProviders = null; });
    return askingProviders;
  },
  // Pass a key to set it, or '' to clear it. Omit a field to leave that
  // provider's key untouched. Applied to the running backend immediately --
  // no restart needed.
  setKeys: async (keys: {
    openai_api_key?: string;
    anthropic_api_key?: string;
    anthropic_workspace_id?: string;
    // Local server: '' clears the URL / model / key.
    local_base_url?: string;
    local_model?: string;
    local_api_key?: string;
    local_prefer?: boolean;
    // false = apply to the running backend only, without writing the .env file (keys held in the OS keychain).
    persist?: boolean;
  }): Promise<AiProvidersStatus> => {
    const response = await api.post<AiProvidersStatus>('/ai/keys', keys);
    return response.data;
  },
  /** Facts the person confirmed about a project; given to every AI plan for it. */
  projectNotes: async (projectId: string): Promise<ProjectNote[]> =>
    (await api.get<{ notes: ProjectNote[] }>(`/ai/project-notes/${projectId}`)).data.notes,
  addProjectNote: async (projectId: string, text: string): Promise<ProjectNote[]> =>
    (await api.post<{ notes: ProjectNote[] }>(`/ai/project-notes/${projectId}`, { text })).data.notes,
  editProjectNote: async (projectId: string, noteId: string, text: string): Promise<ProjectNote[]> =>
    (await api.put<{ notes: ProjectNote[] }>(`/ai/project-notes/${projectId}/${noteId}`, { text })).data.notes,
  deleteProjectNote: async (projectId: string, noteId: string): Promise<ProjectNote[]> =>
    (await api.delete<{ notes: ProjectNote[] }>(`/ai/project-notes/${projectId}/${noteId}`)).data.notes,
  setClaudeCode: async (enabled: boolean): Promise<AiProvidersStatus> => {
    const response = await api.post<AiProvidersStatus>('/ai/claude-code', { enabled });
    return response.data;
  },
  /** Opens Claude's sign-in page in this computer's browser. Ask `providers(true)` until it is signed in. */
  signInToClaude: async (): Promise<AiProvidersStatus> => (await api.post('/ai/claude-code/sign-in')).data,
  /** The one AI program Designer's own AI uses instead of a key, or null for none. */
  setProgram: async (program: 'claude' | AiProgram['id'] | null): Promise<AiProvidersStatus> => (await api.post('/ai/program', { program })).data,
  /** Opens the program's sign-in page in this computer's browser. Ask `providers(true)` until it is signed in. */
  signInToProgram: async (program: AiProgram['id']): Promise<AiProvidersStatus> => (await api.post(`/ai/program/${program}/sign-in`)).data,
  // Local model servers already running on this machine (Ollama, LM Studio, ...).
  detectLocal: async (): Promise<{ servers: { name: string; base_url: string; models: string[] }[] }> => {
    const response = await api.get<{ servers: { name: string; base_url: string; models: string[] }[] }>('/ai/local/detect');
    return response.data;
  },
  // Models the local server reports; `baseUrl` tests a URL before it is saved.
  localModels: async (baseUrl?: string): Promise<{ models: string[]; error: string | null }> => {
    const response = await api.get<{ models: string[]; error: string | null }>('/ai/local/models', { params: baseUrl ? { base_url: baseUrl } : {} });
    return response.data;
  },
};

// Designer-managed code location — laptop-hosted Dagster subprocess that
// runs alongside a Dagster+ project as a *peer* data source. See
// backend/app/services/designer_loc_service.py.
export interface DesignerLocStatus {
  status: 'missing' | 'scaffolding' | 'installing' | 'starting' | 'ready' | 'error';
  pid: number | null;
  port: number | null;
  error: string | null;
  graphql_url: string | null;
  scaffolded: boolean;
  installed: boolean;
  log_tail: string[];
}

// Drafts — AppManagedComponent-shaped records authored against a target
// code location (customer cloud loc OR the sandbox), pending promotion
// via PR. Storage is server-side per project.
export interface Draft {
  id: string;
  project_id: string;
  location_name: string;
  deployment_name: string | null;
  component_type: string;
  component_id: string;
  attributes: string;               // YAML string
  title?: string | null;
  pieces?: Array<{ component_id: string; name: string }>;
  /** A change to a file that is there already; `attributes` then holds the lines that change. */
  edit?: { path?: string; files?: Array<{ path: string; after: string | null }> } | null;
  status: 'draft' | 'promoted';
  promoted_pr_url: string | null;
  created_at: number;
  updated_at: number;
}

export const draftsApi = {
  list: async (projectId: string): Promise<{ drafts: Draft[] }> => {
    const r = await api.get(`/projects/${projectId}/drafts`);
    return r.data as { drafts: Draft[] };
  },
  create: async (
    projectId: string,
    body: {
      location_name: string;
      deployment_name?: string | null;
      component_type: string;
      attributes: string;
      component_id?: string | null;
      title?: string;
      /** Library components that go together, in one pull request. */
      pieces?: Array<{ component_id: string; name: string; attributes: Record<string, unknown>; /** The oldest library that knows these settings. */ needs_version?: string }>;
    },
  ): Promise<Draft> => {
    const r = await api.post(`/projects/${projectId}/drafts`, body);
    return r.data as Draft;
  },
  update: async (projectId: string, draftId: string, attributes: string): Promise<Draft> => {
    const r = await api.patch(`/projects/${projectId}/drafts/${draftId}`, { attributes });
    return r.data as Draft;
  },
  remove: async (projectId: string, draftId: string): Promise<void> => {
    await api.delete(`/projects/${projectId}/drafts/${draftId}`);
  },
  promoteInfo: async (projectId: string, draftId: string): Promise<{
    available: boolean;
    mapping: { owner_repo: string; default_branch: string; defs_subdir: string; has_token: boolean } | null;
    status: 'draft' | 'promoted';
    promoted_pr_url: string | null;
    org?: string;
    location_name?: string;
    has_token?: boolean;
    suggested_repo?: string | null;
    /** Why the repository or its folder couldn't be found by itself. */
    why_not?: string | null;
  }> => {
    const r = await api.get(`/projects/${projectId}/drafts/${draftId}/promote-info`);
    return r.data as any;
  },
  /** How a draft's pull request is doing, up to its branch deployment. */
  progress: async (projectId: string, draftId: string): Promise<DraftProgress> =>
    (await api.get(`/projects/${projectId}/drafts/${draftId}/progress`)).data,
  promote: async (projectId: string, draftId: string): Promise<{
    pr_url: string;
    branch: string;
    files_written: string[];
    owner_repo: string;
    base_branch: string;
    /** Said when the pull request also moves the project to a newer component library. */
    library?: string | null;
    /** Result of the post-promote `deleteAppManagedComponent` call.
     *  `{cleared: true, deployment}` on success, `{cleared: false, reason, deployment}`
     *  on failure, `null` if the draft had no active preview state. */
    cleared_state?: {
      cleared: boolean;
      deployment?: string;
      reason?: string;
    } | null;
    /** When Designer had to rewrite the state-registry component type
     *  string to a real Python import path for defs.yaml, this records
     *  the mapping (else null). */
    rewrote_type?: { from: string; to: string } | null;
    /** Pre-promote environment check (design doc §7). Null when the
     *  promoted component declared no `consumes` in the manifest OR the
     *  introspection call failed. Otherwise contains match/miss detail. */
    resource_check?: {
      checked: boolean;
      reason?: string;
      resources_available?: string[];
      matches?: Array<{ service: string; matched_by: string }>;
      missing?: Array<{ service: string; reason: string }>;
    } | null;
  }> => {
    const r = await api.post(`/projects/${projectId}/drafts/${draftId}/promote`, null, {
      timeout: 120_000,   // clone + push can take a bit on cold cache
    });
    return r.data as any;
  },
};


// Authored — unified locations + component-types query, routes to
// Dagster+ for cloud locs and to the sandbox subprocess for the
// sandbox sentinel `__sandbox__`.
export const SANDBOX_LOCATION_NAME = '__sandbox__';

export interface DraftProgress {
  state: 'waiting' | 'building' | 'starting' | 'ready' | 'failed' | 'merged' | 'closed';
  open?: string;
  reason?: string;
  details?: string;
}

export interface AuthoredLocation {
  name: string;
  source: 'dagster_plus' | 'sandbox';
  deployment?: string | null;      // which Dagster+ deployment (long-lived or branch); null for sandbox
  authoring_supported?: boolean;   // false for cloud locs with no isAppManaged types
  repository?: string | null;      // owner/name on GitHub: changes go there as a pull request
  error?: string;
}

export interface AuthoredDeployment {
  name: string;
  id: number;
  type: 'PRODUCTION' | 'BRANCH' | string;
  status: string;
  display_name: string;            // human-friendly (branch name / PR # for branch deployments)
  branch_name: string | null;
  pull_request_url: string | null;
}

export interface ComponentTypeInfo {
  name: string;
  namespace: string | null;
  schema: any;                     // JSON Schema
  formSchema: { dataSchema: any; uiSchema: any } | null;
  isAppManaged: boolean;
  example: string | null;          // example YAML
  description: string | null;
  owners: string[] | null;
  tags: string[] | null;
}

// Promotion configuration — user-editable via the UI so no env vars
// are needed for the demo. Storage: `~/.dagster-designer/config/promotion.json`.
export interface RepoMapping {
  org: string;
  location: string;
  owner_repo: string;
  default_branch: string;
  defs_subdir: string;
  // Env vars injected into the preview `dagster dev` subprocess.
  // Non-prod values (dev warehouse, staging DB, sandbox S3, …).
  preview_env?: Record<string, string>;
}

export interface PromotionConfig {
  github_token_preview: string;
  github_token_present: boolean;
  /** "pasted" | "github_app" | "oauth_app" | "gh_cli" | "" */
  github_token_source?: string;
  github_login?: string;
  github_client_id?: string;
  mappings: RepoMapping[];
  defaults: RepoMapping[];
}

export interface GitHubSignInStatus {
  signed_in: boolean;
  login: string;
  source: string;
  device_flow_available: boolean;
  gh_cli_available: boolean;
}

export const promotionApi = {
  // Sign in with GitHub instead of pasting a token: device flow (GitHub App or OAuth App), or the GitHub CLI.
  githubStatus: async (): Promise<GitHubSignInStatus> => (await api.get('/promotion/github/status')).data,
  githubDeviceStart: async (): Promise<{ flow_id: string; user_code: string; verification_uri: string; interval: number; expires_in: number }> =>
    (await api.post('/promotion/github/device/start')).data,
  /** `missing`: signed in, but Designer's GitHub app may not open any repository yet. */
  githubAllowed: async (): Promise<{ missing: boolean; url: string }> => (await api.get('/promotion/github/allowed')).data,
  githubDevicePoll: async (flowId: string): Promise<{ status: 'pending' | 'done' | 'expired' | 'denied' | 'error'; interval?: number; login?: string; source?: string; message?: string }> =>
    (await api.post('/promotion/github/device/poll', { flow_id: flowId })).data,
  githubUseCli: async (): Promise<{ status: 'done'; login: string; source: string }> => (await api.post('/promotion/github/gh-cli')).data,
  githubSignOut: async (): Promise<void> => { await api.post('/promotion/github/sign-out'); },
  getConfig: async (): Promise<PromotionConfig> => {
    const r = await api.get('/promotion/config');
    return r.data as PromotionConfig;
  },
  // Pass `github_token: ""` to preserve the existing token, or
  // `"__CLEAR__"` to wipe it. Any other string replaces it.
  saveConfig: async (body: { github_token: string; mappings: RepoMapping[]; github_client_id?: string }): Promise<PromotionConfig> => {
    const r = await api.put('/promotion/config', body);
    return r.data as PromotionConfig;
  },
  // Validate a PAT without saving. If `github_token` is empty, the
  // saved token is tested. Pass mapping repos so fine-grained PATs
  // (which have empty scopes on `/user`) can be verified per-repo.
  testToken: async (body: { github_token: string; owner_repos: string[] }): Promise<{
    valid: boolean;
    login?: string;
    name?: string;
    scopes?: string[];
    has_repo_scope?: boolean;
    repos?: Array<{ owner_repo: string; ok: boolean; can_push?: boolean; reason?: string | null }>;
    ok_for_promote?: boolean;
    message: string;
  }> => {
    const r = await api.post('/promotion/test-token', body);
    return r.data as any;
  },
  // Scan the target repo and suggest `defs_subdir` candidates. Reads
  // `dagster_cloud.yaml` when present for an authoritative pick; falls
  // back to `**/defs/` tree scoring otherwise.
  resolveDefsSubdir: async (body: {
    owner_repo: string;
    ref: string;
    location_name: string;
  }): Promise<{
    candidates: Array<{ path: string; score: number; reason: string }>;
    total_scanned: number;
    truncated: boolean;
    authoritative_build_dir?: string | null;
    message: string;
  }> => {
    const r = await api.post('/promotion/resolve-defs-subdir', body);
    return r.data as any;
  },
  // Confirm `defs_subdir` exists as a real directory on the target branch.
  // `exists: null` = check couldn't run (no token, missing input).
  validateDefsSubdir: async (body: {
    owner_repo: string;
    ref: string;
    defs_subdir: string;
  }): Promise<{
    exists: boolean | null;
    is_dir?: boolean;
    message: string;
  }> => {
    const r = await api.post('/promotion/validate-defs-subdir', body);
    return r.data as any;
  },
  // Refresh live GitHub state for every promoted draft in the project.
  // Returns `{draft_id → {state, merged, message, ...}}` — state is
  // one of 'open' | 'closed' | 'merged' | 'deleted' | 'unknown'.
  // Enables the Drafts panel to swap "Open PR" for "Re-promote" once
  // a PR is closed without merging.
  prStatus: async (projectId: string): Promise<{
    statuses: Record<string, {
      state: 'open' | 'closed' | 'merged' | 'deleted' | 'unknown';
      merged?: boolean;
      merged_at?: string | null;
      closed_at?: string | null;
      head_sha?: string;
      base_ref?: string;
      message: string;
    }>;
    message?: string;
  }> => {
    const r = await api.post('/promotion/pr-status', { project_id: projectId });
    return r.data as any;
  },
};


// Preview runtime — git-cloned per-deployment `dagster dev` on the
// laptop. Bit-for-bit safer than "run against prod credentials" because
// env vars come from the (org, location) mapping's `preview_env`.
export type PreviewStatus =
  | 'idle'
  | 'preparing'
  | 'installing'
  | 'starting'
  | 'ready'
  | 'error';

export interface PreviewState {
  project_id: string;
  deployment_name: string;
  location_name: string;
  status: PreviewStatus;
  pid: number | null;
  port: number | null;
  worktree_path: string | null;
  error: string | null;
  graphql_url: string | null;
  webserver_url: string | null;
  files_written: string[];
  env_var_count: number;
  log_tail: string[];
}

export interface RemotePreviewState {
  kind: 'remote';
  bd_name: string;
  bd_id: number | null;
  /** True when Designer created a fresh isolated BD (slow-path).
   *  False when we attached to a pre-existing branch deployment
   *  (fast-path via `setAppManagedComponent`). Governs whether Stop
   *  deletes the BD or just detaches. */
  fresh_bd_created: boolean;
  base_deployment: string;
  location_name: string;
  webserver_url: string;
  graphql_url: string;
  drafts_applied: Array<{ draft_id: string; component_id: string }>;
  draft_count: number;
  /** Installer-driven install actions taken during this sync. Empty
   *  when no drafts required a source install (the class was already
   *  loaded on the target). When an entry has `action==='added'`, the
   *  user just gained access to a new community component on the BD
   *  without a PR. */
  installer_actions?: Array<{
    draft_id: string;
    catalog_id: string;
    action: 'added' | 'already-present' | 'no-installer' | 'error';
    message: string;
    components?: string[];
  }>;
}

export const previewApi = {
  // Idempotent: clone + worktree + apply drafts + uv sync + boot dagster dev.
  boot: async (projectId: string, deploymentName: string, locationName: string): Promise<PreviewState> => {
    const r = await api.post(`/projects/${projectId}/preview/boot`, {
      deployment_name: deploymentName,
      location_name: locationName,
    }, { timeout: 600_000 });
    return r.data as PreviewState;
  },
  // Spin up a Dagster+ Branch Deployment as the preview — no laptop
  // `dagster dev`, no docker. Reuses the base deployment's image +
  // applies drafts via `setAppManagedComponent`. Returns the BD's
  // Dagster+ webserver URL to open.
  // Fire-and-forget: kick off BD creation for a long-lived-deployment
  // target so the eventual Cloud click completes in ~1s. No-op for
  // branch targets (fast path handles those). Returns immediately;
  // actual work runs server-side in the background.
  prewarmRemote: async (projectId: string, baseDeployment: string, locationName: string): Promise<{ status: string }> => {
    const r = await api.post(`/projects/${projectId}/preview/prewarm-remote`, {
      base_deployment: baseDeployment,
      location_name: locationName,
    }, { timeout: 15_000 });
    return r.data as { status: string };
  },
  bootRemote: async (projectId: string, baseDeployment: string, locationName: string): Promise<RemotePreviewState> => {
    // Real BD creation + location update + agent image pull can take
    // 30-90s in practice; occasionally longer if the agent's warm. Give
    // the backend its full 5-minute window plus a bit of buffer.
    const r = await api.post(`/projects/${projectId}/preview/boot-remote`, {
      base_deployment: baseDeployment,
      location_name: locationName,
    }, { timeout: 480_000 });
    return r.data as RemotePreviewState;
  },
  remoteStatus: async (projectId: string): Promise<{ remote_previews: RemotePreviewState[] }> => {
    const r = await api.get(`/projects/${projectId}/preview/remote-status`);
    return r.data as { remote_previews: RemotePreviewState[] };
  },
  teardownRemote: async (projectId: string, baseDeployment: string, locationName: string): Promise<void> => {
    await api.delete(`/projects/${projectId}/preview/remote-session`, {
      params: { base_deployment: baseDeployment, location: locationName },
    });
  },
  // Explicit "Sync" — reapply the current set of drafts to an already-
  // running preview. Same as `bootRemote` semantically but the UI treats
  // it as a distinct user action so it's obvious when changes land.
  syncRemote: async (projectId: string, baseDeployment: string, locationName: string): Promise<RemotePreviewState> => {
    const r = await api.post(`/projects/${projectId}/preview/boot-remote`, {
      base_deployment: baseDeployment,
      location_name: locationName,
    }, { timeout: 120_000 });
    return r.data as RemotePreviewState;
  },
  stop: async (projectId: string, deploymentName: string, locationName: string): Promise<void> => {
    await api.post(`/projects/${projectId}/preview/stop`, {
      deployment_name: deploymentName,
      location_name: locationName,
    });
  },
  status: async (projectId: string): Promise<{ previews: PreviewState[] }> => {
    const r = await api.get(`/projects/${projectId}/preview/status`);
    return r.data as { previews: PreviewState[] };
  },
  teardown: async (projectId: string, deploymentName: string, locationName: string): Promise<void> => {
    await api.delete(`/projects/${projectId}/preview/session/${encodeURIComponent(deploymentName)}`, {
      params: { location: locationName },
    });
  },
  graphql: async (projectId: string, deploymentName: string, query: string, variables?: Record<string, any>): Promise<any> => {
    const r = await api.post(`/projects/${projectId}/preview/graphql`, {
      deployment_name: deploymentName,
      query,
      variables: variables || null,
    });
    return r.data;
  },
};


export const authoredApi = {
  deployments: async (projectId: string): Promise<{ deployments: AuthoredDeployment[] }> => {
    const r = await api.get(`/projects/${projectId}/authored/deployments`);
    return r.data as { deployments: AuthoredDeployment[] };
  },
  // Probe every deployment for authoring support (any loc with isAppManaged=true).
  // Slow first call (fans out 100+ GraphQL requests, concurrency-limited server-side),
  // subsequent calls hit the 60s cache. Returns { deploymentName -> bool }.
  /** A library component's type and form, straight from the library (nothing installed). */
  libraryType: async (projectId: string, componentId: string): Promise<{ type: string; schema: any }> =>
    (await api.get(`/projects/${projectId}/authored/library-type/${encodeURIComponent(componentId)}`)).data,
  locations: async (projectId: string, deployment?: string): Promise<{ locations: AuthoredLocation[] }> => {
    const params = deployment ? { deployment } : {};
    const r = await api.get(`/projects/${projectId}/authored/locations`, { params });
    return r.data as { locations: AuthoredLocation[] };
  },
  componentTypes: async (
    projectId: string,
    location: string,
    deployment?: string,
  ): Promise<{ types: ComponentTypeInfo[]; error?: string }> => {
    const params: Record<string, string> = { location };
    if (deployment) params.deployment = deployment;
    const r = await api.get(`/projects/${projectId}/authored/component-types`, { params });
    return r.data as { types: ComponentTypeInfo[]; error?: string };
  },
  // Community-catalog IDs already installed on the target location via
  // `community_component_installer`. Powers the picker's "already
  // installed ✓" indicator. Returns { checked: false } on sandbox or
  // when introspection fails (picker degrades to no annotation).
  installedCommunityComponents: async (
    projectId: string,
    location: string,
    deployment?: string,
  ): Promise<{
    checked: boolean;
    installed?: string[];
    installer_present?: boolean;
    reason?: string;
  }> => {
    const params: Record<string, string> = { location };
    if (deployment) params.deployment = deployment;
    const r = await api.get(`/projects/${projectId}/authored/installed-community-components`, { params });
    return r.data as any;
  },
  // Asset keys for the deployment+location the user is authoring
  // against. Populates the asset_selection picker with the RIGHT
  // asset set — not whatever the project's hydrated graph holds.
  assets: async (
    projectId: string,
    deployment?: string,
    location?: string,
  ): Promise<{ asset_keys: string[] }> => {
    const params: Record<string, string> = {};
    if (deployment) params.deployment = deployment;
    if (location) params.location = location;
    const r = await api.get(`/projects/${projectId}/authored/assets`, { params });
    return r.data as { asset_keys: string[] };
  },
  // Job / schedule / sensor names for the deployment+location. Powers
  // `job_name` / `schedule_name` / `sensor_name` pickers.
  primitives: async (
    projectId: string,
    deployment?: string,
    location?: string,
  ): Promise<{ jobs: string[]; schedules: string[]; sensors: string[] }> => {
    const params: Record<string, string> = {};
    if (deployment) params.deployment = deployment;
    if (location) params.location = location;
    const r = await api.get(`/projects/${projectId}/authored/primitives`, { params });
    return r.data as { jobs: string[]; schedules: string[]; sensors: string[] };
  },
};


export const designerLocApi = {
  status: async (projectId: string): Promise<DesignerLocStatus> => {
    const r = await api.get(`/projects/${projectId}/designer-loc/status`);
    return r.data as DesignerLocStatus;
  },
  ensure: async (projectId: string): Promise<DesignerLocStatus> => {
    // Slow the first time (scaffold + uv sync + dg dev boot).
    const r = await api.post(`/projects/${projectId}/designer-loc/ensure`, null, { timeout: 600_000 });
    return r.data as DesignerLocStatus;
  },
  stop: async (projectId: string): Promise<void> => {
    await api.post(`/projects/${projectId}/designer-loc/stop`);
  },
  // Proxy a GraphQL request to the subprocess (browser can't hit the
  // subprocess directly — no CORS).
  graphql: async (projectId: string, query: string, variables?: Record<string, any>): Promise<any> => {
    const r = await api.post(`/projects/${projectId}/designer-loc/graphql`, {
      query,
      variables: variables || null,
    });
    return r.data;
  },
  // Install a community-templates component into the sandbox via the
  // official `dagster-component` CLI (fetches template from GitHub,
  // adds Python deps). Restarts the sandbox so the new type registers.
  installCommunityComponent: async (
    projectId: string,
    componentId: string,
  ): Promise<{ component_id: string; component_type: string | null; install_stdout_tail: string[] }> => {
    const r = await api.post(`/projects/${projectId}/designer-loc/install-community/${componentId}`, null, {
      timeout: 600_000,   // CLI install can pull heavy deps
    });
    return r.data as any;
  },
  // Author a real component in the sandbox: install the package (if
  // needed) + write `defs.yaml` + hot-reload. Not a draft — direct file.
  scaffoldComponent: async (
    projectId: string,
    body: { component_type: string; attributes_yaml: string; component_id?: string | null },
  ): Promise<{ component_id: string; path: string; restarted: boolean; package: string | null }> => {
    const r = await api.post(`/projects/${projectId}/designer-loc/scaffold-component`, body, {
      timeout: 600_000,   // uv add can pull a big dep
    });
    return r.data as any;
  },
  // Every authored component instance currently in the sandbox — reads
  // straight off each defs.yaml. Powers "Promote to PR": the sandbox
  // has no target repo of its own, so promoting means creating a Draft
  // against a REAL (deployment, location) using one of these.
  listComponents: async (
    projectId: string,
  ): Promise<{ components: { component_id: string; component_type: string; attributes_yaml: string }[] }> => {
    const r = await api.get(`/projects/${projectId}/designer-loc/components`);
    return r.data as any;
  },
  // Skips git entirely — pushes the sandbox's current code straight to
  // a Dagster+ Serverless deployment. Explicitly the discouraged fast
  // path (no review, no history); use Promote to PR for anything that
  // should last.
  publishServerless: async (
    projectId: string,
    locationName?: string,
  ): Promise<{ location_name: string; deployment: string; log_tail: string[] }> => {
    const r = await api.post(`/projects/${projectId}/designer-loc/publish-serverless`, {
      location_name: locationName || null,
    }, { timeout: 900_000 });
    return r.data as any;
  },
};

// App-level settings (not per-project) -- see backend/app/core/app_settings.py
export interface AppSettings {
  fast_local_loading: boolean;
}

export const aboutApi = {
  get: async (): Promise<{ backend_version: string; commit: string | null }> => (await api.get('/about')).data,
};

// Sign in to Dagster+ through the browser -- see backend/app/api/dagster_plus_auth.py
export interface DagsterPlusSession {
  signed_in: boolean;
  organization?: string | null;
  region?: string | null;
  deployments?: string[];
  error?: string | null;
}

export const dagsterPlusAuthApi = {
  start: async (region: 'us' | 'eu'): Promise<{ login_id: string; url: string }> =>
    (await api.post('/dagster-plus/auth/start', { region })).data,
  status: async (loginId: string): Promise<{ status: string; organization?: string | null; error?: string | null }> =>
    (await api.get(`/dagster-plus/auth/login/${encodeURIComponent(loginId)}`)).data,
  /** Returns the token once, only so the desktop app can put it in the OS keychain. Never display or log it. */
  finish: async (loginId: string, persist: boolean): Promise<{ organization: string; region: string; token: string }> =>
    (await api.post(`/dagster-plus/auth/login/${encodeURIComponent(loginId)}/finish`, { persist })).data,
  cancel: async (loginId: string): Promise<void> => {
    await api.post(`/dagster-plus/auth/login/${encodeURIComponent(loginId)}/cancel`);
  },
  persist: async (): Promise<DagsterPlusSession> => (await api.post('/dagster-plus/auth/persist')).data,
  session: async (check = false): Promise<DagsterPlusSession> =>
    (await api.get('/dagster-plus/auth/session', { params: check ? { check: true } : {} })).data,
  logout: async (): Promise<DagsterPlusSession> => (await api.post('/dagster-plus/auth/logout')).data,
  /** Whether `dg plus login` left a sign-in on this computer (never the token itself). */
  cli: async (): Promise<{ available: boolean; organization?: string | null; region?: string | null }> =>
    (await api.get('/dagster-plus/auth/cli')).data,
  /** Adopt dg's sign-in. Returns the token once, only for the desktop keychain, like `finish`. */
  useCli: async (persist: boolean): Promise<{ organization: string; region: string; token: string }> =>
    (await api.post('/dagster-plus/auth/cli/use', { persist })).data,
};

export const appSettingsApi = {
  get: async (): Promise<AppSettings> => (await api.get('/app-settings')).data,
  update: async (changes: Partial<AppSettings>): Promise<AppSettings> =>
    (await api.put('/app-settings', changes)).data,
};

// "Explain / Fix with Claude Code" for failing validation -- see AiFixPanel.tsx
export interface AiFixStatus {
  claude_found: boolean;
  skill_installed: boolean;
  can_run: boolean;
  reason: string | null;
  /** Who does it, by name. */
  program?: string;
}
export interface AiFixResult {
  changes: Array<{ path: string; status: 'modified' | 'added' | 'deleted'; diff: string }>;
  valid: boolean;
  validation_error: string | null;
}

export const aiFixApi = {
  status: async (): Promise<AiFixStatus> => (await api.get('/ai-fix/status')).data,
  installSkill: async () => (await api.post('/ai/dagster-expert/install')).data,
  result: async (projectId: string, snapshotId: string): Promise<AiFixResult> =>
    (await api.get(`/projects/${projectId}/ai-fix/${snapshotId}/result`, { timeout: 300_000 })).data,
  undo: async (projectId: string, snapshotId: string): Promise<{ restored: string[] }> =>
    (await api.post(`/projects/${projectId}/ai-fix/${snapshotId}/undo`)).data,
  keep: async (projectId: string, snapshotId: string) =>
    (await api.post(`/projects/${projectId}/ai-fix/${snapshotId}/keep`)).data,
};

export default api;

export type IngestionFillResult = {
  component_id: string;
  asset_name: string;
  attributes: Record<string, unknown>;
  summary: string;
  assumptions: string[];
  needs_from_user: string[];
  dropped: string[];
};

export const ingestionAssistantApi = {
  /** Describe an ingestion in a sentence; get back the component to use and its non-secret fields pre-filled. */
  fill: async (description: string): Promise<IngestionFillResult> => {
    const response = await api.post<IngestionFillResult>('/ai/ingestion-fill', { description }, { timeout: 120_000 });
    return response.data;
  },
};

// ---- Publish monitor site (ingestion_monitor_site / asset_check_monitor_site + static_site_publish) ----
export interface MonitorSiteTargetField {
  name: string;
  label: string;
  required?: boolean;
  kind?: 'text' | 'env_var' | 'boolean' | 'select';
  default?: string | boolean;
  options?: string[];
  placeholder?: string;
  help?: string;
}
export interface MonitorSiteOptions {
  targets: Array<{ id: string; label: string; fields: MonitorSiteTargetField[]; protection: string[] }>;
  protection_modes: Record<string, { label: string; help: string }>;
  default_graphql_url: string | null;
}
export interface MonitorSiteRequest {
  site_kind: 'assets' | 'checks';
  site_name: string;
  publish_name?: string;
  group_name?: string;
  graphql_url: string;
  token_env_var: string;
  selection: { keys: string[]; groups: string[]; kinds?: string[]; key_prefixes?: string[] };
  display: {
    site_title?: string; tagline?: string; accent?: string; theme?: 'auto' | 'light' | 'dark';
    lookback_days?: number; refresh_seconds?: number; run_now?: boolean; show_preview_metadata?: boolean; band_sigmas?: number; band_off?: boolean;
  };
  target: string;
  target_config: Record<string, string | boolean>;
  public_url?: string;
  protection: {
    mode: string; password_env_var?: string; user?: string; allowed_email_domains?: string[]; allowed_emails?: string[];
    issuer?: string; client_id_env_var?: string; client_secret_env_var?: string; session_secret_env_var?: string;
    azure_tenant_id?: string; managed_by?: string;
  };
}
export const monitorSiteApi = {
  options: async (projectId: string): Promise<MonitorSiteOptions> =>
    (await api.get<MonitorSiteOptions>(`/monitor-site/${projectId}/options`)).data,
  preview: async (projectId: string, req: MonitorSiteRequest): Promise<{ yaml: string }> =>
    (await api.post<{ yaml: string }>(`/monitor-site/${projectId}/preview`, req)).data,
  create: async (projectId: string, req: MonitorSiteRequest): Promise<{ components: Array<{ name: string; type: string }>; asset_keys: string[] }> =>
    (await api.post(`/monitor-site/${projectId}`, req, { timeout: 900_000 })).data,
};

// ---- Share a table as an app (backend/app/api/share_app.py) ----
export interface AppOptions {
  /** Where this project's apps go online already. */
  hostings: Array<{ key: string; target: string }>;
  location_name: string | null;
  /** `own`: what each app has for itself there. `fields`: what all of them share. */
  targets: Array<{ id: string; label: string; own: MonitorSiteTargetField[]; fields: MonitorSiteTargetField[]; protection: string[] }>;
  protection_modes: Record<string, { label: string; help: string }>;
}
export interface ProjectApp {
  key: string; title: string; kind: string; site_type: string; reads: string[];
  /** The step its button starts. */
  runs: string | null;
  /** The step that puts it online. */
  online_key: string | null; target: string | null;
  /** Who can open it; null when that can't be read, as on Dagster+. */
  who: string | null; url: string | null;
  /** Seconds. */
  published_at: number | null; made_at: number | null;
}
export const shareAppApi = {
  apps: async (projectId: string): Promise<{ apps: ProjectApp[]; ready: boolean }> => (await api.get(`/share-app/${projectId}/apps`)).data,
  options: async (projectId: string): Promise<AppOptions> => (await api.get<AppOptions>(`/share-app/${projectId}/options`)).data,
  /** The steps to add. Nothing is added by asking. */
  plan: async (projectId: string, body: Record<string, unknown>): Promise<{ items: Array<{ component_id: string; instance_name: string; attributes: Record<string, any>; needs_version?: string }> }> =>
    (await api.post(`/share-app/${projectId}/plan`, body)).data,
};

// ---- Use from other AI apps (backend/app/api/mcp_server.py) ----

/** An AI coding app Designer can add itself to. `elsewhere`: added, but for a Designer at another address. */
export interface AiApp { id: string; name: string; found: boolean; connected: boolean; elsewhere: boolean; command: string | null; get: string }

export interface McpConnection {
  address: string;
  apps: AiApp[];
  claude_desktop_config: string;
  claude_desktop_found: boolean;
  claude_desktop_connected: boolean;
  tools: { title: string; description: string }[];
}

export const mcpApi = {
  changeApp: async (app: string, connect: boolean): Promise<AiApp[]> => (await api.put<{ apps: AiApp[] }>(`/mcp/apps/${app}`, { connect })).data.apps,
  connection: async (): Promise<McpConnection> => (await api.get<McpConnection>('/mcp/connection')).data,
  connectClaudeDesktop: async (): Promise<{ message: string }> => (await api.post<{ message: string }>('/mcp/connect-claude-desktop')).data,
};

// ---- Connections (backend/app/api/connections.py) ----

export interface Connection {
  /** What steps put in resource_key to use it. */
  connection: string;
  step: string;
  service: string;
  component_type: string;
  used_by: string[];
  keys: { name: string; filled_in: boolean }[];
  can_test: boolean;
  /** Its component in the library; missing for one written by hand. */
  catalog_id?: string | null;
}

/** One thing found in a connected account. */
export interface LookupValue { id?: string; name: string; private?: boolean; app_is_a_member?: boolean }
/** Where a service's key comes from. */
export interface KeyHelp { url: string; label: string; steps: string[] }

export interface ConnectionField {
  name: string;
  label: string;
  help: string;
  type: string;
  required: boolean;
  secret: boolean;
  long: boolean;
  default: unknown;
  options: unknown[] | null;
  /** A file on this computer. */
  path?: boolean;
  /** The path is a folder. */
  folder?: boolean;
  /** It can also be given as the name of a key that is kept somewhere else. */
  named?: boolean;
  /** What a pasted key would be called. */
  saves_as?: string;
  /** Other names it often has where it was saved before. */
  or_named?: string[];
  /** Saved like a key, but nothing to hide while typing (a host or a username). */
  open?: boolean;
  /** Rarely needed: shown under "More settings". */
  more: boolean;
  /** A secret that already has a value. The value itself is never sent here. */
  saved?: boolean;
  /** Only asked for certain answers to another field, and what to call it then. */
  visible_when?: unknown;
  label_by?: unknown;
}

export interface ConnectionElsewhere {
  project_id: string;
  project: string;
  step: string;
  connection: string;
  service: string;
  /** What agents use it for, or where it runs. Empty for other connections. */
  about: string;
  for_agents: boolean;
}

/** An MCP server the project has registered: tools its agents may use. */
export interface ToolServer {
  step: string;
  /** What agents call it. */
  name: string;
  service: string;
  /** One line on what it is. */
  about: string;
  /** The form to change it with; null when it was written by hand. */
  form: string | null;
  used_by: string[];
  /** Keys that are still empty. */
  missing: string[];
  /** Whether a project published to Dagster+ can use its sign-in; null when it has no sign-in. */
  on_dagster_plus: 'kept' | 'possible' | 'next_update' | null;
  sign_in: { form: string; url: string | null; /** Whether it was allowed to change things too; null when that isn't known. */ may_change?: boolean | null } | null;
  /** The step that renews its sign-in on Dagster+. */
  renewer: string | null;
}
export interface OfferedServer { id: string; name: string; summary: string }
export interface ServerTools {
  name?: string;
  tools?: { name: string; description: string; read_only: boolean | null; /** JSON Schema of what it takes. */ inputs?: Record<string, any> }[];
  error?: string;
}
/** A setting of a library component used inside an agent. */
export interface ComponentSetting {
  name: string; label: string; help: string; type: string; required: boolean; options: string[] | null; default: unknown;
  /** A list of plain words, such as column names. */
  text_items: boolean;
}
/** What an agent stopped for, until a person answers. */
export interface Approval { component: string; agent: string; step: string; key: string; asked_at: string | null; summary: string; preview: string; fingerprint: string; resumes: boolean; /** It was approved before, but the agent couldn't carry on. */ again?: boolean; /** Asked by an agent that keeps its questions in cloud storage, such as one on Dagster+. */ cloud?: boolean; }
/** A try of an agent: what each step has come to so far. */
export interface TryFile { id: string; name: string; type: string }
export interface AgentTry {
  id: string;
  state: 'preparing' | 'running' | 'done' | 'failed' | 'stopped';
  error: string | null;
  /** Charts and files its tools made. */
  files?: TryFile[];
  steps: Record<string, { state: 'running' | 'done' | 'skipped' | 'failed'; text?: string; cut?: boolean; tools?: string[]; cost?: number | null; /** Nothing was billed for it: it ran on a plan. `price`: what it would have cost with a key. */ plan?: boolean; price?: number | null; tokens?: number | null; /** What it made or changed in its copy of a repository. */ files?: { path: string; added: number | null; removed: number | null; text: string | null }[] | null; seconds?: number; note?: string | null; picked?: string | null; error?: string | null; /** It can be told what to change, and carries on from what it found. */ can_reply?: boolean }>;
}
/** An agent in a Dagster+ deployment. Not `complete`: steps that save nothing are missing. */
export interface DeployedAgent { name: string; code_location: string; assets: string[]; steps: Record<string, any>[]; source?: Record<string, any>; complete: boolean; /** The connections it uses besides the tools on its steps. */ uses?: string[] }

/** An agent at work in a run now. `since`: seconds. `now`: the step it is at. Its answers come when the run is over. */
export interface AgentLive { agent: string; run_id: string; since: number; now: string | null; steps: Record<string, AgentTry['steps'][string] & { since?: number; waits?: boolean }> }

/** A changed agent run in its pull request's copy, next to the live one. */
export interface CopyComparison { state: 'none' | 'running' | 'done' | 'failed'; error?: string | null; steps?: string[]; live?: AgentLastRun | null; copy?: AgentLastRun | null; open?: string | null }

/** What an agent's steps did the last time it ran. `at`: seconds. `input`: what was typed in for it. */
export interface UnsentMessage { asset: string; run_id: string; at: number; failed: number; sent: number; why: string | null }
export interface AgentLastRun { at: number; run_id: string; steps: AgentTry['steps']; input?: string | null; /** The day it ran for. */ partition?: string | null }

/** An example of what an agent gets, and what a good answer does: one thing on each line. */
export interface AgentTest { id: string; text: string; expect: string[] }
/** How a test went. `ok` null: something couldn't be checked. `before`: how it went the time before, when the test was the same. */
export interface AgentTestResult {
  ok: boolean | null; before: boolean | null; at: number; error?: string; answer: string; tools?: string[]; seconds?: number | null; cost?: number | null; plan?: boolean;
  /** Tools and steps it had to do without, because they change something. */
  left_out?: string[];
  checks: { expect: string; ok: boolean | null; why: string }[];
}
export interface AgentTests {
  tests: AgentTest[]; results: Record<string, AgentTestResult>;
  /** The agent was changed after some of them ran. */
  changed: boolean;
  /** `now` null: they run together, and Dagster only tells how they went at the end. */
  running: { now: string | null; waiting: string[] } | null; problem: string | null;
  /** Where they are kept: a step of the project that Dagster runs, or a file when its component library doesn't have that step yet. */
  kept: 'dagster' | 'file';
  /** False: Dagster can't say how they went yet. */
  ready: boolean;
}
export type AgentToolKinds = { looking: string[]; without: string[] } | null;

/** Whether a run did its job, in somebody's own opinion. */
/** `from`: where it was said, when not in Designer. */
export interface AgentRating { /** null: the only one given wasn't kept, see `lost`. */ good: boolean | null; note: string; at: string; /** Why the last one given wasn't kept. */ lost?: string; /** Somebody said it outside Designer, like in Slack. */ elsewhere?: boolean }
/** By agent (the first asset it saves), then by run. */
export type AgentRatings = Record<string, Record<string, AgentRating>>;
export interface ReceiptCall { tool: string; asked?: string; /** The start of what it gave back. */ gave?: string; more?: boolean; error?: string }
export interface ReceiptStep { id: string; asset: string; op?: string; state: 'done' | 'skipped'; text?: string; cut?: boolean; model?: string; cost: number | null; plan?: boolean; seconds?: number; tokens?: number; calls?: ReceiptCall[]; more_calls?: number; picked?: string; decided?: { yes: boolean; by?: string | null; why?: string | null } }
/** One run of an agent. `lookups`: what it looked up in the project's knowledge; `passages` are ids, the closest first. */
export interface AgentReceipt {
  run_id: string; status: string; at: number | null; started_by: string; input: string | null; partition: string | null; steps: ReceiptStep[];
  cost: number | null; cost_known: boolean; tokens: number | null; seconds: number | null; version: string | null;
  lookups: Array<{ knowledge: string; at: string; passages: string[] }>; rating: AgentRating | null;
  /** Charts and files it made that are still kept. */
  files?: TryFile[];
}

/** `rules`: sentences with a rule in them that a suggestion takes out or rewrites. No `edits`: something to set by hand. */
export interface AgentSuggestion { step: string; title: string; why: string; helps: string[]; edits: WordEdit[]; rules: string[] }
export interface AgentAdvice { found: Array<{ step: string; kind: string; text: string }>; runs: number; suggestions: AgentSuggestion[] | null; ready: boolean }

export interface PlusFinding {
  id: string; kind?: string; at?: Array<string | number>; title: string; text: string; step: string | null;
  /** It fails there. Otherwise it runs, but not as somebody would expect. */
  sure: boolean;
  /** What the button that solves it says; null when a person has to. */
  fix: string | null;
  only: 'github' | null;
}
export interface GitHubPublish { repository: string; commit: string; code_location: string; deployment: string; organization: string; region?: string; keys: SentKeys }

/** A scheduled task from Claude that can become an agent. `schedule`: cron, on the clock of `time_zone`. */
export interface ClaudeTask { id: string; name: string; prompt: string; description: string; schedule: string | null; time_zone: string | null; connectors: string[]; from: 'claude_code' | 'this_computer'; /** What starts it from outside, when it runs in Claude's cloud. */ cloud_id?: string | null; /** It has a token for that already; Claude showed it once. */ has_token?: boolean; /** The side of Claude's desktop app it runs in. */ app?: 'Code' | 'Cowork' | null; /** The folder it works in. */ folder?: string | null; /** The GitHub repository it works in, owner/name. */ repository?: string | null; /** The further account it was read from. */ account?: string | null; /** The model it runs on in Claude, when Claude says. */ model?: string | null }
/** Another Claude account on this computer than the one it is signed in to. `folder` is how a step names it. */
export interface ClaudeAccount { id: string; name: string; folder: string; email: string | null; signed_in: boolean | null }
/** Something connected to the person's Claude account. `id` starts its tools' names; `late`: signed in, but it didn't answer in time. */
export interface ClaudeConnector { id: string; name: string; state: 'ready' | 'signed_out' | 'late'; tools: string[] }
/** A folder with SKILL.md: instructions, and often files that go with them. */
export interface Skill { name: string; description: string; prompt: string; folder: string | null; files: string[] }
export const skillsApi = {
  list: async (): Promise<{ name: string; description: string; folder: string; files: number }[]> => (await api.get('/claude-tasks/skills')).data.skills,
  /** `path`: its folder, its SKILL.md, or the zip it came as. */
  read: async (path: string): Promise<Skill> => (await api.get('/claude-tasks/skill', { params: { path } })).data,
};
export const claudeTasksApi = {
  /** Which of these programs are on this computer. */
  programs: async (names: string[]): Promise<Record<string, boolean>> => (await api.get('/claude-tasks/programs', { params: { names: names.join(',') } })).data.found,
  connectors: async (account?: string): Promise<ClaudeConnector[]> => (await api.get('/claude-tasks/connectors', { params: { account }, timeout: 100_000 })).data.connectors,
  accounts: async (): Promise<ClaudeAccount[]> => (await api.get('/claude-tasks/accounts', { timeout: 60_000 })).data.accounts,
  addAccount: async (name: string): Promise<{ id: string; accounts: ClaudeAccount[] }> => (await api.post('/claude-tasks/accounts', { name }, { timeout: 60_000 })).data,
  signInAccount: async (id: string): Promise<void> => { await api.post(`/claude-tasks/accounts/${encodeURIComponent(id)}/sign-in`); },
  removeAccount: async (id: string): Promise<ClaudeAccount[]> => (await api.delete(`/claude-tasks/accounts/${encodeURIComponent(id)}`, { timeout: 60_000 })).data.accounts,
  list: async (): Promise<ClaudeTask[]> => (await api.get('/claude-tasks')).data.tasks,
  /** Asks the signed-in Claude Code for its account's scheduled tasks. */
  read: async (account?: string): Promise<{ tasks: ClaudeTask[]; found: number }> => (await api.post('/claude-tasks/read', {}, { params: { account }, timeout: 100_000 })).data,
  forget: async (id: string): Promise<ClaudeTask[]> => (await api.delete(`/claude-tasks/${encodeURIComponent(id)}`)).data.tasks,
};

export type { AgentHistory };
/** A question for a knowledge base, as the component library's knowledge_base_eval keeps it. */
export interface GoldenQuestion { question: string; expected_terms?: string[]; expected_sources?: string[] }
export interface KnowledgeAsks { golden_set: GoldenQuestion[]; k?: number; min_score?: number }
export interface KnowledgeCheckResult { question: string; found: string[]; missing: string[]; /** Null when no page was named. */ hit: boolean | null; rank: number | null; pages: string[] }
export interface KnowledgeCheckRun { at: number; run_id: string; score: number; passed: boolean; questions: number; /** Only of the newest. */ results?: KnowledgeCheckResult[] }
export interface KnowledgeCheckState {
  /** Not `ready`: Dagster is still starting. `asset`: null when nothing checks it. `failed`: the run that broke off after the last one that worked. */
  ready: boolean; asset: string | null; running?: boolean; failed?: string | null; built?: number | null; runs: KnowledgeCheckRun[];
}

/** What this project's agents remember about people. */
export interface AgentMemory {
  /** The project's component library has what it takes. */
  can: boolean;
  /** The tool an agent uses to remember. */
  server: string;
  /** Where it is kept; null when no agent remembers anything yet. */
  where: string | null;
  /** In a folder on this computer, which Dagster+ doesn't have. */
  here: boolean;
  people: { key: string; person: string; from: string; facts: { id: string; fact: string; at: number }[] }[];
  problem: string | null;
}

/** An agent's file as git has it. `version`: what its runs say they went by; null when the library can't tell. `at`: seconds. */
export interface AgentVersions {
  versions: { id: string; at: number; note: string; settings: Record<string, any>; version: string | null }[];
  /** There are older ones than these. */
  more: boolean;
  now: { at: number; settings: Record<string, any>; version: string | null };
  /** The way it is now is the newest of `versions`. */
  kept: boolean;
  can_keep: boolean;
  /** Why Designer doesn't keep each change by itself here. */
  not_by_itself: string | null;
  /** What settings can name in the project as it is now. */
  known: string[];
}

export interface AgentAsking {
  /** The project's component library has what it takes. */
  can: boolean;
  /** What goes in is what it is asked. */
  takes_questions: boolean;
  /** What the others come to it for; null when they can't. */
  about: string | null;
  /** The tool an agent uses to ask the others. */
  server: string;
  others: { component: string; about: string | null }[];
  asked_by: string[];
}

/** Templates people made from their own steps. */
export const ownTemplatesApi = {
  all: async (): Promise<PipelineTemplate[]> => (await api.get('/own-templates')).data.templates,
  save: async (template: PipelineTemplate): Promise<{ template: PipelineTemplate; left_out: string[] }> => (await api.post('/own-templates', template)).data,
  remove: async (id: string): Promise<void> => { await api.delete(`/own-templates/${id}`); },
};

export const agentsApi = {
  /** Whether Dagster can try this agent again by itself, and which of its steps would then do everything twice. */
  retries: async (projectId: string, component: string): Promise<{ can: boolean; twice: string[] }> => (await api.get(`/agents/${projectId}/retries/${encodeURIComponent(component)}`)).data,
  /** Earlier versions of an agent, from the project's git repository. */
  versions: async (projectId: string, component: string): Promise<AgentVersions> => (await api.get(`/agents/${projectId}/versions/${encodeURIComponent(component)}`, { timeout: 90_000 })).data,
  /** Keeps the agent as it is now in that repository, on this computer only. */
  keepVersion: async (projectId: string, component: string): Promise<AgentVersions> => (await api.post(`/agents/${projectId}/versions/${encodeURIComponent(component)}`, null, { timeout: 90_000 })).data,
  memory: async (projectId: string): Promise<AgentMemory> => (await api.get(`/agents/${projectId}/memory`)).data,
  /** Sets it up, or says where to keep it: empty for a folder of the project. */
  setMemory: async (projectId: string, where?: string): Promise<AgentMemory> => (await api.put(`/agents/${projectId}/memory`, { where: where ?? null }, { timeout: 180_000 })).data,
  /** Deletes one fact about a person, or everything. */
  forget: async (projectId: string, person: string, fact?: string): Promise<AgentMemory> => (await api.delete(`/agents/${projectId}/memory/${person}`, { params: { fact } })).data,
  /** Whether other agents can ask this one, and which ones it could ask. */
  asking: async (projectId: string, component: string): Promise<AgentAsking> => (await api.get(`/agents/${projectId}/asking/${encodeURIComponent(component)}`)).data,
  /** Lets the others ask it, for what `about` says. Null: no longer. */
  setAsking: async (projectId: string, component: string, body: { about: string | null; name: string }): Promise<AgentAsking> => (await api.put(`/agents/${projectId}/asking/${encodeURIComponent(component)}`, body, { timeout: 180_000 })).data,
  knowledgeChecks: async (projectId: string, asset: string, code_location?: string, signal?: AbortSignal): Promise<KnowledgeCheckState> => (await api.get(`/agents/${projectId}/knowledge-checks`, { params: { asset, code_location }, signal })).data,
  suggestKnowledgeChecks: async (projectId: string, asset: string): Promise<GoldenQuestion[]> => (await api.post(`/agents/${projectId}/knowledge-checks/suggest`, null, { params: { asset }, timeout: 180_000 })).data.questions,
  deployedKnowledgeAsks: async (projectId: string, code_location: string, asset: string): Promise<KnowledgeAsks | null> => (await api.get(`/agents/${projectId}/deployed/knowledge-checks`, { params: { code_location, asset }, timeout: 90_000 })).data.asks,
  /** Drafts these questions for a deployed knowledge base. Sends nothing. */
  draftKnowledgeChecks: async (projectId: string, code_location: string, asset: string, asks: KnowledgeAsks): Promise<Draft> => (await api.post(`/agents/${projectId}/deployed/knowledge-checks`, { code_location, asset, ...asks }, { timeout: 90_000 })).data,
  runKnowledgeChecks: async (projectId: string, code_location: string, asset: string): Promise<{ run_id: string }> => (await api.post(`/agents/${projectId}/deployed/knowledge-checks/run`, null, { params: { code_location, asset }, timeout: 180_000 })).data,
  /** Drafts the step that can ask a deployed knowledge base. Sends nothing. */
  draftKnowledgeAsk: async (projectId: string, code_location: string, asset: string): Promise<Draft> => (await api.post(`/agents/${projectId}/deployed/knowledge-ask/draft`, { code_location, asset }, { timeout: 90_000 })).data,
  /** Starts a run on Dagster+ that looks it up. `knowledgeAnswer` says how that goes. */
  askKnowledge: async (projectId: string, code_location: string, asset: string, question: string): Promise<{ run_id: string }> => (await api.post(`/agents/${projectId}/deployed/knowledge-ask`, { code_location, asset, question }, { timeout: 180_000 })).data,
  knowledgeAnswer: async (projectId: string, code_location: string, asset: string, question: string, run_id: string): Promise<{ status: 'looking' | 'done' | 'failed'; passages?: { text: string; source: string }[]; problem?: string }> =>
    (await api.get(`/agents/${projectId}/deployed/knowledge-ask`, { params: { code_location, asset, question, run_id }, timeout: 60_000 })).data,
  /** The lines another version of a live agent would change, and what the sandbox needs to try it. Sends nothing. */
  planChange: async (projectId: string, body: { code_location: string; agent: string; changes: AgentChange[] }): Promise<{ repository: string; path: string; url: string; difference: string; sandbox: { pieces?: Array<{ component_id: string; name: string; attributes: Record<string, unknown> }>; problem?: string } }> =>
    (await api.post(`/agents/${projectId}/change/plan`, body, { timeout: 90_000 })).data,
  draftChange: async (projectId: string, body: { code_location: string; agent: string; changes: AgentChange[]; title: string }): Promise<Draft> => (await api.post(`/agents/${projectId}/change/draft`, body, { timeout: 90_000 })).data,
  deployed: async (projectId: string): Promise<{ agents: DeployedAgent[] }> => (await api.get(`/agents/${projectId}/deployed`)).data,
  deployedLastRun: async (projectId: string, assets: string[], signal?: AbortSignal): Promise<AgentLastRun | null> =>
    (await api.get(`/agents/${projectId}/deployed/last-run?${new URLSearchParams(assets.map((a) => ['asset', a]))}`, { signal })).data.last,
  /** The agent's settings as its repository has them, with its instructions. */
  deployedSettings: async (projectId: string, code_location: string, agent: string): Promise<Record<string, any>> => (await api.get(`/agents/${projectId}/deployed/settings`, { params: { code_location, agent } })).data.attributes,
  /** Keeps a live agent that was edited as a whole as a draft, with only the lines that change. */
  draftDeployed: async (projectId: string, body: { code_location: string; agent: string; attributes: Record<string, unknown> }): Promise<Draft> => (await api.post(`/agents/${projectId}/deployed/draft`, body, { timeout: 90_000 })).data,
  /** Where the live agents of a project keep what they remember. `where` is null when none of them does. */
  deployedMemory: async (projectId: string, code_location: string): Promise<{ server: string; where: string | null }> => (await api.get(`/agents/${projectId}/deployed/memory`, { params: { code_location }, timeout: 60_000 })).data,
  /** Keeps what a live agent remembers, or stops remembering, as a draft. */
  draftDeployedMemory: async (projectId: string, body: { code_location: string; agent: string; steps: unknown[]; storage_uri: string }): Promise<Draft> => (await api.post(`/agents/${projectId}/deployed/memory`, body, { timeout: 90_000 })).data,
  /** Has a live agent change its last answer, in a run on Dagster+. Gives the run. */
  changeDeployed: async (projectId: string, of: { code_location: string; agent: string; step: string; words: string }): Promise<string> => (await api.post(`/agents/${projectId}/deployed/change`, of, { timeout: 200_000 })).data.run_id,
  /** Runs a live agent on Dagster+, on what was typed. Gives the run. */
  runDeployed: async (projectId: string, of: { code_location: string; agent: string; input: string; input_tag?: string }): Promise<string> => (await api.post(`/agents/${projectId}/deployed/run`, of, { timeout: 200_000 })).data.run_id,
  /** Whether a code location has a receipt store, and whether ratings given here reach it. */
  /** `sensor`: the receipt store's own. `receipts`: this agent writes them. `rates`: something there can keep a rating. */
  deployedReceipts: async (projectId: string, code_location: string, assets: string[]): Promise<{ sensor: { name: string; on: boolean } | null; receipts: boolean; rates: boolean }> =>
    (await api.get(`/agents/${projectId}/deployed/receipts?${new URLSearchParams([['code_location', code_location], ...assets.map((a) => ['asset', a])])}`)).data,
  deployedKnowledge: async (projectId: string, days: number): Promise<DeployedKnowledgeUse> => (await api.get(`/agents/${projectId}/deployed/knowledge`, { params: { days } })).data,
  /** Drafts the library parts that receipts and ratings need. Without `agent`, only the store's own sensor. */
  setUpReceipts: async (projectId: string, code_location: string, agent?: string, knowledge?: string): Promise<Draft> => (await api.post(`/agents/${projectId}/deployed/receipts`, null, { params: { code_location, agent, knowledge }, timeout: 90_000 })).data,
  compareInCopy: async (projectId: string, draftId: string): Promise<CopyComparison> => (await api.post(`/agents/${projectId}/drafts/${draftId}/compare`)).data,
  comparison: async (projectId: string, draftId: string): Promise<CopyComparison> => (await api.get(`/agents/${projectId}/drafts/${draftId}/compare`)).data,
  /** What these agents' past runs cost and how they went. Not `ready`: Dagster is still starting. */
  history: async (projectId: string, agents: Record<string, string[]>): Promise<{ agents: Record<string, AgentHistory>; ready: boolean }> => (await api.post(`/agents/${projectId}/history`, { agents }, { timeout: 90_000 })).data,
  live: async (projectId: string): Promise<{ agents: AgentLive[] }> => (await api.get(`/agents/${projectId}/live`)).data,
  lastRun: async (projectId: string, agent: string, assets: string[], inputTag?: string): Promise<{ last: AgentLastRun | null; ready: boolean }> =>
    (await api.get(`/agents/${projectId}/last-run?${new URLSearchParams([['agent', agent], ...(inputTag ? [['input_tag', inputTag]] : []), ...assets.map((a) => ['asset', a])])}`)).data,
  /** Messages with its answer that didn't go out the last time. `assets`: what it saves. */
  unsent: async (projectId: string, assets: string[]): Promise<{ messages: UnsentMessage[]; ready: boolean }> =>
    (await api.get(`/agents/${projectId}/unsent?${new URLSearchParams(assets.map((a) => ['asset', a]))}`)).data,
  /** `ready` is false while Dagster is still starting. */
  receipt: async (projectId: string, runId: string, assets: string[], inputTag?: string): Promise<{ receipt: AgentReceipt | null; ready: boolean }> =>
    (await api.get(`/agents/${projectId}/receipt?${new URLSearchParams([['run_id', runId], ...(inputTag ? [['input_tag', inputTag]] : []), ...assets.map((a) => ['asset', a])])}`)).data,
  ratings: async (projectId: string): Promise<AgentRatings> => (await api.get(`/agents/${projectId}/ratings`)).data.ratings,
  /** `good` null takes it back. */
  rate: async (projectId: string, r: { run_id: string; asset: string; good: boolean | null; note?: string; version?: string | null }): Promise<void> => { await api.post(`/agents/${projectId}/ratings`, r); },
  tests: async (projectId: string, component: string): Promise<AgentTests> => (await api.get(`/agents/${projectId}/tests/${encodeURIComponent(component)}`)).data,
  saveTests: async (projectId: string, component: string, tests: (Omit<AgentTest, 'id'> & { id?: string })[], tools: AgentToolKinds): Promise<AgentTests> =>
    (await api.put(`/agents/${projectId}/tests/${encodeURIComponent(component)}`, { tests, ...tools }, { timeout: 180_000 })).data,
  /** `attributes`: what to try, without the tools that change something. `only`: these tests. */
  runTests: async (projectId: string, component: string, attributes: Record<string, any>, only: string[] | undefined, every_tool: boolean, tools: AgentToolKinds): Promise<AgentTests> =>
    (await api.post(`/agents/${projectId}/tests/${encodeURIComponent(component)}/run`, { attributes: withoutAsks(attributes).agent, only, every_tool, ...tools }, { timeout: 180_000 })).data,
  stopTests: async (projectId: string, component: string): Promise<void> => { await api.delete(`/agents/${projectId}/tests/${encodeURIComponent(component)}/run`); },
  /** Tests that AI thinks of. Saves nothing. */
  suggestTests: async (projectId: string, component: string, seen: string[]): Promise<Omit<AgentTest, 'id'>[]> => (await api.post(`/agents/${projectId}/tests/${encodeURIComponent(component)}/suggest`, { seen }, { timeout: 180_000 })).data.tests,
  deployedTests: async (projectId: string, of: { code_location: string; agent: string }): Promise<AgentTests> => (await api.get(`/agents/${projectId}/deployed/tests`, { params: of })).data,
  draftTests: async (projectId: string, body: { code_location: string; agent: string; tests: (Omit<AgentTest, 'id'> & { id?: string })[] }): Promise<void> => { await api.post(`/agents/${projectId}/deployed/tests`, body, { timeout: 180_000 }); },
  runDeployedTests: async (projectId: string, body: { code_location: string; agent: string; only?: string[] }): Promise<void> => { await api.post(`/agents/${projectId}/deployed/tests/run`, body, { timeout: 240_000 }); },
  stopDeployedTests: async (projectId: string, of: { code_location: string; agent: string }): Promise<void> => { await api.delete(`/agents/${projectId}/deployed/tests/run`, { params: of }); },
  suggestDeployedTests: async (projectId: string, body: { code_location: string; agent: string; tests: AgentTest[] }): Promise<Omit<AgentTest, 'id'>[]> => (await api.post(`/agents/${projectId}/deployed/tests/suggest`, body, { timeout: 180_000 })).data.tests,
  /** What its last runs wasted or got wrong. With `ask`, AI also words changes to its instructions. Changes nothing. */
  advice: async (projectId: string, body: { component?: string; code_location?: string; agent?: string; assets: string[]; says?: string; ask?: boolean }): Promise<AgentAdvice> => (await api.post(`/agents/${projectId}/advice`, body, { timeout: 300_000 })).data,
  /** What a run needs to change the last answer of a step. It starts nothing. */
  change: async (projectId: string, component: string, step: string, words: string): Promise<{ config: Record<string, any> }> => (await api.post(`/agents/${projectId}/change`, { component, step, words })).data,
  /** `again`: only that step, with what the others answered in the try `after`. */
  tryStart: async (projectId: string, attributes: Record<string, any>, text: string, again?: { only: string; after?: string; /** What to say to it: it carries on from what it did. */ reply?: string; /** What the steps before it answered in a real run, instead of `after`. */ given?: Record<string, { text?: string; picked?: string | null }> }): Promise<string> => (await api.post(`/agents/${projectId}/try`, { attributes: withoutAsks(attributes).agent, text, ...again })).data.id,
  tryStatus: async (id: string): Promise<AgentTry> => (await api.get(`/agents/try/${id}`)).data,
  tryFile: (id: string, file: string) => `${API_BASE}/agents/try/${id}/files/${file}`,
  runFile: (projectId: string, run: string, file: string) => `${API_BASE}/agents/${projectId}/runs/${run}/files/${file}`,
  tryStop: async (id: string): Promise<void> => { await api.delete(`/agents/try/${id}`); },
  componentForm: async (componentId: string): Promise<{ fields?: ComponentSetting[]; problem?: string }> => (await api.get(`/agents/component-form/${componentId}`)).data,
  approvals: async (projectId: string): Promise<{ approvals: Approval[]; /** Agents whose questions are in storage that can't be read from here. */ problems?: { agent: string; text: string }[] }> => (await api.get(`/agents/${projectId}/approvals`)).data,
  decide: async (projectId: string, a: Approval, approved: boolean, reason = ''): Promise<void> => {
    await api.post(`/agents/${projectId}/approvals`, { component: a.component, step: a.step, key: a.key, fingerprint: a.fingerprint, approved, reason });
  },
};
export const agentToolsApi = {
  list: async (projectId: string): Promise<{ servers: ToolServer[]; offered: OfferedServer[] }> => (await api.get(`/connections/${projectId}/agent-tools`)).data,
  /** Starts the server and asks what it offers. */
  tools: async (projectId: string, step: string, fresh = false): Promise<ServerTools> =>
    (await api.get(`/connections/${projectId}/agent-tools/${encodeURIComponent(step)}/tools`, { params: { fresh }, timeout: 130_000 })).data,
  deployments: async (projectId: string): Promise<{ organization: string | null; deployments: string[]; chosen: string | null; /** Where publishing sends this project now, if it was published. */ last_published?: string | null }> =>
    (await api.get(`/connections/${projectId}/deployments`)).data,
  /** Keeps a finished sign-in in a Dagster+ deployment, and adds the job that renews it there. */
  useOnDagsterPlus: async (projectId: string, step: string, signIn: string, deployment: string): Promise<{ deployment: string; renewed: string }> =>
    (await api.post(`/connections/${projectId}/agent-tools/${encodeURIComponent(step)}/dagster-plus`, { sign_in: signIn, deployment }, { timeout: 600_000 })).data,
};

/** One thing a web service can do. `looks`: it only reads. `old`: the service says it goes away. */
export interface WebServiceAction { id: string; text: string; looks: boolean; old: boolean }
export interface WebService {
  url: string;
  title: string;
  can: WebServiceAction[];
  key: { needed: boolean; kind: 'key' | 'password' | 'unsupported'; /** Its kind of key needs a newer component library. */ next_update: boolean };
}
/** What a sign-in to Google needs: a client made there. Left out, the one of an earlier sign-in is used. */
export interface GoogleClient { client_id?: string; client_secret?: string; access?: string; /** Not Designer's own app at Google. */ own_client?: boolean; /** The server that is signed in again. */ step?: string }
export interface SignInStatus { state: 'preparing' | 'waiting' | 'done' | 'error'; link: string | null; /** The person is through; what the service offers is still being asked. */ signed?: boolean; error: string | null; tools: string[] }
/** A step from the library that can use a connection, and the setting it goes in. */
export interface StepForConnection { id: string; name: string; summary: string; category: string; field: string }

export interface WatchCheck {
  id: string;
  kind: 'fresh' | 'rows' | 'blank' | 'unique' | 'positive' | 'values' | 'added' | 'kept';
  /** What it checks, in a sentence. */
  text: string;
  on: boolean;
  note?: string;
  /** Its own time, when it doesn't run with the others. */
  cron?: string;
  min_rows?: number;
  columns?: { name: string; on: boolean }[];
  [setting: string]: unknown;
}
export interface WatchTable { schema: string; name: string; view: boolean; rows: number | null; changed?: string | null }
export interface LookedAt { schema: string; name: string; rows?: number | null; looked_at?: number; error?: string; checks: WatchCheck[]; columns?: WatchColumn[]; time?: string | null }
export interface WatchColumn { name: string; family: 'number' | 'text' | 'time' | 'id' | 'other' }
export interface WatchedDatabase {
  connection: string; service: string; cron: string | null; timezone: string | null;
  tables: { schema: string; name: string; view: boolean; key: string; checks: WatchCheck[] }[];
}

/** Watching a database nothing in the project makes: its tables, checks on them, and when they run. */
export const watchApi = {
  databases: async (projectId: string): Promise<{ databases: WatchedDatabase[] }> => (await api.get(`/watch/${projectId}`)).data,
  tables: async (projectId: string, connection: string): Promise<{ tables: WatchTable[]; very_large: number }> =>
    (await api.get(`/watch/${projectId}/tables`, { params: { connection }, timeout: 60_000 })).data,
  look: async (projectId: string, connection: string, tables: Pick<WatchTable, 'schema' | 'name' | 'rows'>[]): Promise<{ tables: LookedAt[] }> =>
    (await api.post(`/watch/${projectId}/look`, { connection, tables }, { timeout: 180_000 })).data,
  /** The columns of some tables, by name and type. */
  columns: async (projectId: string, connection: string, tables: Pick<WatchTable, 'schema' | 'name'>[]): Promise<{ tables: { schema: string; name: string; columns: { name: string; type: string }[] }[] }> =>
    (await api.post(`/watch/${projectId}/columns`, { connection, tables }, { timeout: 180_000 })).data,
  save: async (projectId: string, body: { connection: string; tables: unknown[]; cron: string; timezone: string }): Promise<{ tables: number; checks: string[]; jobs: string[] }> =>
    (await api.post(`/watch/${projectId}/save`, body, { timeout: 600_000 })).data,
  /** Makes a new check and asks the database once whether it is so now. Saves nothing. */
  tryCheck: async (projectId: string, body: { connection: string; schema_name: string; name: string; check: Record<string, unknown>; taken: string[] }): Promise<{ check: WatchCheck }> =>
    (await api.post(`/watch/${projectId}/try`, body, { timeout: 180_000 })).data,
  add: async (projectId: string, body: { asset: string; checks: WatchCheck[]; timezone: string }): Promise<{ checks: string[]; jobs: string[] }> =>
    (await api.post(`/watch/${projectId}/add`, body, { timeout: 600_000 })).data,
};

/** A login, server or tool a Dagster+ deployment has loaded. `keys` are the names it reads its secrets from. */
export interface LiveConnection {
  name: string; service: string; about: string; code_location: string; for_agents: boolean;
  keys: { name: string; saved: boolean | null }[];
  steps: string[]; pipelines: string[]; automations: string[]; inside: string[];
}

/** What agents should know about tables, kept in a GitHub repository. */
export interface TableNotes { tables: Record<string, any>[]; metrics: Record<string, any>[]; branch: string; folder: string; version: string; problems: string[]; token_env_var: string }

const BRAND_LOAD = { timeout: 300_000 }; // the project is read again after every change
export const brandingApi = {
  get: async (projectId: string): Promise<BrandingState> => (await api.get(`/branding/${projectId}`)).data,
  make: async (projectId: string, settings: BrandSettings): Promise<BrandingState> => (await api.post(`/branding/${projectId}`, { settings }, BRAND_LOAD)).data,
  save: async (projectId: string, step: string, settings: BrandSettings): Promise<BrandingState> => (await api.put(`/branding/${projectId}/${step}`, { settings }, BRAND_LOAD)).data,
  addFile: async (projectId: string, step: string, kind: BrandFileKind, file: File): Promise<BrandingState> =>
    (await api.post(`/branding/${projectId}/${step}/files/${kind}`, file, { ...BRAND_LOAD, params: { name: file.name }, headers: { 'Content-Type': 'application/octet-stream' } })).data,
  removeFile: async (projectId: string, step: string, name: string): Promise<BrandingState> => (await api.delete(`/branding/${projectId}/${step}/files/${encodeURIComponent(name)}`, BRAND_LOAD)).data,
  fileUrl: (projectId: string, step: string, name: string) => `${api.defaults.baseURL}/branding/${projectId}/${step}/files/${encodeURIComponent(name)}`,
  use: async (projectId: string, key: string, steps: Record<string, boolean>): Promise<BrandingState> => (await api.post(`/branding/${projectId}/use`, { key, steps }, BRAND_LOAD)).data,
  bring: async (projectId: string, url: string, replace = false): Promise<BrandingState> => (await api.post(`/branding/${projectId}/git/bring`, { url, replace }, BRAND_LOAD)).data,
  saved: async (): Promise<{ saved: SavedBranding[] }> => (await api.get('/branding/saved')).data,
  forget: async (name: string): Promise<{ saved: SavedBranding[] }> => (await api.delete(`/branding/saved/${encodeURIComponent(name)}`)).data,
  bringSaved: async (projectId: string, name: string, replace = false): Promise<BrandingState> => (await api.post(`/branding/${projectId}/saved/${encodeURIComponent(name)}/bring`, { replace }, BRAND_LOAD)).data,
  saveAs: async (projectId: string, step: string, name: string, replace = false): Promise<BrandingState> => (await api.post(`/branding/${projectId}/${step}/save-as`, { name, replace }, BRAND_LOAD)).data,
  look: async (projectId: string, url: string): Promise<FoundFiles> => (await api.post(`/branding/${projectId}/links/look`, { url }, BRAND_LOAD)).data,
  bringFound: async (projectId: string, step: string, look: string, items: Record<number, BrandFileKind>, keep: boolean): Promise<BrandingState & { failed: { name: string; why: string }[]; brought: number }> =>
    (await api.post(`/branding/${projectId}/${step}/links/bring`, { look, items, keep }, BRAND_LOAD)).data,
  newestFiles: async (projectId: string, step: string): Promise<BrandingState & { changed: string[]; failed: { name: string; why: string }[] }> => (await api.post(`/branding/${projectId}/${step}/links/newest`, {}, BRAND_LOAD)).data,
  letGo: async (projectId: string, step: string, name: string): Promise<BrandingState> => (await api.delete(`/branding/${projectId}/${step}/links/${encodeURIComponent(name)}`, BRAND_LOAD)).data,
  newer: async (projectId: string, step: string): Promise<{ newer: boolean; changed_here: boolean; problem?: string }> => (await api.get(`/branding/${projectId}/${step}/git/newer`, { timeout: 60_000 })).data,
  follow: async (projectId: string, step: string, on: boolean): Promise<BrandingState> => (await api.put(`/branding/${projectId}/${step}/git/follow`, { on })).data,
  send: async (projectId: string, step: string, on: boolean): Promise<BrandingState> => (await api.put(`/branding/${projectId}/${step}/git/send`, { on })).data,
  share: async (projectId: string, step: string, url: string, replace = false): Promise<BrandingState> => (await api.post(`/branding/${projectId}/${step}/git/share`, { url, replace }, BRAND_LOAD)).data,
  draft: async (projectId: string, step: string, wish: string, before?: Deck): Promise<{ deck: Deck }> => (await api.post(`/branding/${projectId}/${step}/slides/draft`, { wish, before }, BRAND_LOAD)).data,
  keepSlides: async (projectId: string, step: string, name: string, deck?: Deck): Promise<BrandingState & { made: string }> => (await api.post(`/branding/${projectId}/${step}/slides`, { name, deck }, BRAND_LOAD)).data,
};

interface EmailToDraw { settings: Record<string, any>; rows?: Record<string, any>[]; title?: string }
export const emailsApi = {
  /** How the email of a step with these settings looks. `error` says what to change. */
  preview: async (projectId: string, email: EmailToDraw): Promise<{ subject?: string; text?: string; html?: string | null; error?: string }> => (await api.post(`/emails/${projectId}/preview`, email)).data,
  test: async (projectId: string, email: EmailToDraw & { to: string }): Promise<{ ok: boolean; message: string }> => (await api.post(`/emails/${projectId}/test`, email, { timeout: 60_000 })).data,
};

export type LiveKind = 'connection' | 'asset' | 'check' | 'schedule' | 'sensor' | 'job';
/** Something live on Dagster+, by its name. `asset`: the one a check looks at. */
export interface LiveThing { code_location: string; name: string; kind: LiveKind; asset?: string }

export const connectionsApi = {
  tableNotes: async (projectId: string, body: { connection: string; repository: string; branch?: string; folder: string }): Promise<TableNotes> =>
    (await api.post(`/connections/${projectId}/table-notes`, body, { timeout: 120_000 })).data,
  saveTableNotes: async (projectId: string, body: { connection: string; repository: string; branch: string; folder: string; tables: unknown[]; metrics: unknown[]; gone: string[]; version: string; pull_request: boolean }): Promise<{ files: number; version: string; pull_request?: string }> =>
    (await api.put(`/connections/${projectId}/table-notes`, body, { timeout: 180_000 })).data,
  /** What its repository says about something live. */
  liveSettings: async (projectId: string, thing: LiveThing): Promise<{ component: string | null; type: string; attributes: Record<string, any>; url: string; repository: string; used_by: string[]; together: boolean; path: string }> =>
    (await api.get(`/connections/${projectId}/live/settings`, { params: thing, timeout: 90_000 })).data,
  draftLive: async (projectId: string, body: LiveThing & { attributes: Record<string, unknown> }): Promise<Draft> =>
    (await api.post(`/connections/${projectId}/live/draft`, body, { timeout: 90_000 })).data,
  removeLive: async (projectId: string, thing: LiveThing): Promise<Draft> =>
    (await api.post(`/connections/${projectId}/live/removal`, thing, { timeout: 90_000 })).data,
  live: async (projectId: string): Promise<{ connections: LiveConnection[] }> => (await api.get(`/connections/${projectId}/live`, { timeout: 90_000 })).data,
  /** Opens the service's sign-in page in the browser; ask `signInStatus` how it went. */
  signIn: async (projectId: string, form: string, url?: string, forDagsterPlus = false, google?: GoogleClient): Promise<{ id: string }> =>
    (await api.post(`/connections/${projectId}/sign-in`, { form, url, for_dagster_plus: forDagsterPlus, ...google })).data,
  signInStatus: async (id: string): Promise<SignInStatus> => (await api.get(`/connections/sign-in/${id}`)).data,
  cancelSignIn: async (id: string): Promise<void> => { await api.delete(`/connections/sign-in/${id}`); },
  steps: async (projectId: string, step: string): Promise<{ steps: StepForConnection[] }> => (await api.get(`/connections/${projectId}/${encodeURIComponent(step)}/steps`)).data,
  list: async (projectId: string): Promise<{ connections: Connection[] }> => (await api.get(`/connections/${projectId}`)).data,
  elsewhere: async (projectId: string): Promise<{ connections: ConnectionElsewhere[] }> => (await api.get(`/connections/${projectId}/elsewhere`)).data,
  saveKey: async (projectId: string, step: string, name: string, value: string): Promise<void> => {
    await api.post(`/connections/${projectId}/${encodeURIComponent(step)}/key`, { name, value });
  },
  /** Names of the saved keys; their values never come here. */
  keys: async (projectId: string): Promise<{ keys: { name: string; filled_in: boolean }[] }> => (await api.get(`/connections/${projectId}/keys`)).data,
  keepKey: async (projectId: string, body: { component_type: string; field: string; value: string } | { /** Under this very name. */ name: string; value: string }): Promise<{ name: string }> =>
    (await api.post(`/connections/${projectId}/keys`, body)).data,
  form: async (projectId: string, componentId: string, step?: string, service?: string): Promise<{ fields: ConnectionField[]; values: Record<string, unknown>; sign_in?: { done: boolean; /** Every tool it has, also those left out. */ tools?: string[]; /** The Google client used before. */ client?: string | null; /** Designer's own app at Google does for this one. */ built_in?: { verified: boolean } }; key_help?: KeyHelp | null }> =>
    (await api.get(`/connections/${projectId}/form/${componentId}`, { params: { step, service } })).data,
  save: async (projectId: string, body: { component_id: string; step?: string; values: Record<string, unknown>; sign_in?: string }): Promise<{ step: string; connection: string; can_test?: boolean }> =>
    (await api.post(`/connections/${projectId}/save`, body, { timeout: 600_000 })).data,
  /** What a web service can do, from its own description. */
  webService: async (projectId: string, address: string): Promise<WebService> =>
    (await api.post(`/connections/${projectId}/web-service`, { address }, { timeout: 120_000 })).data,
  /** What's really in the connected account: Slack channels, Notion databases… */
  values: async (projectId: string, params: { what: string; connection: string; inside?: string; search?: string }): Promise<{ values: LookupValue[]; found: number; error?: string }> =>
    (await api.get(`/connections/${projectId}/values`, { params, timeout: 60_000 })).data,
  test: async (projectId: string, step: string): Promise<{ ok: boolean; message: string }> =>
    (await api.post(`/connections/${projectId}/${encodeURIComponent(step)}/test`, null, { timeout: 60_000 })).data,
  copy: async (projectId: string, fromProject: string, step: string): Promise<{ step: string }> =>
    (await api.post(`/connections/${projectId}/copy`, { from_project: fromProject, step }, { timeout: 600_000 })).data,
};

// -------- This computer's folders, for "Browse…" in a browser ------------
export interface LocalPlace { name: string; path: string }
export interface LocalListing { path: string; parent: string | null; places: LocalPlace[]; folders: LocalPlace[]; files: (LocalPlace & { size: number })[]; more: boolean }
export const localFilesApi = {
  list: async (path?: string): Promise<LocalListing> => (await api.get('/local-files', { params: { path } })).data,
};

/** Programs a step needs besides Python packages, and how to get them on this computer. */
export const systemTools = async (names: string[]): Promise<{ tools: Array<{ id: string; name: string; about: string }>; commands: string[]; can_install: boolean; asks: boolean }> =>
  (await api.get('/templates/system-tools', { params: { names: names.join(',') } })).data;
