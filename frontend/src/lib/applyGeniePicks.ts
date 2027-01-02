import { expectSteps } from '@/lib/stepEdits';
import { API_BASE } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { dbg } from '@/lib/debug';
import { installBatch, type BatchInstallItem } from '@/lib/installViaCli';
import { conciseValidationReason } from './validationReason';

export interface GeniePickLike {
  component_type: string;
  asset_name: string;
  upstream_asset_names: string[];
  config: Record<string, any>;
  action?: string;
}

// Mirrors _AGENTIC_PIPELINE_FAMILY in genie_service.py. These components
// name their own asset(s) via `asset_name_prefix` and their upstream
// source via a nested `source: {kind: upstream_asset, upstream_asset_key}`
// block, both already present in `pick.config` -- NOT the flat
// `asset_name`/`upstream_asset_keys` fields every other component uses.
const AGENTIC_PIPELINE_FAMILY = new Set(['agentic_pipeline', 'ml_pipeline', 'polars_pipeline', 'warehouse_pipeline']);

export interface ApplyGeniePicksResult {
  installed: number;
  failed: number;
  warnings: string[];
  /** Why each failed pick failed ("asset: reason"), so the caller can say so instead of pointing at the console. */
  errors: string[];
  /** Set when every "add" pick that appeared to install successfully was
   *  automatically deleted again because the resulting project failed to
   *  load as a whole (Dagster's definitions build is all-or-nothing -- one
   *  bad pick, e.g. a duplicate asset key or a dangling upstream
   *  reference, fails the ENTIRE project, not just that pick). When this
   *  is set, `installed` reflects the post-rollback count (0 for a plain
   *  add-only plan), not what briefly existed on disk. */
  rolledBack?: string;
}

/** Dropped fields worth telling the person about. buildAddItem adds asset_name / upstream_asset_keys to every step, and
 * checks, alerts and schedules have no such fields: that's only news when the plan wrote the field itself, or when the
 * step's own settings never mention the asset it depends on (the link really was lost). */
export function reallyDropped(dropped: string[] | undefined, pick: GeniePickLike | undefined): string[] {
  if (!dropped?.length || !pick) return dropped ?? [];
  const config = pick.config ?? {};
  const settings = JSON.stringify(config);
  return dropped.filter((field) => {
    if (field in config) return true;
    if (field === 'asset_name') return false;
    if (field === 'upstream_asset_keys') return (pick.upstream_asset_names ?? []).some((n) => !settings.includes(n));
    return true;
  });
}

/**
 * Applies a full Genie plan's picks (add/edit/remove) to a project:
 * installs each pick via the appropriate endpoint, waits for freshly
 * installed assets to actually appear (`uvx dagster-component add`
 * sometimes returns before its downstream `uv sync` fully registers the
 * component with Dagster, so the first regenerate can miss them), and
 * updates useProjectStore with the refreshed project.
 *
 * Shared between DagsterAIBar (the general multi-pick flow) and any
 * scoped single-purpose "describe it" flow (e.g. the Agents & Pipelines
 * builder) -- both apply picks exactly the same way and both need the
 * same reliability fixes (the retry-poll, correctly writing
 * upstream_asset_keys as an array, surfacing dropped_attributes/
 * components_list_warning instead of failing silently). Extracted from
 * DagsterAIBar's original inline apply() so a future fix to any of that
 * applies everywhere at once instead of needing to be ported by hand.
 *
 * Caller is responsible for: confirming destructive "remove" picks
 * before calling this, invalidating any OTHER react-query caches it
 * cares about (installed-components/primitives/definitions/resources),
 * and showing its own success/error UI from the returned result.
 */
