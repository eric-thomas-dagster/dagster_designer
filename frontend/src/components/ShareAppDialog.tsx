import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Plus, X } from 'lucide-react';
import { assetsApi, shareAppApi, type AppOptions } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { installBatch } from '@/lib/installViaCli';
import { friendlyError } from '@/lib/friendlyError';
import { columnsOf, HOW_LABEL, howsFor, nameFor, questionOn, readable, suggested, type AppQuestion, type How } from '@/lib/shareApp';
import { useDagsterPlusSession } from './DagsterPlusSignIn';
import { KeyNameField } from './KeyNameField';

const LABEL = 'mb-1 block text-xs font-medium text-gray-700';
const FIELD = 'w-full rounded border border-gray-300 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';
const HEAD = 'text-sm font-semibold text-gray-900';

/** What each way to protect the page still asks. */
const ASKS: Record<string, 'domains' | 'password' | 'tenant' | 'who'> = {
  signin: 'domains', cloudflare_access: 'domains', iap: 'domains', password: 'password', azure_entra: 'tenant', managed: 'who',
};

function Text({ label, value, onChange, help, placeholder }: { label: string; value: string; onChange: (v: string) => void; help?: string; placeholder?: string }) {
  return (
    <label className="block">
      <span className={LABEL}>{label}</span>
      <input className={FIELD} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      {help && <span className="mt-1 block text-xs text-gray-500">{help}</span>}
    </label>
  );
}

/**
 * A table as an app: a page where colleagues choose a few things and get the matching rows, with a download. The first app
 * also sets up where apps go online; every later one uses that and only asks its own name.
 */
