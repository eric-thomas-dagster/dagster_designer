import { useEffect, useId, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Globe, Loader2, ChevronRight, Check, Play, Lock, Search, KeyRound } from 'lucide-react';
import { monitorSiteApi, projectsApi, type MonitorSiteOptions, type MonitorSiteRequest, type MonitorSiteTargetField } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { KeyNameField } from './KeyNameField';
import { BackButton } from './BackButton';
import { useProjectEnvVars } from './ingestion-wizard/EnvVarPicker';
import { notify } from './Notifications';

/**
 * "Publish monitor site": writes two components from Eric's component library into the project, wired together --
 * ingestion_monitor_site (or asset_check_monitor_site) builds the site folder, static_site_publish hosts it with the
 * site's asset as its upstream -- and offers to materialize both. Credentials are only ever env var names.
 */
interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  onCreated?: () => void;
}

type Step = 'site' | 'host' | 'protect' | 'review' | 'done';
const STEPS: Array<{ id: Step; label: string }> = [
  { id: 'site', label: 'Site' },
  { id: 'host', label: 'Hosting' },
  { id: 'protect', label: 'Protection' },
  { id: 'review', label: 'Review' },
];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASSET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const splitList = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

/** The config form's env_var credential widget (a NAME, with a warning when it looks like a pasted value), plus the
 *  project's own variables as suggestions. It never takes a value. */
function EnvVarNameInput({ projectId, value, onChange, label, help, usual }: {
  projectId: string; value: string; onChange: (v: string) => void; label: string; help?: string;
  /** What it is usually called, such as VERCEL_TOKEN. */
  usual: string;
}) {
  const { currentProject } = useProjectStore();
  const listId = useId();
  const { data: vars } = useProjectEnvVars(projectId);
  const looksLikeName = value === '' || ENV_NAME.test(value);
  const defined = (vars ?? []).some((v) => v.key === value);
  if (currentProject && !currentProject.is_dagster_plus) {
    return (
      <div>
        <span className="block text-xs font-medium text-gray-700 mb-1">{label}</span>
        <KeyNameField label={label} usual={usual} value={value} onChange={onChange}>{null}</KeyNameField>
        {help && <p className="mt-1 text-xs text-gray-500">{help}</p>}
      </div>
    );
  }
  return (
    <label className="block">
      <span className="block text-xs font-medium text-gray-700 mb-1">{label}</span>
      <div className="relative">
        <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
        <input
          list={listId}
          value={value}
          onChange={(e) => onChange(e.target.value.trim())}
          placeholder="ENV_VAR_NAME"
          spellCheck={false}
          autoComplete="off"
          aria-label={label}
          className="w-full pl-8 pr-3 py-2 text-sm font-mono border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <datalist id={listId}>{(vars ?? []).map((v) => <option key={v.key} value={v.key} />)}</datalist>
      </div>
      <p className={`mt-1 text-xs ${looksLikeName ? 'text-gray-500' : 'text-amber-700'}`}>
        {!looksLikeName
          ? 'This looks like a value, not a variable name. Enter the name of an environment variable that holds it, so the secret is not stored in the YAML.'
          : help ?? (defined ? 'Defined in this project.' : 'Name of an environment variable that holds the value. Set it where the run happens, not here.')}
      </p>
    </label>
  );
}

function TextField({ label, value, onChange, placeholder, help, mono }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string; help?: string; mono?: boolean;
}) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-gray-700 mb-1">{label}</span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        className={`w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 ${mono ? 'font-mono' : ''}`}
      />
      {help && <p className="mt-1 text-xs text-gray-500">{help}</p>}
    </label>
  );
}

/** Built when it is first opened: two pages carry this dialog, and its form took longer to make than the page. What was typed stays after closing. */
export function PublishMonitorSiteDialog(props: Props) {
  const [opened, setOpened] = useState(props.open);
  if (props.open && !opened) setOpened(true);
  return opened ? <SiteDialog {...props} /> : null;
}