function buildAddItem(pick: GeniePickLike, snapshotGraphNodes?: any[]): { item?: BatchInstallItem; warning?: string; error?: string } {
  // pick.component_type is actually the manifest component_id (e.g. "agentic_pipeline"). The AI's proposed attrs go
  // in as `attributes` so the planned config is written, not discarded.
  //
  // Guard against re-adding something already there: confirmed live as the root cause of a duplicate-asset-key
  // breakage -- a plan applied once (partially), then "Add to graph" again on the same conversation, made a second
  // component ("incoming_support_tickets_2") whose `asset_name` was still the original name, and the whole project
  // failed to load. Checked against a snapshot taken before any pick started.
  if (snapshotGraphNodes?.some((n: any) => (n.data?.asset_key || n.id) === pick.asset_name)) {
    return { warning: `${pick.asset_name}: already exists in the project -- skipped re-adding it.` };
  }
  try {
    // Built inside try: a malformed pick (config null from a planner edge case) must fail just that pick.
    const attributes: Record<string, any> = { ...pick.config };
    // An agentic_pipeline-family pick's config already names its asset (asset_name_prefix) and source; adding
    // asset_name/upstream_asset_keys on top only produced schema-invalid fields and a "dropped field(s)" warning.
    // A check-only pick (target_asset_key: "a check on an EXISTING asset") must not also get asset_name /
    // upstream_asset_keys: components like data_contract treat the two shapes as mutually exclusive.
    const isCheckOnly = pick.config?.target_asset_key != null;
    if (!AGENTIC_PIPELINE_FAMILY.has(pick.component_type) && !isCheckOnly) {
      attributes.asset_name = pick.config?.asset_name || pick.asset_name;
      // A config that already names its own input (pandas_pipeline's `steps:`, a `source:` block, or its own
      // upstream key) must not also get upstream_asset_keys: pandas_pipeline treats the two as mutually exclusive.
      const c = pick.config ?? {};
      const ownsInput = c.steps != null || c.source != null || c.upstream_asset_key != null || c.upstream_asset_keys != null;
      if (pick.upstream_asset_names?.length > 0 && !ownsInput) {
        // upstream_asset_keys is schema'd as an array -- never joined into a string.
        attributes.upstream_asset_keys = pick.upstream_asset_names;
      }
    }
    return { item: { component_id: pick.component_type, instance_name: pick.asset_name, attributes } };
  } catch (e) {
    return { error: `${pick.asset_name}: ${(e instanceof Error ? e.message : String(e))}` };
  }
}

/** The new steps of a plan, for a place where nothing is installed yet. A plan that also changes what is there can't be made from here. */
export function newItems(picks: GeniePickLike[]): BatchInstallItem[] {
  const other = picks.find((p) => (p.action || 'add') !== 'add');
  if (other) throw new Error(`This plan also changes "${other.asset_name}", which is there already. Ask for new steps only, or change that one from the map.`);
  return picks.map((pick) => {
    const { item, error } = buildAddItem(pick);
    if (!item) throw new Error(error);
    return item;
  });
}

