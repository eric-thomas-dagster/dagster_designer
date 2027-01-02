import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Loader2, AlertTriangle, Sparkles, ShieldAlert, Info, ChevronDown, ChevronRight } from 'lucide-react';
import yaml from 'js-yaml';
import { useProjectStore } from '@/hooks/useProject';
import { plainName } from '@/lib/componentGroups';
import { ComponentCards } from './ComponentCards';
import {
  authoredApi,
  communityTemplatesApi,
  componentsApi,
  designerLocApi,
  SANDBOX_LOCATION_NAME,
  type AuthoredDeployment,
  type AuthoredLocation,
  type ComponentTypeInfo,
  type ComponentSchema,
  type CommunityTemplate,
  type Produces,
  type LiveThing,
} from '@/services/api';

/**
 * AddComponentModal — a *picker* for the authoring flow.
 *
 * Step 1 lives here: pick a Dagster+ deployment (long-lived or
 * branch), pick a target location (customer loc or the Designer
 * sandbox), pick a component type from either Designer's catalog
 * (sandbox) or the loc's registered types (cloud). Everything after
 * "Continue" is delegated to `ComponentConfigModal` via the
 * `onConfigure` callback — so we use exactly the same form as the
 * local-project component editor.
 */
export interface ConfigureAuthoringPayload {
  componentType: string;
  displayName: string;
  /** Pass null to let ComponentConfigModal fetch the schema from
   *  Designer's local component registry (used by the graph-sidebar
   *  palette shortcut, which knows a type name but hasn't fetched
   *  the schema yet). */
  schema: ComponentSchema | null;
  initialAttributes: Record<string, any>;
  location: string;                 // customer loc name OR SANDBOX_LOCATION_NAME
  deployment: string | null;        // Dagster+ deployment name; null for sandbox
  target: 'sandbox' | 'cloud_draft';
  /** What is changed, by its name, when it isn't a new component. */
  changes?: string;
  live?: LiveThing;
  isAgent?: boolean;
  /** New data, with every setting listed instead of the guided form. */
  fullForm?: boolean;
  /** Asset keys registered in the target deployment+location — used
   *  by the asset_selection picker. Empty for sandbox. */
  availableAssets: string[];
  /** Names of jobs / schedules / sensors registered in the target —
   *  powers `job_name` / `schedule_name` / `sensor_name` pickers. */
  availableJobs: string[];
  availableSchedules: string[];
  availableSensors: string[];
}

/** Words in a component's name that mark it as being that kind of thing (not just bundling one). */
const PRIMARY_KEYWORD: Partial<Record<Produces, string>> = {
  schedule: 'schedule',
  sensor: 'sensor',
  asset_check: 'check',
  resource: 'resource',
  io_manager: 'io_manager',
};

const KINDS: Record<Produces, string> = {
  asset: 'tables and files', multi_asset: 'tables and files', asset_check: 'checks', job: 'jobs', schedule: 'schedules', sensor: 'sensors',
  resource: 'connections', io_manager: 'storage', partitions_def: 'partitions', other: 'other',
};

interface AddComponentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  onConfigure: (payload: ConfigureAuthoringPayload) => void;
  /** Optional pre-filter on `produces`. When set, only types whose
   *  produces list contains at least one of these values render.
   *  Populated by context-aware entry points ("Add schedule" on the
   *  Schedules tab passes ['schedule']). */
  initialProducesFilter?: Produces[];
  /** The library component that was picked already, by id: only where it goes is asked. */
  picked?: string;
}

interface UnifiedTypeRow {
  fullName: string;
  displayName: string;
  namespace: string | null;
  description: string | null;
  example: string | null;
  dataSchema: any | null;
  category?: string;
  icon?: string | null;
  tags?: string[];
  isAppManaged?: boolean;
  /** For community-manifest templates: the manifest id (e.g. `airtable_ingestion`).
   *  Presence of this field means "install via CLI on Continue." */
  communityId?: string;
  /** Dagster primitives this component creates. Sourced from the
   *  manifest's `produces` field when present; otherwise inferred
   *  from the dataSchema property names. */
  produces?: Produces[];
}


/**
 * Heuristic fallback for types where the manifest hasn't published
 * a `produces` field (Dagster+ locs, Designer's built-in registry).
 * Reads schema property names and returns the primitives the component
 * probably creates. Multi-produces when several markers hit.
 */