function SiteDialog({ open, onOpenChange, projectId, onCreated }: Props) {
  const { currentProject, loadProject } = useProjectStore();
  const isCloud = !!(currentProject as any)?.is_dagster_plus;
  const [options, setOptions] = useState<MonitorSiteOptions | null>(null);
  const [step, setStep] = useState<Step>('site');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Site
  const [siteKind, setSiteKind] = useState<'assets' | 'checks'>('assets');
  const [siteName, setSiteName] = useState('monitor_site');
  const [graphqlUrl, setGraphqlUrl] = useState('');
  const [tokenEnv, setTokenEnv] = useState('DAGSTER_CLOUD_API_TOKEN');
  const [groups, setGroups] = useState<Set<string>>(new Set());
  const [keys, setKeys] = useState<Set<string>>(new Set());
  const [assetSearch, setAssetSearch] = useState('');
  const [siteTitle, setSiteTitle] = useState('');
  const [tagline, setTagline] = useState('');
  const [accent, setAccent] = useState('');
  const [theme, setTheme] = useState<'auto' | 'light' | 'dark'>('auto');
  const [lookbackDays, setLookbackDays] = useState('7');
  const [refreshSeconds, setRefreshSeconds] = useState('60');
  const [runNow, setRunNow] = useState(true);
  const [showPreviews, setShowPreviews] = useState(false);
  const [bandSigmas, setBandSigmas] = useState('3');
  const [bandOn, setBandOn] = useState(true);

  // Host
  const [target, setTarget] = useState('vercel');
  const [targetConfig, setTargetConfig] = useState<Record<string, Record<string, string | boolean>>>({});
  const [publicUrl, setPublicUrl] = useState('');

  // Protection
  const [mode, setMode] = useState('vercel_team');
  const [passwordEnv, setPasswordEnv] = useState('SITE_PASSWORD');
  const [passwordUser, setPasswordUser] = useState('');
  const [domains, setDomains] = useState('');
  const [emails, setEmails] = useState('');
  const [issuer, setIssuer] = useState('');
  const [clientIdEnv, setClientIdEnv] = useState('');
  const [clientSecretEnv, setClientSecretEnv] = useState('');
  const [sessionSecretEnv, setSessionSecretEnv] = useState('SIGNIN_SESSION_SECRET');
  const [tenantId, setTenantId] = useState('');
  const [managedBy, setManagedBy] = useState('');

  const [yamlPreview, setYamlPreview] = useState('');
  const [created, setCreated] = useState<string[] | null>(null);
  const [materializing, setMaterializing] = useState(false);

  useEffect(() => {
    if (!open) return;
    monitorSiteApi.options(projectId).then((o) => {
      setOptions(o);
      if (o.default_graphql_url) setGraphqlUrl((g) => g || o.default_graphql_url!);
    }).catch((e) => setError(e?.response?.data?.detail ?? e?.message ?? String(e)));
  }, [open, projectId]);

  const assets = useMemo(() => {
    const out: Array<{ key: string; group: string }> = [];
    for (const n of currentProject?.graph?.nodes || []) {
      if ((n as any).node_kind === 'asset' || n.type === 'asset') {
        const key = n.data?.asset_key || n.data?.label || n.id;
        if (key) out.push({ key, group: n.data?.group_name || n.data?.group || 'default' });
      }
    }
    const seen = new Set<string>();
    return out.filter((a) => (seen.has(a.key) ? false : (seen.add(a.key), true))).sort((a, b) => a.key.localeCompare(b.key));
  }, [currentProject]);
  const allGroups = useMemo(() => Array.from(new Set(assets.map((a) => a.group))).sort(), [assets]);
  const visibleAssets = assets.filter((a) => !assetSearch || a.key.toLowerCase().includes(assetSearch.toLowerCase()));

  const targetDef = options?.targets.find((t) => t.id === target);
  const fieldValue = (f: MonitorSiteTargetField) => targetConfig[target]?.[f.name] ?? f.default ?? (f.kind === 'boolean' ? false : '');
  const setField = (name: string, v: string | boolean) =>
    setTargetConfig((c) => ({ ...c, [target]: { ...(c[target] || {}), [name]: v } }));

  // Keep the protection mode valid for the chosen host; default to the strongest sensible one.
  useEffect(() => {
    if (!targetDef) return;
    if (!targetDef.protection.includes(mode)) setMode(targetDef.protection.includes('password') ? 'password' : targetDef.protection[1] ?? 'none');
  }, [targetDef, mode]);

  // Client ID / secret names differ between sign-in and Entra; don't carry one mode's names into the other.
  useEffect(() => { setClientIdEnv(''); setClientSecretEnv(''); }, [mode]);

  const publishName = `${siteName}_published`;
  const existingNames = new Set((currentProject?.components || []).map((c: any) => c.id));

  const buildRequest = (): MonitorSiteRequest => {
    const cfg: Record<string, string | boolean> = {};
    for (const f of targetDef?.fields || []) {
      const v = fieldValue(f);
      if (v !== '' && v !== undefined) cfg[f.name] = v;
    }
    const num = (s: string) => (s.trim() === '' ? undefined : Number(s));
    return {
      site_kind: siteKind,
      site_name: siteName,
      graphql_url: graphqlUrl.trim(),
      token_env_var: tokenEnv,
      selection: { keys: Array.from(keys), groups: Array.from(groups) },
      display: {
        site_title: siteTitle || undefined, tagline: tagline || undefined, accent: accent || undefined, theme,
        lookback_days: num(lookbackDays), refresh_seconds: num(refreshSeconds), run_now: runNow,
        show_preview_metadata: showPreviews, band_sigmas: bandOn ? num(bandSigmas) : undefined, band_off: !bandOn,
      },
      target,
      target_config: cfg,
      public_url: publicUrl.trim() || undefined,
      protection: {
        mode,
        password_env_var: mode === 'password' ? passwordEnv : undefined,
        user: mode === 'password' ? passwordUser || undefined : undefined,
        allowed_email_domains: splitList(domains),
        allowed_emails: splitList(emails),
        issuer: mode === 'signin' ? issuer || undefined : undefined,
        client_id_env_var: clientIdEnv || undefined,
        client_secret_env_var: clientSecretEnv || undefined,
        session_secret_env_var: mode === 'signin' ? sessionSecretEnv || undefined : undefined,
        azure_tenant_id: tenantId || undefined,
        managed_by: managedBy || undefined,
      },
    };
  };

  // Client-side checks so Next only advances when the step can work; the server re-checks everything.
  const stepProblem = (s: Step): string | null => {
    if (s === 'site') {
      if (!ASSET_NAME.test(siteName)) return 'The site name must be a valid asset name (letters, digits, underscores).';
      if (existingNames.has(siteName) || existingNames.has(publishName)) return `The project already has ${siteName} or ${publishName}.`;
      if (!/^https?:\/\//.test(graphqlUrl.trim())) return 'Enter the deployment\'s GraphQL URL.';
      if (!ENV_NAME.test(tokenEnv)) return 'The Dagster token must be an environment variable name.';
    }
    if (s === 'host') {
      for (const f of targetDef?.fields || []) {
        const v = fieldValue(f);
        if (f.required && (v === '' || v === undefined)) return `${f.label} is required.`;
        if (f.kind === 'env_var' && typeof v === 'string' && v && !ENV_NAME.test(v)) return `${f.label} must be an environment variable name.`;
      }
    }
    if (s === 'protect') {
      if ((mode === 'signin' || mode === 'cloudflare_access' || mode === 'iap') && !splitList(domains).length && !splitList(emails).length)
        return 'Add at least one allowed email domain or address.';
      if (mode === 'password' && !ENV_NAME.test(passwordEnv)) return 'The password must come from an environment variable name.';
      if (mode === 'managed' && !managedBy.trim()) return 'Say what protects the site on the host.';
      if (mode === 'azure_entra' && !tenantId.trim()) return 'Enter your Entra tenant ID.';
    }
    return null;
  };

  const reset = () => {
    setStep('site'); setError(null); setCreated(null); setYamlPreview(''); setBusy(false);
  };

  const goReview = async () => {
    setBusy(true); setError(null);
    try {
      setYamlPreview((await monitorSiteApi.preview(projectId, buildRequest())).yaml);
      setStep('review');
    } catch (e: any) {
      setError(e?.response?.data?.detail ?? e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true); setError(null);
    try {
      const r = await monitorSiteApi.create(projectId, buildRequest());
      setCreated(r.asset_keys);
      setStep('done');
      notify.success(`Added ${r.asset_keys.join(' and ')} to the project.`);
      await loadProject(projectId, { silent: true });
      onCreated?.();
    } catch (e: any) {
      setError(e?.response?.data?.detail ?? e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const materialize = async () => {
    if (!created) return;
    setMaterializing(true);
    try {
      const r: any = await projectsApi.materialize(projectId, created);
      if (r?.success === false) throw new Error(r?.stderr || r?.message || 'The run failed');
      notify.success('Monitor site built and published. The publish asset\'s metadata has the URL.');
      onOpenChange(false); reset();
    } catch (e: any) {
      notify.problem(e, { title: 'Building the monitor site failed' });
    } finally {
      setMaterializing(false);
    }
  };

  const next = () => {
    const problem = stepProblem(step);
    if (problem) { setError(problem); return; }
    setError(null);
    if (step === 'site') setStep('host');
    else if (step === 'host') setStep('protect');
    else if (step === 'protect') void goReview();
  };
  const back = () => {
    setError(null);
    setStep(step === 'review' ? 'protect' : step === 'protect' ? 'host' : 'site');
  };

  const toggle = (set: Set<string>, v: string, apply: (s: Set<string>) => void) => {
    const n = new Set(set);
    if (n.has(v)) n.delete(v); else n.add(v);
    apply(n);
  };

  const modes = options?.protection_modes ?? {};
  const stepIndex = STEPS.findIndex((s) => s.id === step);

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) reset(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 z-40" />
        <Dialog.Content className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-xl shadow-2xl w-[860px] max-w-[96vw] max-h-[92vh] flex flex-col overflow-hidden z-50">
          <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
            <div>
              <Dialog.Title className="text-base font-semibold text-gray-900 flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center"><Globe className="w-4 h-4 text-white" /></div>
                Publish monitor site
              </Dialog.Title>
              <Dialog.Description className="text-xs text-gray-500 mt-1">
                A live monitoring site for your assets, built and hosted by two components from Eric's component library.
              </Dialog.Description>
            </div>
            <Dialog.Close className="p-1 rounded hover:bg-gray-100" aria-label="Close"><X className="w-5 h-5 text-gray-500" /></Dialog.Close>
          </div>

          {step !== 'done' && (
            <div className="px-5 py-2 border-b border-gray-100 flex items-center gap-2 text-xs">
              {STEPS.map((s, i) => (
                <div key={s.id} className="flex items-center gap-2">
                  <span className={`px-2 py-0.5 rounded-full ${i === stepIndex ? 'bg-indigo-600 text-white' : i < stepIndex ? 'bg-indigo-50 text-indigo-700' : 'text-gray-400'}`}>
                    {i < stepIndex ? <Check className="inline w-3 h-3 mr-1" /> : null}{s.label}
                  </span>
                  {i < STEPS.length - 1 && <ChevronRight className="w-3 h-3 text-gray-300" />}
                </div>
              ))}
            </div>
          )}

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {!options && !error && (
              <div className="text-sm text-gray-500 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>
            )}

            {options && step === 'site' && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  {([['assets', 'Asset monitor', 'Health, row counts with an expected band, sync history, previews and Run now.'],
                     ['checks', 'Check monitor', 'Asset checks: thresholds, history, pass rate, blocking vs warning.']] as const).map(([id, label, help]) => (
                    <button key={id} type="button" onClick={() => setSiteKind(id)}
                      className={`text-left p-3 rounded-lg border ${siteKind === id ? 'border-indigo-500 ring-2 ring-indigo-100' : 'border-gray-200 hover:border-gray-300'}`}>
                      <div className="text-sm font-medium text-gray-900">{label}</div>
                      <div className="text-xs text-gray-500 mt-0.5">{help}</div>
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <TextField label="Site asset name" value={siteName} onChange={setSiteName} mono
                    help={`The publish step is ${publishName}.`} />
                  <TextField label="Dagster GraphQL URL" value={graphqlUrl} onChange={setGraphqlUrl} mono
                    placeholder="https://acme.dagster.cloud/prod/graphql"
                    help={isCloud ? 'Your Dagster+ deployment.' : 'The site reads it from its host, so it must be reachable from there (a Dagster+ deployment, not localhost).'} />
                </div>
                <EnvVarNameInput projectId={projectId} label="Dagster API token" usual="DAGSTER_CLOUD_API_TOKEN" value={tokenEnv} onChange={setTokenEnv}
                  help="A Dagster+ user token that can launch runs. Copied to the host by name; it never reaches the page." />

                <div>
                  <div className="text-xs font-medium text-gray-700 mb-1">{siteKind === 'assets' ? 'Assets on the site' : 'Assets whose checks are shown'}</div>
                  <p className="text-xs text-gray-500 mb-2">Pick whole groups and/or single assets. Nothing picked: the site shows root assets{siteKind === 'checks' ? "' checks" : ''}.</p>
                  {allGroups.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 mb-2">
                      {allGroups.map((g) => (
                        <button key={g} type="button" onClick={() => toggle(groups, g, setGroups)}
                          className={`px-2 py-0.5 text-xs rounded-full border ${groups.has(g) ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
                          {g}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="border border-gray-200 rounded-md">
                    <div className="relative border-b border-gray-100">
                      <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
                      <input value={assetSearch} onChange={(e) => setAssetSearch(e.target.value)} placeholder="Filter assets"
                        className="w-full pl-8 pr-3 py-1.5 text-sm rounded-t-md focus:outline-none" aria-label="Filter assets" />
                    </div>
                    <div className="max-h-40 overflow-y-auto py-1">
                      {visibleAssets.length === 0 && <div className="px-3 py-2 text-xs text-gray-400">No assets in the graph yet.</div>}
                      {visibleAssets.map((a) => {
                        const viaGroup = groups.has(a.group);
                        return (
                          <label key={a.key} className="flex items-center gap-2 px-3 py-1 text-sm hover:bg-gray-50">
                            <input type="checkbox" checked={viaGroup || keys.has(a.key)} disabled={viaGroup}
                              onChange={() => toggle(keys, a.key, setKeys)} />
                            <span className="font-mono text-xs text-gray-800">{a.key}</span>
                            <span className="text-xs text-gray-400">{a.group}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div>
                  <div className="text-xs font-medium text-gray-700 mb-2">Display</div>
                  <div className="grid grid-cols-3 gap-3">
                    <TextField label="Title" value={siteTitle} onChange={setSiteTitle} placeholder={siteKind === 'assets' ? 'Ingestion' : 'Data quality'} />
                    <TextField label="Tagline" value={tagline} onChange={setTagline} placeholder="e.g. Production" />
                    <TextField label="Accent color" value={accent} onChange={setAccent} placeholder={siteKind === 'assets' ? '#4f46e5' : '#0e9384'} mono />
                    <label className="block">
                      <span className="block text-xs font-medium text-gray-700 mb-1">Theme</span>
                      <select value={theme} onChange={(e) => setTheme(e.target.value as any)} aria-label="Theme"
                        className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md">
                        <option value="auto">Follow the system</option><option value="light">Light</option><option value="dark">Dark</option>
                      </select>
                    </label>
                    <TextField label="Lookback (days)" value={lookbackDays} onChange={setLookbackDays} />
                    <TextField label="Refresh every (s, 0 = never)" value={refreshSeconds} onChange={setRefreshSeconds} />
                    {bandOn && (
                      <TextField label={siteKind === 'assets' ? 'Row-count band width (σ)' : 'Value band width (σ)'} value={bandSigmas} onChange={setBandSigmas}
                        help="Counts outside the band are flagged." />
                    )}
                  </div>
                  <div className="flex gap-5 mt-3 text-sm text-gray-700">
                    <label className="flex items-center gap-2"><input type="checkbox" checked={runNow} onChange={(e) => setRunNow(e.target.checked)} /> Run now buttons</label>
                    <label className="flex items-center gap-2"><input type="checkbox" checked={showPreviews} onChange={(e) => setShowPreviews(e.target.checked)} /> Show data previews</label>
                    <label className="flex items-center gap-2"><input type="checkbox" checked={bandOn} onChange={(e) => setBandOn(e.target.checked)} /> Expected band</label>
                  </div>
                </div>
              </>
            )}

            {options && step === 'host' && (
              <>
                <p className="text-xs text-gray-500">The site has server functions (they read Dagster with the token), so only hosts that run them are offered.</p>
                <div className="grid grid-cols-3 gap-2">
                  {options.targets.map((t) => (
                    <button key={t.id} type="button" onClick={() => setTarget(t.id)}
                      className={`px-3 py-2 text-sm text-left rounded-lg border ${target === t.id ? 'border-indigo-500 ring-2 ring-indigo-100 font-medium' : 'border-gray-200 hover:border-gray-300'}`}>
                      {t.label}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {targetDef?.fields.map((f) => {
                    const v = fieldValue(f);
                    const label = `${f.label}${f.required ? ' *' : ''}`;
                    if (f.kind === 'env_var') return <EnvVarNameInput key={f.name} projectId={projectId} label={label} usual={String(f.default || f.name.replace(/_env_var$/, '').toUpperCase())} value={String(v)} onChange={(x) => setField(f.name, x)} help={f.help} />;
                    if (f.kind === 'boolean') return (
                      <label key={f.name} className="flex items-start gap-2 text-sm text-gray-700 pt-5">
                        <input type="checkbox" checked={!!v} onChange={(e) => setField(f.name, e.target.checked)} />
                        <span>{f.label}{f.help && <span className="block text-xs text-gray-500">{f.help}</span>}</span>
                      </label>
                    );
                    if (f.kind === 'select') return (
                      <label key={f.name} className="block">
                        <span className="block text-xs font-medium text-gray-700 mb-1">{label}</span>
                        <select value={String(v)} onChange={(e) => setField(f.name, e.target.value)} aria-label={f.label}
                          className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md">
                          {f.options?.map((o) => <option key={o} value={o}>{o}</option>)}
                        </select>
                        {f.help && <p className="mt-1 text-xs text-gray-500">{f.help}</p>}
                      </label>
                    );
                    return <TextField key={f.name} label={label} value={String(v)} onChange={(x) => setField(f.name, x)} placeholder={f.placeholder} help={f.help} />;
                  })}
                  <TextField label="Public URL (optional)" value={publicUrl} onChange={setPublicUrl} placeholder="https://monitor.example.com/"
                    help="Shown in the publish asset's metadata." />
                </div>
              </>
            )}

            {options && step === 'protect' && targetDef && (
              <>
                <p className="text-xs text-gray-500">Run now launches runs, so put a login in front of the site.</p>
                <div className="space-y-2">
                  {targetDef.protection.map((m) => (
                    <label key={m} className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer ${mode === m ? 'border-indigo-500 bg-indigo-50/40' : 'border-gray-200'}`}>
                      <input type="radio" name="protection" checked={mode === m} onChange={() => setMode(m)} className="mt-1" />
                      <span>
                        <span className="text-sm font-medium text-gray-900 flex items-center gap-1.5">{m !== 'none' && <Lock className="w-3.5 h-3.5 text-gray-500" />}{modes[m]?.label ?? m}</span>
                        <span className="block text-xs text-gray-500">{modes[m]?.help}</span>
                      </span>
                    </label>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {mode === 'password' && (
                    <>
                      <EnvVarNameInput projectId={projectId} label="Password" usual="SITE_PASSWORD" value={passwordEnv} onChange={setPasswordEnv}
                        help="12 characters or more. Stored on the host as a secret." />
                      <TextField label="User name (optional)" value={passwordUser} onChange={setPasswordUser} help="Default: any user name." />
                    </>
                  )}
                  {(mode === 'signin' || mode === 'cloudflare_access' || mode === 'iap') && (
                    <>
                      <TextField label="Allowed email domains" value={domains} onChange={setDomains} placeholder="example.com" help="Comma or space separated." />
                      <TextField label="Also allow these addresses" value={emails} onChange={setEmails} placeholder="contractor@gmail.com" />
                    </>
                  )}
                  {mode === 'signin' && (
                    <>
                      <TextField label="OpenID Connect issuer" value={issuer} onChange={setIssuer} placeholder="https://accounts.google.com" mono
                        help="Google by default; Okta, Entra, Auth0, Clerk and the like work too." />
                      <EnvVarNameInput projectId={projectId} label="OAuth client ID" usual="SIGNIN_CLIENT_ID" value={clientIdEnv || 'SIGNIN_CLIENT_ID'} onChange={setClientIdEnv} />
                      <EnvVarNameInput projectId={projectId} label="OAuth client secret" usual="SIGNIN_CLIENT_SECRET" value={clientSecretEnv || 'SIGNIN_CLIENT_SECRET'} onChange={setClientSecretEnv} />
                      <EnvVarNameInput projectId={projectId} label="Session secret" usual="SIGNIN_SESSION_SECRET" value={sessionSecretEnv} onChange={setSessionSecretEnv}
                        help="A long random string (openssl rand -hex 32). Register https://<project>.vercel.app/api/auth/callback as the redirect URI." />
                    </>
                  )}
                  {mode === 'azure_entra' && (
                    <>
                      <TextField label="Tenant ID" value={tenantId} onChange={setTenantId} mono placeholder="00000000-0000-0000-0000-000000000000" />
                      <EnvVarNameInput projectId={projectId} label="Entra client ID" usual="AZURE_SIGNIN_CLIENT_ID" value={clientIdEnv || 'AZURE_SIGNIN_CLIENT_ID'} onChange={setClientIdEnv} />
                      <EnvVarNameInput projectId={projectId} label="Entra client secret" usual="AZURE_SIGNIN_CLIENT_SECRET" value={clientSecretEnv || 'AZURE_SIGNIN_CLIENT_SECRET'} onChange={setClientSecretEnv} />
                    </>
                  )}
                  {mode === 'managed' && (
                    <TextField label="What protects it" value={managedBy} onChange={setManagedBy} placeholder="Netlify password protection (Pro)" />
                  )}
                </div>
                {mode === 'none' && (
                  <div className="p-3 rounded-md bg-amber-50 border border-amber-200 text-xs text-amber-800">
                    Anyone with the URL can open the site and launch runs with Run now.
                  </div>
                )}
              </>
            )}

            {step === 'review' && (
              <>
                <p className="text-xs text-gray-500">
                  Two components are written into the project, each in its own folder. The publish step's upstream is the site, so materializing both builds the site and deploys it.
                  Set these env vars where the runs happen: <span className="font-mono">{[tokenEnv, ...(targetDef?.fields.filter((f) => f.kind === 'env_var').map((f) => String(fieldValue(f))) || [])].filter(Boolean).join(', ')}</span>.
                </p>
                <pre className="text-xs font-mono bg-gray-900 text-gray-100 rounded-md p-3 overflow-x-auto whitespace-pre">{yamlPreview}</pre>
              </>
            )}

            {step === 'done' && created && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-sm text-emerald-700"><Check className="w-4 h-4" /> Added {created.join(' and ')} to the project.</div>
                {isCloud ? (
                  <p className="text-sm text-gray-600">Deploy the project, then materialize both assets in Dagster+ to build and publish the site.</p>
                ) : (
                  <p className="text-sm text-gray-600">Materialize both now to build the site and publish it? The env vars above must be set for the run.</p>
                )}
              </div>
            )}

            {error && <div className="p-3 bg-rose-50 border border-rose-200 rounded text-sm text-rose-800 whitespace-pre-wrap">{error}</div>}
          </div>

          <div className="px-5 py-3 border-t border-gray-200 flex items-center justify-between">
            <div>
              {step !== 'site' && step !== 'done' && (
                <BackButton inFooter onClick={back} />
              )}
            </div>
            <div className="flex items-center gap-2">
              {step === 'done' ? (
                <>
                  <button type="button" onClick={() => { onOpenChange(false); reset(); }} className="px-3 py-1.5 text-sm text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50">
                    {isCloud ? 'Close' : 'Not now'}
                  </button>
                  {!isCloud && (
                    <button type="button" onClick={materialize} disabled={materializing}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md disabled:opacity-50">
                      {materializing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />} Materialize now
                    </button>
                  )}
                </>
              ) : step === 'review' ? (
                <button type="button" onClick={create} disabled={busy}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md disabled:opacity-50">
                  {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />} {busy ? 'Adding components…' : 'Add to project'}
                </button>
              ) : (
                <button type="button" onClick={next} disabled={busy || !options}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md disabled:opacity-50">
                  {busy && <Loader2 className="w-4 h-4 animate-spin" />} Next <ChevronRight className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