export async function applyGeniePicks(
  projectId: string,
  picks: GeniePickLike[],
  resolveComponentId: (assetName: string) => string | null,
  onProgress?: (message: string) => void,
): Promise<ApplyGeniePicksResult> {
  let installed = 0;
  let failed = 0;
  const warnings: string[] = [];
  const errors: string[] = [];
  const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const snapshotGraphNodes = useProjectStore.getState().currentProject?.graph.nodes;

  async function processPick(pick: GeniePickLike): Promise<{ ok: boolean; warning?: string; error?: string }> {
    const action = pick.action || 'add';

    if (action === 'remove') {
      const componentId = resolveComponentId(pick.asset_name);
      if (!componentId) {
        console.warn(`[applyGeniePicks] Could not resolve existing asset '${pick.asset_name}' to remove`);
        return { ok: false, error: `${pick.asset_name}: couldn't find it in the project to remove` };
      }
      try {
        const { projectsApi } = await import('@/services/api');
        await projectsApi.deleteComponentInstance(projectId, componentId, { refresh: false }); // one reload below covers all
        return { ok: true };
      } catch (e) {
        console.warn(`[applyGeniePicks] Failed to remove ${pick.asset_name}:`, e);
        return { ok: false, error: `${pick.asset_name}: ${reason(e)}` };
      }
    }

    if (action === 'edit') {
      const componentId = resolveComponentId(pick.asset_name);
      if (!componentId) {
        console.warn(`[applyGeniePicks] Could not resolve existing asset '${pick.asset_name}' to edit`);
        return { ok: false, error: `${pick.asset_name}: couldn't find it in the project to edit` };
      }
      try {
        const res = await fetch(`${API_BASE}/templates/component-instance/${componentId}/attributes`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: projectId, attributes: pick.config }),
        });
        const body = await res.json().catch(() => ({} as any));
        if (!res.ok) {
          throw new Error(body.detail || `HTTP ${res.status}`);
        }
        let warning: string | undefined;
        if (body.dropped_attributes?.length) {
          warning = `${pick.asset_name}: dropped unrecognized field(s) ${body.dropped_attributes.join(', ')}`;
        }
        if (body.components_list_warning) {
          warning = `${pick.asset_name}: ${body.components_list_warning}`;
        }
        return { ok: true, warning };
      } catch (e) {
        console.warn(`[applyGeniePicks] Failed to edit ${pick.asset_name}:`, e);
        return { ok: false, error: `${pick.asset_name}: ${reason(e)}` };
      }
    }

    // "add" picks are installed together below (one batch request), never here.
    return { ok: false, error: `${pick.asset_name}: unexpected action '${action}'` };
  }

  /** The install request for an "add" pick, or a skip (already in the graph) / error. */

  // Edits and removes first, one at a time (each is its own small request).
  const results: PromiseSettledResult<Awaited<ReturnType<typeof processPick>>>[] = [];
  const addPicks = picks.filter((p) => (p.action || 'add') === 'add');
  for (const pick of picks.filter((p) => (p.action || 'add') !== 'add')) {
    onProgress?.(`${pick.action === 'remove' ? 'Removing' : 'Changing'} ${pick.asset_name}…`);
    try { results.push({ status: 'fulfilled', value: await processPick(pick) }); }
    catch (reason) { results.push({ status: 'rejected', reason }); }
  }
  for (const result of results) {
    if (result.status === 'fulfilled') {
      const { ok, warning, error } = result.value;
      if (ok) installed++; else failed++;
      if (error) errors.push(error);
      if (warning) warnings.push(warning);
    } else {
      failed++;
      errors.push(`unexpected error: ${reason(result.reason)}`);
      console.warn('[applyGeniePicks] Pick processing rejected unexpectedly:', result.reason);
    }
  }

  // Then every add in ONE request: the backend writes each pick's final defs.yaml, installs dependencies once, and
  // loads the project once (`dg list defs --json`). That single load is both the validation -- Dagster's definitions
  // build is all-or-nothing, so one bad pick (a duplicate asset key, a dangling upstream) fails the ENTIRE project --
  // and the asset refresh. On a confirmed failure the backend removes the instances it just added, so the project is
  // left as it was. Used to be one install request per pick, then /validate, then regenerate-assets: three or more
  // full project loads plus a CLI run and a dependency install per pick, minutes on a slow machine.
  const addItems: BatchInstallItem[] = [];
  for (const pick of addPicks) {
    const { item, warning, error } = buildAddItem(pick, snapshotGraphNodes);
    if (item) addItems.push(item);
    else if (error) { failed++; errors.push(error); }
    else { installed++; if (warning) warnings.push(warning); }
  }
  let refreshedProject: any = null;
  if (addItems.length > 0) {
    try {
      expectSteps();
      const batch = await installBatch(projectId, addItems, onProgress);
      if (batch.timings) dbg('[applyGeniePicks] install-batch timings (s):', batch.timings);
      if (batch.rolled_back) {
        return {
          installed: 0,
          failed: picks.length,
          warnings,
          errors,
          rolledBack:
            conciseValidationReason(batch.validation_error) ||
            batch.error ||
            'The resulting project failed to validate (Dagster rejected the combined definitions). The change was undone.',
        };
      }
      for (const r of batch.results) {
        const name = r.instance_name || r.component_id;
        if (r.ok) {
          installed++;
          const lost = reallyDropped(r.dropped_attributes, addPicks.find((p) => p.asset_name === r.instance_name));
          if (lost.length) warnings.push(`${name}: dropped unrecognized field(s) ${lost.join(', ')}`);
          if (r.warning) warnings.push(`${name}: ${r.warning}`);
        } else {
          failed++;
          errors.push(`${name}: ${r.error || 'not installed'}`);
        }
      }
      // Package installs, system tools, "couldn't confirm it loads": the components are in, but say so.
      warnings.push(...(batch.warnings || []));
      if (batch.missing_system_deps?.length) warnings.push(`needs system tools that aren't installed: ${batch.missing_system_deps.join(', ')}`);
      refreshedProject = batch.project;
    } catch (e) {
      console.warn('[applyGeniePicks] install-batch failed:', e);
      failed += addItems.length;
      errors.push(...addItems.map((it) => `${it.instance_name}: ${reason(e)}`));
    }
  }
  if (refreshedProject) {
    useProjectStore.getState().setCurrentProject(refreshedProject);
    return { installed, failed, warnings, errors };
  }
  const { projectsApi } = await import('@/services/api');

  // install-via-cli only writes defs.yaml files -- it doesn't update the
  // project's graph JSON with the new asset nodes. Trigger asset
  // introspection (preserving existing positions) so the response
  // includes the freshly discovered assets, then swap the project in.
  //
  // Retry loop: see this function's docstring. "remove" picks should NOT
  // be waited on -- the asset is meant to disappear, not (re)appear, so
  // including it here would just waste retries waiting for something
  // that's never coming back.
  const expectedNames = new Set(
    picks
      .filter((p) => (p.action || 'add') !== 'remove')
      .map((p) => (p.config?.asset_name as string) || p.asset_name)
      .filter(Boolean),
  );
  onProgress?.('Checking that everything works together…');
  let updatedProject: any = null;
  const MAX_RETRIES = 4;
  const RETRY_DELAY_MS = 1500;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      updatedProject = await projectsApi.regenerateAssets(projectId, false);
    } catch (e) {
      console.warn(`[applyGeniePicks] regenerate attempt ${attempt + 1} failed:`, e);
      break;
    }
    const foundNames = new Set(
      (updatedProject?.graph?.nodes ?? [])
        .filter((n: any) => n.node_kind === 'asset')
        .map((n: any) => n.id),
    );
    const missing = [...expectedNames].filter((n) => !foundNames.has(n));
    if (missing.length === 0) {
      if (attempt > 0) dbg(`[applyGeniePicks] All picks visible after ${attempt} retry(ies).`);
      break;
    }
    if (attempt === MAX_RETRIES) {
      console.warn(`[applyGeniePicks] Gave up after ${MAX_RETRIES + 1} tries; still missing:`, missing);
      break;
    }
    dbg(
      `[applyGeniePicks] Retry ${attempt + 1}/${MAX_RETRIES}: still missing`,
      missing,
      `— waiting ${RETRY_DELAY_MS}ms`,
    );
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
  }

  if (updatedProject) {
    useProjectStore.getState().setCurrentProject(updatedProject);
  } else {
    console.warn('[applyGeniePicks] regenerate failed entirely, falling back to loadProject');
    await useProjectStore.getState().loadProject(projectId);
  }

  return { installed, failed, warnings, errors };
}