export function ShareAppDialog({ open, onClose, projectId, assetKey }: { open: boolean; onClose: () => void; projectId: string; assetKey: string }) {
  const project = useProjectStore((s) => s.currentProject);
  const { session } = useDagsterPlusSession();
  const { data: preview, isLoading: reading, error: unreadable } = useQuery({
    queryKey: ['share-app-rows', projectId, assetKey], queryFn: () => assetsApi.previewData(projectId, assetKey, { sampleLimit: 5000 }), enabled: open, retry: false,
  });
  const { data: options, error: noOptions } = useQuery({ queryKey: ['share-app-options', projectId], queryFn: () => shareAppApi.options(projectId), enabled: open, staleTime: 0 });
  const columns = useMemo(() => (preview?.success && preview.data ? columnsOf(preview) : []), [preview]);

  const [title, setTitle] = useState('');
  const [intro, setIntro] = useState('');
  const [questions, setQuestions] = useState<AppQuestion[] | null>(null);
  const [hidden, setHidden] = useState<string[]>([]);
  const [hosting, setHosting] = useState<string | null>(null);
  const [own, setOwn] = useState<string | null>(null);
  const [target, setTarget] = useState('vercel');
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [mode, setMode] = useState('');
  const [secret, setSecret] = useState('');
  const [organization, setOrganization] = useState('');
  const [deployment, setDeployment] = useState('prod');
  const [location, setLocation] = useState<string | null>(null);
  const [token, setToken] = useState('DAGSTER_API_TOKEN');
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<{ page: string; online: string } | null>(null);

  useEffect(() => { if (session?.signed_in && session.organization) setOrganization((o) => o || session.organization!); }, [session?.signed_in, session?.organization]);

  const asked = questions ?? suggested(columns, preview?.data?.length ?? 0);
  const called = title.trim() || `${readable(assetKey.split('/').pop()!)} report`;
  const name = nameFor(called, (project?.components ?? []).map((c) => c.id));
  const use = hosting ?? options?.hostings[0]?.key ?? 'new';
  const setUp = use === 'new';
  const host = options?.targets.find((t) => t.id === (setUp ? target : options.hostings.find((h) => h.key === use)?.target)) as AppOptions['targets'][number] | undefined;
  const place = own ?? (host?.id === 'netlify' ? '' : name.replace(/_/g, '-'));
  const at = location ?? options?.location_name ?? (project?.name ?? '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  const unused = columns.filter((c) => !asked.some((q) => q.column === c.name));
  const shown = columns.map((c) => c.name).filter((c) => !hidden.includes(c));

  const missing = !asked.length ? 'Add something people can choose.' : !shown.length ? 'Show at least one column.'
    : !host ? 'Say where it goes online.' : !place.trim() ? `Fill in ${host.own[0].label.toLowerCase()}.`
      : setUp && !mode ? 'Choose who can open it.' : setUp && ASKS[mode] && !secret.trim() ? 'Say who can open it.'
        : setUp && host.fields.some((f) => f.required && !(settings[f.name] ?? f.default)) ? `Fill in ${host.fields.find((f) => f.required && !(settings[f.name] ?? f.default))!.label.toLowerCase()}.`
          : setUp && (!organization.trim() || !at.trim()) ? 'Say which Dagster+ organization and project it uses.' : null;

  const change = (i: number, next: Partial<AppQuestion> | null) => setQuestions(next ? asked.map((q, n) => (n === i ? { ...q, ...next } : q)) : asked.filter((_, n) => n !== i));

  const add = async () => {
    if (missing || saving) return;
    setSaving('Adding the app…'); setProblem(null);
    try {
      const words = secret.split(/[\s,]+/).filter(Boolean);
      const { items } = await shareAppApi.plan(projectId, {
        title: called, intro, name, asset_key: assetKey, questions: asked, columns: hidden.length ? shown : [], target_config: { [host!.own[0].name]: place.trim() },
        ...(setUp ? {
          new_hosting: {
            target, settings, organization, deployment, location_name: at, token_env_var: token,
            protection: { mode, ...(ASKS[mode] === 'domains' ? { allowed_email_domains: words.filter((w) => !/.@/.test(w)).map((w) => w.replace(/^@/, '')), allowed_emails: words.filter((w) => /.@/.test(w)) }
              : ASKS[mode] === 'password' ? { password_env_var: secret } : ASKS[mode] === 'tenant' ? { azure_tenant_id: secret } : ASKS[mode] === 'who' ? { managed_by: secret } : {}) },
          },
        } : { hosting: use }),
      });
      const got = await installBatch(projectId, items, setSaving);
      const failed = got.results.find((r) => !r.ok);
      if (got.rolled_back || failed) throw new Error(got.error || failed?.error || got.validation_error || "Dagster couldn't load it.");
      if (got.project) useProjectStore.getState().setCurrentProject(got.project);
      setDone({ page: `${name}_app`, online: `${name}_online` });
    } catch (e: any) {
      const f = friendlyError(e?.response?.data?.detail ?? e?.message ?? String(e));
      setProblem([f.summary, f.hint].filter(Boolean).join(' '));
    } finally {
      setSaving(null);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { if (!o && !saving) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[640px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-start gap-3 border-b border-gray-200 px-5 py-4">
            <div className="flex-1">
              <Dialog.Title className="text-base font-semibold text-gray-900">Share {assetKey} as an app</Dialog.Title>
              <p className="mt-0.5 text-sm text-gray-600">A page where colleagues choose what they need and get the matching rows, with a download for Excel.</p>
            </div>
            <Dialog.Close aria-label="Close" disabled={!!saving} className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>

          {done ? (
            <div className="space-y-3 px-5 py-5 text-sm text-gray-800">
              <p className="font-medium">The app is in your project. To put it online:</p>
              <ol className="list-decimal space-y-1.5 pl-5">
                <li>Publish this project to Dagster+, with its keys. The page runs there, so it works when this computer is off.</li>
                <li>On Dagster+, run <b>{assetKey}</b>, <b>{done.page}</b> and <b>{done.online}</b> together. The table is made first, and the page only goes online when that worked.</li>
                <li>The address of the page is in the result of {done.online}, and here under Apps.</li>
              </ol>
              <div className="flex justify-end pt-2"><button type="button" onClick={onClose} className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700">Done</button></div>
            </div>
          ) : (
            <>
              <div className="flex-1 space-y-6 overflow-y-auto px-5 py-4">
                <section className="space-y-3">
                  <Text label="Title" value={title} onChange={setTitle} placeholder={called} />
                  <Text label="What it's for (optional)" value={intro} onChange={setIntro} placeholder="Pick the dates and a status to get the matching orders." />
                </section>

                <section className="space-y-2">
                  <h3 className={HEAD}>What people can choose</h3>
                  {reading && <p className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" /> Reading {assetKey}…</p>}
                  {!reading && !columns.length && <p role="alert" className="rounded border border-amber-200 bg-amber-50 p-2 text-sm text-amber-900">{unreadable || preview?.error ? `${assetKey} couldn't be read. Run it first, then try again.` : `${assetKey} has no table to search.`}</p>}
                  {asked.map((q, i) => {
                    const c = columns.find((x) => x.name === q.column)!;
                    return (
                      <div key={q.column} role="group" aria-label={q.column} className="flex items-center gap-2">
                        <input aria-label={`What ${q.column} is called`} className={FIELD} value={q.label} onChange={(e) => change(i, { label: e.target.value })} />
                        <select aria-label={`How to choose ${q.column}`} className={FIELD} value={q.how} onChange={(e) => change(i, { options: undefined, ...questionOn(c, e.target.value as How), numbers: e.target.value === 'is' && c.kind === 'number', label: q.label })}>
                          {howsFor(c).map((h) => <option key={h} value={h}>{HOW_LABEL[h]}</option>)}
                        </select>
                        <button type="button" aria-label={`Leave out ${q.column}`} onClick={() => change(i, null)} className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
                      </div>
                    );
                  })}
                  {asked.some((q) => q.how === 'is') && <p className="text-xs text-gray-500">Lists have the values that are in the table today.</p>}
                  {!!unused.length && asked.length < 12 && (
                    <label className="flex items-center gap-2 text-sm text-gray-700">
                      <Plus className="h-4 w-4 text-gray-500" />
                      <select aria-label="Add something to choose" className={FIELD} value="" onChange={(e) => setQuestions([...asked, questionOn(columns.find((c) => c.name === e.target.value)!)])}>
                        <option value="">Add another…</option>
                        {unused.map((c) => <option key={c.name} value={c.name}>{readable(c.name)}</option>)}
                      </select>
                    </label>
                  )}
                  {!!columns.length && (
                    <details className="text-sm">
                      <summary className="cursor-pointer text-gray-700">Columns people see ({shown.length} of {columns.length})</summary>
                      <div className="mt-2 grid grid-cols-2 gap-1">
                        {columns.map((c) => (
                          <label key={c.name} className="flex items-center gap-2"><input type="checkbox" checked={!hidden.includes(c.name)} onChange={(e) => setHidden(e.target.checked ? hidden.filter((h) => h !== c.name) : [...hidden, c.name])} />{c.name}</label>
                        ))}
                      </div>
                    </details>
                  )}
                </section>

                <section className="space-y-3">
                  <h3 className={HEAD}>Where it goes online</h3>
                  {noOptions && <p role="alert" className="text-sm text-red-700">Where apps go online couldn't be read. Close this and try again.</p>}
                  {!!options?.hostings.length && (
                    <label className="block"><span className={LABEL}>Hosting</span>
                      <select className={FIELD} value={use} onChange={(e) => { setHosting(e.target.value); setOwn(null); }}>
                        {options.hostings.map((h) => <option key={h.key} value={h.key}>The one this project has ({options.targets.find((t) => t.id === h.target)?.label ?? h.target}{options.hostings.length > 1 ? `, ${h.key}` : ''})</option>)}
                        {!options.hostings.some((h) => h.key === 'site_hosting') && <option value="new">Set up another</option>}
                      </select>
                    </label>
                  )}
                  {setUp && options && (
                    <>
                      <p className="text-xs text-gray-500">You set this up once. Every other app in this project uses the same.</p>
                      <label className="block"><span className={LABEL}>Host</span>
                        <select className={FIELD} value={target} onChange={(e) => { setTarget(e.target.value); setMode(''); setSecret(''); setSettings({}); setOwn(null); }}>
                          {options.targets.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                        </select>
                      </label>
                    </>
                  )}
                  {host && <Text label={host.own[0].label} value={place} onChange={setOwn} help={host.own[0].help} placeholder={host.own[0].placeholder} />}
                  {setUp && host && (
                    <>
                      {host.fields.map((f) => f.kind === 'env_var' ? (
                        <div key={f.name}><span className={LABEL}>{f.label}</span>
                          <KeyNameField label={f.label} usual={String(f.default)} value={settings[f.name] ?? ''} optional onChange={(v) => setSettings((s) => ({ ...s, [f.name]: v }))}>
                            <input aria-label={f.label} className={FIELD} value={settings[f.name] ?? ''} placeholder={String(f.default)} onChange={(e) => setSettings((s) => ({ ...s, [f.name]: e.target.value.trim() }))} />
                          </KeyNameField>
                        </div>
                      ) : f.kind === 'select' ? (
                        <label key={f.name} className="block"><span className={LABEL}>{f.label}</span>
                          <select className={FIELD} value={settings[f.name] ?? String(f.default ?? '')} onChange={(e) => setSettings((s) => ({ ...s, [f.name]: e.target.value }))}>{f.options?.map((o) => <option key={o}>{o}</option>)}</select>
                        </label>
                      ) : <Text key={f.name} label={f.required ? f.label : `${f.label} (optional)`} value={settings[f.name] ?? ''} placeholder={f.placeholder ?? String(f.default ?? '')} help={f.help} onChange={(v) => setSettings((s) => ({ ...s, [f.name]: v }))} />)}
                      <label className="block"><span className={LABEL}>Who can open it</span>
                        <select className={FIELD} value={mode} onChange={(e) => { setMode(e.target.value); setSecret(e.target.value === 'password' ? 'SITE_PASSWORD' : ''); }}>
                          <option value="">Choose…</option>
                          {host.protection.map((p) => <option key={p} value={p}>{p === 'none' ? 'Anyone with the link' : options!.protection_modes[p].label}</option>)}
                        </select>
                        {mode && <span className={`mt-1 block text-xs ${mode === 'none' ? 'text-amber-700' : 'text-gray-500'}`}>{mode === 'none' ? 'No sign-in: whoever has the link can see these rows and start runs.' : options!.protection_modes[mode].help}{mode === 'signin' && ' It needs three keys on Dagster+: SIGNIN_CLIENT_ID and SIGNIN_CLIENT_SECRET from that provider, and SIGNIN_SESSION_SECRET, any long random text.'}</span>}
                      </label>
                      {ASKS[mode] === 'domains' && <Text label="Email domains or addresses" value={secret} onChange={setSecret} placeholder="example.com, sam@partner.com" />}
                      {ASKS[mode] === 'tenant' && <Text label="Entra tenant ID" value={secret} onChange={setSecret} />}
                      {ASKS[mode] === 'who' && <Text label="What protects it" value={secret} onChange={setSecret} placeholder="Netlify password protection" />}
                      {ASKS[mode] === 'password' && (
                        <div><span className={LABEL}>Password</span>
                          <KeyNameField label="Password" usual="SITE_PASSWORD" value={secret} onChange={setSecret}><input aria-label="Password" className={FIELD} value={secret} onChange={(e) => setSecret(e.target.value.trim())} /></KeyNameField>
                        </div>
                      )}
                      <div className="grid grid-cols-3 gap-2">
                        <Text label="Dagster+ organization" value={organization} onChange={setOrganization} placeholder="acme" />
                        <Text label="Deployment" value={deployment} onChange={setDeployment} />
                        <Text label="Project name there" value={at} onChange={setLocation} />
                      </div>
                      <div><span className={LABEL}>Dagster+ token</span>
                        <KeyNameField label="Dagster+ token" usual="DAGSTER_API_TOKEN" value={token} onChange={setToken}><input aria-label="Dagster+ token" className={FIELD} value={token} onChange={(e) => setToken(e.target.value.trim())} /></KeyNameField>
                        <p className="mt-1 text-xs text-gray-500">The page starts runs with it. It is copied to the host when the app goes online, and colleagues never see it.</p>
                      </div>
                    </>
                  )}
                </section>
              </div>
              <div className="flex items-center gap-3 border-t border-gray-200 px-5 py-3">
                <p role={problem ? 'alert' : undefined} className={`flex-1 text-sm ${problem ? 'text-red-700' : 'text-gray-600'}`}>{saving ?? problem ?? (columns.length ? missing : null)}</p>
                <button type="button" disabled={!!missing || !!saving || !columns.length} onClick={add} className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300">
                  {saving && <Loader2 className="h-4 w-4 animate-spin" />} Add the app
                </button>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
