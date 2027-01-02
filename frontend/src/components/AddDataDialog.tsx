import { cardText, findComponents } from '@/lib/componentGroups';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  X, Search, Loader2, Database, Cloud, FileText, Boxes, Globe, Sparkles, ArrowRight,
  Users, Megaphone, LifeBuoy, Wallet, Share2, Briefcase, Radio, Activity, Shield,
} from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { fromLibrary } from '@/lib/liveAuthoring';
import { useLivePlace } from '@/lib/livePlace';
import { LivePlaceField } from './LivePlaceField';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { rememberDisplayName } from '@/lib/componentDisplayNames';
import { notify } from './Notifications';
import { API_BASE, designerLocApi, authoredApi, projectsApi, ingestionAssistantApi, SANDBOX_LOCATION_NAME } from '@/services/api';
import type { IngestionPrefill } from '../lib/ingestionWizardFlow';
import type { ConfigureAuthoringPayload } from './AddComponentModal';
import { sayNotAdded, installViaCli, packagesPending, packagesReady } from '../lib/installViaCli';
import { current, dropSuperseded } from '../lib/ingestionCatalog';

interface ManifestComponent {
  id: string;
  name: string;
  category: string;
  description: string;
  summary?: string;
  tags?: string[];
  // Business-domain grouping authored per-component in the manifest
  // itself (added in the "Ingestion cleanup ... add vertical taxonomy"
  // manifest commit) -- a real classification instead of guessing from
  // an id/name regex. Only the ingestion-shaped categories have one so
  // far; everything else falls back to the BINS heuristic below.
  vertical?: string | null;
}

interface AddDataDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called with the installed component_type once a source is picked +
   *  installed. Wired to the same setAddingComponentType path the
   *  palette uses so the config modal opens immediately. Only used for
   *  plain local projects -- see onCloudSourcePicked for Dagster+. */
  onSourcePicked: (componentType: string, prefill?: IngestionPrefill) => void;
  /** Dagster+ projects have no local defs.py to install into (see
   *  IngestionsPanel's isCloud handling) -- a plain `onSourcePicked`
   *  install silently went nowhere, since nothing ever carries a
   *  locally-written component to the real deployment. For these
   *  projects, install into the Designer-managed sandbox instead (the
   *  same mechanism AddComponentModal's "Add component" entry point
   *  already uses) and hand the result to the shared
   *  draftAuthoring/ComponentConfigModal(mode="draft") flow in App.tsx
   *  via this payload, so "Promote to PR" / "Publish to Dagster+"
   *  (already built, see SandboxStatusPill) picks it up same as any
   *  other sandbox-authored component.
   */
  onCloudSourcePicked?: (payload: ConfigureAuthoringPayload) => void;
  /** Search to start with when the dialog opens (the welcome screen's "Load a spreadsheet" passes "csv"). */
  initialQuery?: string;
  /** A source to set up right away, without choosing one from the list. The list shows if that doesn't work. */
  pick?: string;
}

// Only ingestion-shaped categories from the community manifest — we want
// this dialog to feel like "connect to a data source", not the full palette.
// "security" joined ingestion/source here in the same manifest commit that
// added `vertical` -- it recategorized audit-log-style ingestion
// components (aws_cloudtrail_ingestion, audit_logs_to_splunk, ...) out of
// "ingestion" into their own category; without adding it here those real
// ingestion sources would silently vanish from this picker.
const DATA_CATEGORIES = new Set(['ingestion', 'source', 'security']);