function inferProduces(dataSchema: any): Produces[] {
  const props = dataSchema?.properties ?? {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(props, k);
  const out: Produces[] = [];
  const hasCron = has('cron_schedule') || has('schedule') || has('crontab');
  const hasJobName = has('job_name');
  const hasAssetSel = has('asset_selection') || has('selection');
  const hasAssetName = has('asset_name') || has('asset_key');
  const hasCheckKind = has('check_kind') || has('check_name') || has('checks');
  if (hasCron) out.push('schedule');
  if (hasJobName || (hasCron && hasAssetSel)) out.push('job');
  if (hasAssetName) out.push('asset');
  if (hasAssetSel && !hasAssetName) {
    // asset_selection alone typically means "operates over assets"
    // rather than creating one — treat as a job-shaped input signal
    // only if we didn't already tag as schedule/job.
  }
  if (hasCheckKind) out.push('asset_check');
  return out;
}

/** A library component as a row. Its form is read when it is picked. */
function libraryRow(t: CommunityTemplate): UnifiedTypeRow {
  return {
    fullName: t.id, displayName: t.name, namespace: 'community', description: t.description || null, example: null, dataSchema: null,
    category: t.category, icon: t.icon, tags: t.tags, communityId: t.id, produces: t.produces,
  };
}

export function AddComponentModal({
  open,
  onOpenChange,
  projectId,
  onConfigure,
  initialProducesFilter,
  picked,
}: AddComponentModalProps) {
  const [deployments, setDeployments] = useState<AuthoredDeployment[]>([]);
  const [loadingDeployments, setLoadingDeployments] = useState(false);
  // Starts on the deployment the project shows.
  const own = useProjectStore((s) => s.currentProject?.dagster_plus_deployment) ?? '';
  const [deployment, setDeployment] = useState<string>(own);
  useEffect(() => { if (open) setDeployment(own); }, [open, own]);

  const [locations, setLocations] = useState<AuthoredLocation[]>([]);
  const [loadingLocations, setLoadingLocations] = useState(false);
  const [locationsError, setLocationsError] = useState<string | null>(null);
  const [location, setLocation] = useState<string>('');

  // Orientation banner — collapsed state persists across opens so a
  // user who's read it once doesn't get re-explained every time.
  const [bannerOpen, setBannerOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('addComponentBanner.collapsed') === '0'; }
    catch { return false; }
  });
  const toggleBanner = () => {
    setBannerOpen((prev) => {
      const next = !prev;
      try { localStorage.setItem('addComponentBanner.collapsed', next ? '0' : '1'); } catch {}
      return next;
    });
  };

  const [types, setTypes] = useState<UnifiedTypeRow[]>([]);
  const [loadingTypes, setLoadingTypes] = useState(false);
  const [typesError, setTypesError] = useState<string | null>(null);
  const [producesFilter, setProducesFilter] = useState<Set<Produces>>(new Set());

  // Reset produces filter when the modal opens with a new preset.
  useEffect(() => {
    if (open) setProducesFilter(new Set(initialProducesFilter ?? []));
  }, [open, initialProducesFilter]);

  const isSandbox = location === SANDBOX_LOCATION_NAME;
  const repository = locations.find((l) => l.name === location)?.repository ?? null;

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoadingDeployments(true);
    authoredApi.deployments(projectId)
      .then((r) => {
        if (!alive) return;
        setDeployments(r.deployments);
        const first = r.deployments.find((d) => d.type === 'PRODUCTION') ?? r.deployments[0];
        setDeployment((now) => (r.deployments.some((d) => d.name === now) ? now : first?.name ?? ''));
      })
      .catch(() => { /* sandbox-only path still fine */ })
      .finally(() => { if (alive) setLoadingDeployments(false); });
    return () => { alive = false; };
  }, [open, projectId]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoadingLocations(true);
    setLocationsError(null);
    authoredApi.locations(projectId, deployment || undefined)
      .then((r) => {
        if (!alive) return;
        setLocations(r.locations);
        // Where it went last time. Otherwise only pick by ourselves when there is one place: a wrong guess ends in someone's repository.
        const last = localStorage.getItem(`addComponent.location.${projectId}`);
        const live = r.locations.filter((l) => l.source === 'dagster_plus');
        const preferred = r.locations.find((l) => l.name === last) ?? (live.length > 1 ? undefined : live[0] ?? r.locations[0]);
        setLocation(preferred?.name ?? '');
      })
      .catch((e) => { if (alive) setLocationsError(e?.message || String(e)); })
      .finally(() => { if (alive) setLoadingLocations(false); });
    return () => { alive = false; };
  }, [open, projectId, deployment]);

  useEffect(() => {
    if (!open || !location) { setTypes([]); return; }
    let alive = true;
    setLoadingTypes(true);
    setTypesError(null);

    const load = async () => {
      try {
        if (location === SANDBOX_LOCATION_NAME) {
          // Sandbox catalog = Designer's local registry (~16 built-ins)
          // + the full community manifest (~900 templates). The user
          // sees one unified list; on Continue we route to the right
          // installer.
          const [localRes, manifestRes] = await Promise.all([
            componentsApi.list(),
            communityTemplatesApi.manifest().catch(() => ({ components: [] as CommunityTemplate[] })),
          ]);
          if (!alive) return;
          const local: UnifiedTypeRow[] = localRes.components.map((c: ComponentSchema) => ({
            fullName: c.type,
            displayName: c.name,
            namespace: c.module ?? null,
            description: c.description || null,
            example: null,
            dataSchema: c.schema || null,
            category: c.category,
            produces: inferProduces(c.schema),
          }));
          setTypes([...local, ...(manifestRes.components || []).map(libraryRow)]);
        } else {
          // Code that lives on GitHub can take any library component, through a pull request.
          // The team's own ones take seconds to ask for, so the library doesn't wait for them.
          const asked = authoredApi.componentTypes(projectId, location, deployment || undefined)
            .catch((e) => { if (!repository) throw e; return { types: [] as ComponentTypeInfo[], error: undefined }; });
          const library = repository ? await communityTemplatesApi.manifest() : { components: [] as CommunityTemplate[] };
          if (!alive) return;
          if (repository) {
            setTypes((library.components || []).map(libraryRow));
            setLoadingTypes(false);
          }
          const r = await asked;
          if (!alive) return;
          if (r.error && !repository) setTypesError(r.error);
          // Filter to `isAppManaged: true` — the other types Dagster+
          // returns are stateless built-ins (dagster.DefsFolderComponent,
          // dagster.DefinitionsComponent, etc.) that aren't backed by
          // per-instance state, so authoring them via this flow has no
          // meaning. This matches Dagster+'s own component picker.
          //
          // Dedupe by class name too — Dagster+ registers each type
          // under both the canonical namespace and a doubled variant
          // (e.g. `hooli_data_eng.components.X` AND
          // `hooli_data_eng.hooli_data_eng.components.X`). We keep the
          // shortest full-name, which is always the canonical form.
          const rows = (r.types || [])
            // A location that has the library lists all of it: those rows come from the library itself, below.
            .filter((t: ComponentTypeInfo) => t.isAppManaged && !(repository && t.namespace?.startsWith('dagster_community_components')))
            .map((t: ComponentTypeInfo): UnifiedTypeRow => {
              const dataSchema = t.formSchema?.dataSchema ?? t.schema ?? null;
              return {
                fullName: t.namespace ? `${t.namespace}.${t.name}` : t.name,
                displayName: t.name,
                namespace: t.namespace,
                description: t.description,
                example: t.example,
                dataSchema,
                isAppManaged: t.isAppManaged,
                produces: inferProduces(dataSchema),
              };
            });
          const byName = new Map<string, UnifiedTypeRow>();
          for (const row of rows) {
            const existing = byName.get(row.displayName);
            if (!existing || row.fullName.length < existing.fullName.length) {
              byName.set(row.displayName, row);
            }
          }
          setTypes([...byName.values(), ...(library.components || []).map(libraryRow)]);
        }
      } catch (e: any) {
        if (alive) setTypesError(e?.response?.data?.detail || e?.message || String(e));
      } finally {
        if (alive) setLoadingTypes(false);
      }
    };
    load();
    return () => { alive = false; };
  }, [open, projectId, location, deployment, repository]);

  const cards = useMemo(() => {
    const wanted = types.filter((t) => !producesFilter.size || (t.produces ?? []).some((k) => producesFilter.has(k)));
    const all = wanted.map((t) => ({
      id: t.fullName, name: plainName(t.displayName), description: t.description, category: t.category, icon: t.icon, tags: t.tags, own: !!t.isAppManaged, type: t,
    }));
    // "+ Add → Schedule" should start with schedules, not with the 65 jobs that happen to ship one.
    const keyword = producesFilter.size === 1 ? PRIMARY_KEYWORD[Array.from(producesFilter)[0]] : undefined;
    const named = (c: { id: string; name: string }) => (keyword && `${c.id} ${c.name}`.toLowerCase().includes(keyword) ? 0 : 1);
    return keyword ? all.sort((a, b) => named(a) - named(b)) : all;
  }, [types, producesFilter]);

  const pickedCard = picked ? cards.find((c) => c.type.communityId === picked) : undefined;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const pick = async ({ id, name, type: selectedType }: (typeof cards)[number]) => {
    if (!location || busyId) return;
    setBusyId(id);
    setTypesError(null);
    try {
      await configure(selectedType, name);
    } catch (e: any) {
      setTypesError(`${name} can't be added right now. ${e?.response?.data?.detail || e?.message || String(e)}`);
    } finally {
      setBusyId(null);
      setBusyMessage(null);
    }
  };

  const configure = async (selectedType: UnifiedTypeRow, name: string) => {

    let effectiveType = selectedType;

    // Community template? Install first — the CLI drops files into the
    // sandbox and adds Python deps. After install we ask the SANDBOX
    // (not Designer's own registry) for the newly-registered type's
    // schema. The sandbox's Python env is separate from Designer's;
    // Designer's `componentsApi.list()` only sees types installed in
    // Designer's own venv, so post-install we have to query
    // `componentTypesForLocationOrError` on the sandbox subprocess.
    if (isSandbox && selectedType.communityId) {
      setBusyMessage(`Setting up ${name} on this computer. This takes about 30 seconds the first time.`);
      {
        const r = await designerLocApi.installCommunityComponent(projectId, selectedType.communityId);
        const canonicalType = r.component_type;
        if (canonicalType) {
          // Ask the sandbox subprocess for its updated type list.
          const sandboxTypes = await authoredApi.componentTypes(projectId, SANDBOX_LOCATION_NAME);
          const match = sandboxTypes.types.find(
            (t) => (t.namespace ? `${t.namespace}.${t.name}` : t.name) === canonicalType
          );
          if (match) {
            effectiveType = {
              ...selectedType,
              fullName: canonicalType,
              displayName: match.name,
              namespace: match.namespace ?? null,
              description: match.description ?? selectedType.description,
              example: match.example,
              dataSchema: match.formSchema?.dataSchema ?? match.schema ?? null,
            };
          } else {
            // Sandbox knows the type by a different canonical name —
            // proceed with what we have; ConfigModal falls back to YAML.
            effectiveType = { ...selectedType, fullName: canonicalType };
          }
        }
      }
    }

    if (!isSandbox && selectedType.communityId) {
      const r = await authoredApi.libraryType(projectId, selectedType.communityId);
      effectiveType = { ...selectedType, fullName: r.type, dataSchema: r.schema };
    }

    let initialAttributes: Record<string, any> = {};
    if (effectiveType.example) {
      try {
        const doc = yaml.load(effectiveType.example) as any;
        if (doc?.attributes && typeof doc.attributes === 'object') {
          initialAttributes = doc.attributes;
        }
      } catch { /* fall through */ }
    }

    const schema: ComponentSchema = {
      type: effectiveType.fullName,
      name,
      module: effectiveType.namespace ?? '',
      description: effectiveType.description ?? '',
      category: effectiveType.category ?? 'custom',
      attributes: {},
      schema: effectiveType.dataSchema ?? {},
    };

    let availableAssets: string[] = [];
    let availableJobs: string[] = [];
    let availableSchedules: string[] = [];
    let availableSensors: string[] = [];
    if (!isSandbox) {
      try {
        const [a, p] = await Promise.all([
          authoredApi.assets(projectId, deployment || undefined, location),
          authoredApi.primitives(projectId, deployment || undefined, location),
        ]);
        availableAssets = a.asset_keys;
        availableJobs = p.jobs;
        availableSchedules = p.schedules;
        availableSensors = p.sensors;
      } catch { /* leave empty on error */ }
    }

    localStorage.setItem(`addComponent.location.${projectId}`, location);
    onConfigure({
      componentType: effectiveType.fullName,
      displayName: name,
      schema,
      initialAttributes,
      location,
      deployment: isSandbox ? null : (deployment || null),
      target: isSandbox ? 'sandbox' : 'cloud_draft',
      availableAssets,
      availableJobs,
      availableSchedules,
      availableSensors,
    });
    onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content className="fixed left-1/2 top-[6vh] z-50 w-[860px] max-w-[95vw] -translate-x-1/2 rounded-lg bg-white shadow-2xl border border-gray-200 flex flex-col max-h-[88vh]">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3 flex-shrink-0">
            <Dialog.Title className="text-base font-semibold text-gray-900">Add to this project</Dialog.Title>
            <Dialog.Close className="rounded p-1 text-gray-500 hover:bg-gray-100">
              <X className="w-4 h-4" />
            </Dialog.Close>
          </div>
          <div className="px-5 py-4 space-y-4 overflow-auto">
            <Dialog.Description className="text-xs text-gray-500">
              {picked ? 'Pick where it goes. You fill in its settings next.' : 'Pick where it goes and what to add. You fill in its settings next.'}
            </Dialog.Description>

            {/* Orientation banner. Collapsible so a returning user gets it
                out of the way, and stays collapsed across opens via
                localStorage. Keeps the flow legible for first-time users
                and demos even when the deployment has no supported
                components. */}
            <div className="rounded-md border border-sky-200 bg-sky-50 text-sky-900">
              <button
                type="button"
                onClick={toggleBanner}
                className="w-full flex items-center gap-2 px-3 py-2 text-[11.5px] font-medium text-left hover:bg-sky-100/50 rounded-md"
                aria-expanded={bannerOpen}
              >
                {bannerOpen ? <ChevronDown className="w-3.5 h-3.5 text-sky-600" /> : <ChevronRight className="w-3.5 h-3.5 text-sky-600" />}
                <Info className="w-3.5 h-3.5 text-sky-600" />
                <span className="flex-1">Nothing here changes what is live</span>
              </button>
              {bannerOpen && (
                <div className="px-3 pb-2.5 pl-9 text-[11.5px] leading-snug space-y-1">
                  <p>Where your change goes depends on the target you pick:</p>
                  <ul className="space-y-0.5 pl-3.5 list-disc marker:text-sky-400">
                    <li><strong>A code location on GitHub</strong>: a pull request. Dagster+ builds a branch deployment from it, a separate copy to try your change in. Merging makes it live.</li>
                    <li><strong>A code location with editable components of its own</strong>: you can also preview those on a branch deployment before there is a pull request.</li>
                    <li><strong>Designer sandbox</strong>: only on this computer, as real files.</li>
                  </ul>
                </div>
              )}
            </div>


            {deployments.length > 0 && (
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1 flex items-center gap-1.5">
                  Dagster+ deployment
                </label>
                <select
                  value={deployment}
                  onChange={(e) => setDeployment(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  disabled={loadingDeployments}
                >
                  <optgroup label="Long-lived">
                    {deployments.filter((d) => d.type === 'PRODUCTION').map((d) => (
                      <option key={d.id} value={d.name}>{d.display_name}</option>
                    ))}
                  </optgroup>
                  {deployments.some((d) => d.type === 'BRANCH') && (
                    <optgroup label="Branch deployments">
                      {deployments.filter((d) => d.type === 'BRANCH').map((d) => (
                        <option key={d.id} value={d.name}>{d.display_name}</option>
                      ))}
                    </optgroup>
                  )}
                </select>
                <p className="mt-1 text-[11px] text-gray-500">Your change is tried out in a copy, never in the deployment itself.</p>
              </div>
            )}

            <div className="min-h-[80px]">
              <label className="block text-xs font-medium text-gray-700 mb-1">Where it goes</label>
              {loadingLocations ? (
                <div className="flex items-center gap-2 text-xs text-gray-500 h-[38px]"><Loader2 className="w-3 h-3 animate-spin" /> Loading locations…</div>
              ) : locationsError ? (
                <div className="flex items-center gap-2 text-xs text-red-700 h-[38px]"><AlertTriangle className="w-3 h-3" /> {locationsError}</div>
              ) : locations.length === 0 ? (
                <div className="text-xs text-gray-500 h-[38px] flex items-center">No locations available.</div>
              ) : (
                <>
                  <select
                    value={location}
                    onChange={(e) => setLocation(e.target.value)}
                    aria-label="Where it goes"
                    className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    {!location && <option value="">Choose…</option>}
                    {locations.map((l) => (
                      <option key={l.name} value={l.name}>
                        {l.name === SANDBOX_LOCATION_NAME ? 'Designer sandbox (laptop)' : l.name}
                        {l.source === 'dagster_plus' ? ' · Dagster+' : ''}
                      </option>
                    ))}
                  </select>
                  {locations.filter((l) => l.source === 'dagster_plus').length === 0 && (
                    <p className="mt-1 text-[11px] text-gray-500">
                      None of this deployment's code locations accept new components, so they go in your Designer sandbox.
                    </p>
                  )}
                </>
              )}
              {isSandbox ? (
                <div className="mt-1 inline-flex items-center gap-1 text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
                  <Sparkles className="w-3 h-3" /> Full catalog available · installs on demand · saves as real files
                </div>
              ) : location && repository ? (
                <p className="mt-1 text-[11px] text-gray-600 leading-snug">
                  This becomes a pull request on <strong>{repository}</strong>. Dagster+ builds a separate copy with your change in it, so you can try it
                  first. The live one changes only when the pull request is merged.
                </p>
              ) : location && (() => {
                const dep = deployments.find((d) => d.name === deployment);
                const isBranch = dep?.type === 'BRANCH';
                return (
                  <div className="mt-1 space-y-1">
                    <div className="inline-flex items-center gap-1 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">
                      <ShieldAlert className="w-3 h-3" /> Limited to types registered in this location · saves as a draft (promote via PR)
                    </div>
                    <p className="text-[11px] text-gray-600 leading-snug">
                      {isBranch ? (
                        <>
                          <strong>Preview applies to <code className="text-[10px]">{deployment}</code> directly.</strong>{' '}
                          It's already a branch deployment, so Designer skips the fork step (~1s per apply).
                          Any user with access to this BD sees your in-flight state.
                        </>
                      ) : (
                        <>
                          <strong>Preview will fork a fresh branch deployment</strong> off <code className="text-[10px]">{deployment}</code>{' '}
                          (state can't be mutated on a long-lived deployment). First boot ~30–90s while Dagster+ pulls the image;
                          subsequent applies to the same fork ~1s. Designer names the fork <code className="text-[10px]">designer/…-{location}</code>.
                        </>
                      )}
                    </p>
                  </div>
                );
              })()}
            </div>

            <div>
              <h3 className="mb-1 text-xs font-medium text-gray-700">What to add</h3>
              {loadingTypes ? (
                <p className="flex h-64 items-center justify-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Getting the list…</p>
              ) : !types.length ? (
                !typesError && <p className="py-8 text-center text-sm text-gray-500">{location ? 'Nothing can be added here.' : 'Pick where it goes first.'}</p>
              ) : picked ? (
                pickedCard ? (
                  <div className="flex items-center justify-between gap-3 rounded-md border border-gray-200 px-3 py-2">
                    <span className="text-sm font-medium text-gray-900">{pickedCard.name}</span>
                    <button type="button" disabled={!!busyId} onClick={() => void pick(pickedCard)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-accent disabled:opacity-50">
                      {busyId && <Loader2 className="h-4 w-4 animate-spin" />} Fill in its settings
                    </button>
                  </div>
                ) : <p className="py-4 text-sm text-gray-600">This can't be added there. Pick another place.</p>
              ) : (
                <ComponentCards all={cards} busyId={busyId} onPick={(c) => void pick(c)}
                  only={producesFilter.size ? Array.from(producesFilter).map((k) => KINDS[k]).join(', ') : null} onClearOnly={() => setProducesFilter(new Set())} />
              )}
              {typesError && <p role="alert" className="mt-2 flex items-center gap-2 text-xs text-red-700"><AlertTriangle className="h-3 w-3" /> {typesError}</p>}
              {busyMessage && <p className="mt-2 text-xs text-gray-600">{busyMessage}</p>}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