/** Resolves a Genie pick's asset_name back to a real component instance
 * id (the plan only carries names, what the model reasons about) --
 * needed for "edit"/"remove" actions. Reads from the CURRENT project in
 * useProjectStore rather than taking it as a param, since callers already
 * have it and re-deriving here keeps the call site a one-liner. */
export function resolveComponentIdFromCurrentProject(assetName: string): string | null {
  const currentProject = useProjectStore.getState().currentProject;
  const node = currentProject?.graph.nodes.find(
    (n: any) => (n.data?.asset_key || n.data?.label || n.id) === assetName,
  );
  if ((node?.data as any)?.component_id) return (node!.data as any).component_id;
  // A graph node often has no component_id; its id is then the asset key, not the component instance's folder
  // (e.g. "sales_2024" vs "comp-1797985057736"), and editing/removing by it failed with "No component instance".
  // Not an asset either: a schedule, sensor or job is named by an attribute (schedule_name, ...), and its instance id
  // (the folder, e.g. daily_commerce_schedule) is a different string -- the plan only knows the former.
  const NAME_FIELDS = ['asset_name', 'schedule_name', 'sensor_name', 'job_name', 'name'];
  const comp = (currentProject?.components || []).find((c: any) =>
    c.id === assetName || NAME_FIELDS.some((f) => c.attributes?.[f] === assetName),
  );
  if (comp) return (comp as any).id;
  return node ? node.id : null;
}