// Business-vertical groups, keyed by the manifest's `vertical` value --
// checked BEFORE the regex BINS below, since an authored classification
// beats a name/id guess whenever one exists. Order here is also the
// display order once mapped through VERTICAL_ORDER.
type GroupMeta = { label: string; icon: any };
const VERTICAL_META: Record<string, GroupMeta> = {
  'crm-sales': { label: 'CRM & sales', icon: Users },
  marketing: { label: 'Marketing', icon: Megaphone },
  support: { label: 'Customer support', icon: LifeBuoy },
  'finance-hr': { label: 'Finance & HR', icon: Wallet },
  social: { label: 'Social media', icon: Share2 },
  productivity: { label: 'Productivity & docs', icon: Briefcase },
  database: { label: 'Databases & warehouses', icon: Database },
  'cloud-storage': { label: 'Cloud storage', icon: Cloud },
  streaming: { label: 'Streaming & event data', icon: Radio },
  'devops-observability': { label: 'DevOps & observability', icon: Activity },
  security: { label: 'Security & audit logs', icon: Shield },
  internal: { label: 'Internal / platform', icon: Boxes },
};
const VERTICAL_ORDER = Object.keys(VERTICAL_META);

// Sub-category bins driven by name heuristics -- the fallback for
// whatever the manifest hasn't given a `vertical` yet (most non-ingestion
// components, plus generic query/reader sources like
// aws_cloudwatch_metrics_query). Ordered — first match wins. Left as a
// table so it's easy to nudge new components into a bucket without
// touching the render logic.
type Bin = { id: string; label: string; icon: any; match: (id: string, name: string) => boolean };
const BINS: Bin[] = [
  {
    id: 'files',
    label: 'Files',
    icon: FileText,
    match: (id, name) => /csv|excel|xlsx|json|parquet|xml|tsv|feather|orc|avro|txt|file|upload|s3|gcs|gs_|azure_blob|adls|minio|ftp|sftp/i.test(id + ' ' + name),
  },
  {
    id: 'databases',
    label: 'Databases & warehouses',
    icon: Database,
    match: (id, name) => /postgres|mysql|mariadb|sqlserver|mssql|oracle|snowflake|bigquery|redshift|clickhouse|duckdb|databricks|athena|presto|trino|singlestore|cockroach|db2|firebolt|motherduck|sqlite/i.test(id + ' ' + name),
  },
  {
    id: 'saas',
    label: 'Apps',
    icon: Cloud,
    match: (id, name) => /salesforce|hubspot|servicenow|workday|adobe|google_analytics|google_ads|facebook|linkedin|twitter|shopify|stripe|zendesk|jira|asana|notion|airtable|slack|intercom|marketo|mailchimp|pipedrive|zoho|freshdesk|greenhouse|okta|auth0|braze|iterable|amplitude|segment|mixpanel|heap|posthog|klaviyo|onelogin/i.test(id + ' ' + name),
  },
  {
    id: 'apis',
    label: 'APIs & webhooks',
    icon: Globe,
    match: (id, name) => /rest_api|api_|_api$|webhook|graphql|soap|json_api/i.test(id + ' ' + name),
  },
  {
    id: 'synthetic',
    label: 'Synthetic & demo data',
    icon: Sparkles,
    match: (id, name) => /synthetic|mock|sample|demo|faker|generate/i.test(id + ' ' + name),
  },
];
const USUAL = ['file_ingestion', 'google_sheets_ingestion', 'dataframe_from_table', 'rest_api_ingestion', 'stripe_ingestion', 'hubspot_ingestion'];
const OTHER_BIN: Bin = { id: 'other', label: 'Other sources', icon: Boxes, match: () => true };

type Group = { key: string; label: string; icon: any };

function classify(comp: ManifestComponent): Group {
  if (comp.vertical && VERTICAL_META[comp.vertical]) {
    return { key: `vertical:${comp.vertical}`, ...VERTICAL_META[comp.vertical] };
  }
  const bin = BINS.find((b) => b.match(comp.id, comp.name)) ?? OTHER_BIN;
  return { key: `bin:${bin.id}`, label: bin.label, icon: bin.icon };
}

export function AddDataDialog({ open, onOpenChange, onSourcePicked, onCloudSourcePicked, initialQuery, pick }: AddDataDialogProps) {
  // The install-mode footer is a power-user choice: shown only with advanced features on (always outside Simple mode).
  const { advanced } = useSimpleMode();
  // The picked card's name, handed to the setup form so its title matches what the person clicked.
  const pickedNameRef = useRef<string | null>(null);
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (open && initialQuery !== undefined) setQuery(initialQuery);
  }, [open, initialQuery]);
  const [installingId, setInstallingId] = useState<string | null>(null);
  // With one already picked for them ("Load a spreadsheet"), the whole list is only in the way while its form is made ready.
  const [browsing, setBrowsing] = useState(false);
  // The one whose form should open when it is ready. Closing this, or going for another, takes that back.
  const wantedRef = useRef<string | null>(null);
  useEffect(() => { if (open) setBrowsing(false); else { wantedRef.current = null; setInstallingId(null); } }, [open]);
  const [describing, setDescribing] = useState(false);
  const [describeError, setDescribeError] = useState<string | null>(null);
  const prefillRef = useRef<IngestionPrefill | null>(null);
  const { currentProject, loadProject } = useProjectStore();
  const queryClient = useQueryClient();
  const at = useLivePlace();
  const isCloud = at.live;

  const { data: manifest, isLoading } = useQuery({
    queryKey: ['community-templates-manifest'],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/templates/manifest`);
      if (!res.ok) throw new Error('Failed to load community manifest');
      return res.json() as Promise<{ components: ManifestComponent[] }>;
    },
    staleTime: 15 * 60 * 1000,
    enabled: open,
  });

  const install = useMutation({
    mutationFn: async (componentId: string) => {
      if (!currentProject) throw new Error('No project selected');
      setInstallingId(componentId);
      wantedRef.current = componentId;

      // Dagster+ projects have no local src/ tree a real deployment ever
      // reads from -- installing via the local CLI path (below) writes
      // into a scratch directory nobody promotes, so "Add data" silently
      // did nothing. Route through the Designer-managed sandbox instead,
      // same as AddComponentModal's "Add component" entry point: install
      // there for real, then let the caller route the result into the
      // shared draftAuthoring/ComponentConfigModal(mode="draft") flow so
      // Promote-to-PR / Publish-to-Dagster+ (SandboxStatusPill) can pick
      // it up like any other sandbox-authored component.
      const comp = manifest?.components.find((c) => c.id === componentId);
      const described = prefillRef.current;
      const filledIn = { ...described?.attributes, ...(described?.assetName ? { asset_name: described.assetName } : {}) };
      // Into a project on Dagster+: its form comes from the library, and what is filled in becomes a pull request.
      if (at.byPullRequest) {
        const payload = await fromLibrary(currentProject.id, currentProject.dagster_plus_deployment ?? null, at.place, { id: componentId, name: comp?.name ?? componentId, category: 'ingestion', description: comp?.description }, filledIn);
        return { component_type: payload.componentType, cloudPayload: payload };
      }
      if (isCloud) {
        await designerLocApi.ensure(currentProject.id);
        const r = await designerLocApi.installCommunityComponent(currentProject.id, componentId);
        const componentType = r.component_type;
        if (!componentType) {
          throw new Error('Sandbox install succeeded but did not report a component type.');
        }
        const sandboxTypes = await authoredApi.componentTypes(currentProject.id, SANDBOX_LOCATION_NAME);
        const match = sandboxTypes.types.find(
          (t) => (t.namespace ? `${t.namespace}.${t.name}` : t.name) === componentType,
        );
        let initialAttributes: Record<string, any> = {};
        if (match?.example) {
          try {
            const { default: yaml } = await import('js-yaml');
            const doc = yaml.load(match.example) as any;
            if (doc?.attributes && typeof doc.attributes === 'object') initialAttributes = doc.attributes;
          } catch { /* fall through with empty attributes */ }
        }
        const payload: ConfigureAuthoringPayload = {
          componentType,
          displayName: match?.name ?? comp?.name ?? componentId,
          schema: match
            ? {
                type: componentType,
                name: match.name,
                module: match.namespace ?? '',
                description: match.description ?? comp?.description ?? '',
                category: 'ingestion',
                attributes: {},
                schema: match.formSchema?.dataSchema ?? match.schema ?? {},
              }
            : null,
          initialAttributes: { ...initialAttributes, ...filledIn },
          location: SANDBOX_LOCATION_NAME,
          deployment: null,
          target: 'sandbox',
          availableAssets: [],
          availableJobs: [],
          availableSchedules: [],
          availableSensors: [],
        };
        return { component_type: componentType, cloudPayload: payload };
      }

      const res = await installViaCli(componentId, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // template_only: install the component but DO NOT drop a demo
        // defs.yaml on the graph. The config modal opens next so the
        // user picks whether to instantiate it — if they cancel,
        // nothing lands. See install-via-cli's early-return branch.
        body: JSON.stringify({ project_id: currentProject.id, config: {}, template_only: true }),
      }, { openFirst: true });
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) throw new Error(body.detail || 'Install failed');
      return body as { component_type: string; cloudPayload?: undefined };
    },
    onSuccess: async (data, componentId) => {
      if (wantedRef.current !== componentId) return;
      if (data.cloudPayload) {
        if (!onCloudSourcePicked) {
          notify.error('Its form can’t be opened from here. Use Add data on the Ingestions page.');
          return;
        }
        prefillRef.current = null;
        onCloudSourcePicked(data.cloudPayload);
        onOpenChange(false);
        return;
      }
      if (currentProject) {
        void queryClient.invalidateQueries({ queryKey: ['installed-components', currentProject.id] });
        // The form may have opened from what the library publishes. The next one asks what got installed.
        if (packagesPending(currentProject.id)) {
          const pid = currentProject.id;
          void packagesReady(pid).then(() => queryClient.invalidateQueries({ queryKey: ['component', data.component_type, pid], refetchType: 'none' }));
        }
      }
      const prefill = prefillRef.current;
      prefillRef.current = null;
      rememberDisplayName(data.component_type, pickedNameRef.current);
      onSourcePicked(data.component_type, prefill ?? undefined);
      onOpenChange(false);
    },
    onError: sayNotAdded,
    onSettled: (_data, _error, id) => setInstallingId((now) => (now === id ? null : now)),
  });

  const picked = pick ? manifest?.components.find((c) => c.id === pick) : undefined;
  useEffect(() => {
    if (!open || !picked) return;
    if (isCloud) { setQuery(picked.name); return; } // which project comes first
    pickedNameRef.current = picked.name;
    install.mutate(picked.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, picked]);

  const gettingReady = !!pick && !isCloud && !browsing && !install.isError && (isLoading || !!picked);

  /** Describe it in a sentence: the assistant picks the component and pre-fills what it can, then the wizard opens. */
  const describe = async () => {
    setDescribing(true);
    setDescribeError(null);
    try {
      const r = await ingestionAssistantApi.fill(query);
      if (!r.component_id) {
        setDescribeError(r.summary || 'Nothing in the catalog matches that. Try the search below.');
        return;
      }
      prefillRef.current = {
        assetName: r.asset_name || undefined,
        attributes: r.attributes,
        summary: r.summary,
        assumptions: r.assumptions,
        needsFromUser: r.needs_from_user,
      };
      install.mutate(r.component_id);
    } catch (e: any) {
      setDescribeError(e?.response?.data?.detail || e?.message || 'Could not reach the assistant.');
    } finally {
      setDescribing(false);
    }
  };

  const dataComponents = useMemo(() => {
    const all = current(manifest?.components);
    return dropSuperseded(all.filter((c) => DATA_CATEGORIES.has((c.category || '').toLowerCase())));
  }, [manifest]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!q) return dataComponents;
    return findComponents(dataComponents, q);
  }, [dataComponents, q]);

  const grouped = useMemo(() => {
    const buckets = new Map<string, Group & { items: ManifestComponent[] }>();
    for (const c of filtered) {
      const g = classify(c);
      if (!buckets.has(g.key)) buckets.set(g.key, { ...g, items: [] });
      buckets.get(g.key)!.items.push(c);
    }
    // Vertical groups first (an authored classification), then the
    // regex BINS fallback, then Other last.
    const order = [
      ...VERTICAL_ORDER.map((v) => `vertical:${v}`),
      ...BINS.map((b) => `bin:${b.id}`),
      `bin:${OTHER_BIN.id}`,
    ];
    const groups = order
      .map((key) => buckets.get(key))
      .filter((v): v is Group & { items: ManifestComponent[] } => !!v);
    // What most people come for: with 350 in all, a spreadsheet was a long way down, under thirteen CRMs.
    const usual = q ? [] : USUAL.map((id) => filtered.find((c) => c.id === id)).filter((c): c is ManifestComponent => !!c);
    if (usual.length) groups.unshift({ key: 'usual', label: 'Most used', icon: Sparkles, items: usual });
    // A search has the best matches first, so the group holding the best one leads.
    return q ? groups.sort((g1, g2) => filtered.indexOf(g1.items[0]) - filtered.indexOf(g2.items[0])) : groups;
  }, [filtered, q]);

  if (gettingReady) {
    return (
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 bg-black/50 z-50" />
          <Dialog.Content aria-describedby={undefined} className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-lg shadow-xl z-50 w-[440px] max-w-[95vw] p-6 text-center">
            <Loader2 className="mx-auto h-8 w-8 animate-spin text-indigo-500" />
            <Dialog.Title className="mt-4 text-lg font-semibold text-gray-900">{pick === 'file_ingestion' ? 'Next, choose your file' : `Next, set up ${picked?.name ?? 'your data'}`}</Dialog.Title>
            <p role="status" className="mt-1 text-sm text-gray-600">Getting the form ready. Only the first time, this can take a minute or two.</p>
            <div className="mt-5 flex justify-center gap-4 text-sm">
              <button type="button" onClick={() => { wantedRef.current = null; setInstallingId(null); setBrowsing(true); setQuery(''); }} className="text-indigo-600 hover:underline">Pick something else</button>
              <Dialog.Close asChild><button type="button" className="text-gray-500 hover:underline">Cancel</button></Dialog.Close>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    );
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/50 z-50" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-lg shadow-xl z-50 w-[880px] max-w-[95vw] h-[80vh] max-h-[720px] flex flex-col">
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
            <div>
              <Dialog.Title className="text-lg font-semibold text-gray-900">
                Add data
              </Dialog.Title>
              <p className="text-sm text-gray-500 mt-0.5">
                A file, a database, an app or a web address: pick where your data is.
                {dataComponents.length > 0 && (
                  <>
                    {' '}
                    <span className="font-medium text-gray-700">{dataComponents.length}</span> to choose from.
                  </>
                )}
              </p>
            </div>
            <Dialog.Close asChild>
              <button className="p-2 hover:bg-gray-100 rounded-lg" aria-label="Close">
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </Dialog.Close>
          </div>

          {/* Search */}
          <div className="space-y-3 px-6 py-3 border-b border-gray-100">
            <LivePlaceField at={at} />
            <div className="relative">
              <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                autoFocus
                placeholder="Search data sources — postgres, salesforce, s3, servicenow…"
                className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            {query.trim().split(/\s+/).length >= 3 && (
              <div className="mt-2 flex items-center gap-3 text-xs">
                <button
                  type="button"
                  onClick={describe}
                  disabled={describing || !!installingId || !!at.unpicked}
                  className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 font-medium text-white hover:bg-blue-700 disabled:opacity-60"
                >
                  {describing || !!installingId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                  Fill it in for me
                </button>
                <span className="text-gray-500">Picks the source and pre-fills what you described. You review everything before it's saved.</span>
              </div>
            )}
            {describeError && <p className="mt-2 text-xs text-amber-700">{describeError}</p>}
          </div>

          {/* Installing a source can take a minute or two the first time (it downloads packages). Say so plainly: a small
              spinner on the card alone read as "nothing happened" in a newcomer walkthrough. */}
          {installingId && (
            <div role="status" className="mx-6 mt-3 flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900">
              <Loader2 className="h-4 w-4 animate-spin flex-shrink-0" />
              <span>
                {at.byPullRequest ? 'Opening the form for' : 'Setting up'} <strong>{manifest?.components.find((c) => c.id === installingId)?.name ?? installingId}</strong>…
                {!at.byPullRequest && ' This can take a minute or two the first time. The setup form opens as soon as it’s ready.'}
              </span>
            </div>
          )}

          {/* Body */}
          <div className="flex-1 overflow-y-auto px-6 py-4">
            {isLoading && (
              <div className="flex items-center justify-center h-full text-gray-500 text-sm gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading data sources…
              </div>
            )}
            {!isLoading && filtered.length === 0 && (
              <div className="text-center text-sm text-gray-500 mt-8">
                No data sources match “{query}”. Try a different term or a broader keyword.
              </div>
            )}
            <div className="space-y-6">
              {grouped.map(({ key, label, icon: Icon, items }) => {
                return (
                  <section key={key}>
                    <div className="flex items-center gap-2 mb-2">
                      <Icon className="w-4 h-4 text-gray-500" />
                      <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wider">
                        {label}
                      </h3>
                      <span className="text-xs text-gray-400">{items.length}</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {items.slice(0, 24).map((comp) => (
                        <button
                          key={comp.id}
                          disabled={!!installingId || !!at.unpicked}
                          onClick={() => { pickedNameRef.current = comp.name; install.mutate(comp.id); }}
                          className="text-left p-3 border border-gray-200 rounded-lg hover:border-blue-300 hover:shadow-sm bg-white flex items-start gap-3 disabled:opacity-60 disabled:cursor-not-allowed group"
                        >
                          <div className="w-8 h-8 rounded bg-blue-50 border border-blue-100 flex items-center justify-center flex-shrink-0">
                            <Icon className="w-4 h-4 text-blue-600" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1">
                              <span className="text-sm font-medium text-gray-900 truncate">
                                {comp.name}
                              </span>
                              {installingId === comp.id && (
                                <Loader2 className="w-3 h-3 text-gray-400 animate-spin flex-shrink-0" />
                              )}
                            </div>
                            {cardText(comp) && (
                              <p className="text-xs text-gray-500 line-clamp-2 mt-0.5">
                                {cardText(comp)}
                              </p>
                            )}
                          </div>
                          <ArrowRight className="w-4 h-4 text-gray-300 group-hover:text-blue-500 flex-shrink-0 mt-1" />
                        </button>
                      ))}
                    </div>
                    {items.length > 24 && (
                      <p className="text-xs text-gray-400 mt-1">
                        Showing top 24 of {items.length} — narrow with search.
                      </p>
                    )}
                  </section>
                );
              })}
            </div>
          </div>

          {/* How components install for THIS project -- a project-wide
              choice (not per-pick), since it's really about the project's
              own character, not something worth deciding every time
              someone picks a source. See Project.component_install_mode's
              own docstring for what each mode does. Not shown for cloud
              projects -- they route installs through the sandbox entirely
              (see onCloudSourcePicked above), which doesn't go through
              install-via-cli at all. */}
          {!isCloud && currentProject && advanced && (
            <div className="px-6 py-2.5 border-t border-gray-100 flex items-center justify-between gap-3 bg-gray-50">
              <label className="text-xs text-gray-500 flex-shrink-0" title="Advanced. Leave as is unless you want to edit a step's code yourself.">How steps are added to the project</label>
              <select
                value={currentProject.component_install_mode || 'as_package'}
                onChange={async (e) => {
                  await projectsApi.update(currentProject.id, { component_install_mode: e.target.value as any });
                  await loadProject(currentProject.id);
                }}
                className="text-xs px-2 py-1 border border-gray-300 rounded bg-white"
              >
                <option value="as_package">Use the library (fastest, recommended)</option>
                <option value="vendored_latest">Copy the code in, keep it up to date</option>
                <option value="vendored_pinned">Copy the code in, never change it</option>
              </select>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
