import { PathBrowseButton } from './PathField';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, ExternalLink, FileJson, Loader2, X } from 'lucide-react';
import { API_BASE, connectionsApi, type ConnectionField } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { isFieldVisible, labelFor } from '@/lib/fieldVisibility';
import { openExternalUrl } from '@/services/tauri';
import { notify } from './Notifications';
import { SignIn } from './SignIn';
import { componentVersionNote, useLibraryVersion } from '@/lib/libraryVersion';
import { googleClientFrom } from '../lib/googleClient';
import { toolsAfterSignIn } from '../lib/toolChoice';
import { ToolChoice } from './ToolChoice';
import { KeyFromPlus } from './KeyFromPlus';
import { serverKeyName } from '@/lib/keyNames';
import { useEscape } from '@/hooks/useEscape';

const words = (e: any, fallback: string) => e?.response?.data?.detail || e?.message || fallback;

/** A key that is kept somewhere else, such as on Dagster+: only its name is asked. */
const isNamed = (v: unknown): v is { variable: string } => !!v && typeof v === 'object' && 'variable' in v;

/** The keys this project has already, so that none has to be pasted again. */
function SavedHere({ projectId, label, onPick }: { projectId: string; label: string; onPick: (name: string) => void }) {
  const { data } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId });
  const here = (data?.keys ?? []).filter((k) => k.filled_in);
  if (!here.length) return null;
  return (
    <select aria-label={`Saved key for ${label}`} value="" onChange={(e) => onPick(e.target.value)} className="mt-1 block max-w-full rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-700">
      <option value="">Or use a key saved in this project…</option>
      {here.map((k) => <option key={k.name}>{k.name}</option>)}
    </select>
  );
}

function Field({ projectId, field, value, onChange }: { projectId: string; field: ConnectionField; value: unknown; onChange: (v: unknown) => void }) {
  if (field.secret && isNamed(value)) {
    return (
      <div>
        <label className="block text-sm font-medium text-gray-800">
          {field.label}
          {field.required && <span className="text-red-600"> *</span>}
          <input value={value.variable} onChange={(e) => onChange({ variable: e.target.value })} autoFocus spellCheck={false} autoComplete="off" placeholder="For example: MY_API_KEY" className="mt-1 w-full rounded-md border border-gray-300 px-3 py-1.5 font-mono text-sm text-gray-900" />
        </label>
        <p className="mt-1 text-xs text-gray-500">The name it has on Dagster+ or in your environment, not the key itself. <button type="button" onClick={() => onChange('')} className="text-primary hover:underline">Paste the key instead</button></p>
        <KeyFromPlus projectId={projectId} names={[value.variable.trim()]} />
      </div>
    );
  }
  const text = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const style = 'mt-1 w-full rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-900';
  const common = { value: text, onChange: (e: { target: { value: string } }) => onChange(e.target.value), className: style };
  const box = (
    <label className="block text-sm font-medium text-gray-800">
      {field.label}
      {field.required && <span className="text-red-600"> *</span>}
      {field.type === 'boolean' ? (
        <select {...common}><option value="">Default</option><option value="true">Yes</option><option value="false">No</option></select>
      ) : field.options ? (
        <select {...common}>{field.default == null && <option value="">{field.required ? 'Choose…' : 'Default'}</option>}{field.options.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}</select>
      ) : field.long || field.type === 'object' || field.type === 'array' ? (
        <textarea {...common} rows={3} spellCheck={false} autoComplete="off" placeholder={field.saved ? 'Saved. Paste a new one to replace it.' : ''} />
      ) : (
        <input {...common} type={field.secret && !field.open ? 'password' : 'text'} inputMode={field.type === 'integer' ? 'numeric' : undefined} autoComplete="off" placeholder={field.saved ? 'Saved. Type a new one to replace it.' : ''} />
      )}
      {field.path && <span className="mt-1.5 block"><PathBrowseButton name={field.folder ? 'folder' : 'duckdb database'} kind={field.folder ? 'directory' : 'file'} compact value={value} onPicked={onChange} /></span>}
      {field.help && <span className="mt-1 block text-xs font-normal text-gray-500">{field.help}</span>}
    </label>
  );
  return field.secret && (field.named || field.saves_as) && !text ? <div>{box}{field.named && !field.saved && <SavedHere projectId={projectId} label={field.label} onPick={(variable) => onChange({ variable })} />}{field.named && <button type="button" onClick={() => onChange({ variable: '' })} className="mt-0.5 text-xs text-primary hover:underline">Already on Dagster+? Use it by its name</button>}
    {field.saves_as && !field.saved && <KeyFromPlus projectId={projectId} names={[field.saves_as, ...(field.or_named ?? [])]} sayName onCopied={(variable) => onChange({ variable })} />}</div> : box;
}

/** Set up a connection, or change one: paste the key, and Designer stores it and wires it up. */
export function ConnectionForm({ projectId, componentId, title, step, service, start, onClose, onSaved }: {
  projectId: string;
  componentId: string;
  title: string;
  /** The connection being changed; leave out for a new one. */
  step?: string;
  /** What a new general login is for, when the step already says. */
  service?: string;
  /** What to fill in already. */
  start?: Record<string, unknown>;
  onClose: () => void;
  onSaved: (connection: string) => void;
}) {
  const { data, error, refetch } = useQuery({
    queryKey: ['connection-form', projectId, componentId, step ?? null, service ?? null],
    queryFn: () => connectionsApi.form(projectId, componentId, step, service),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const [typed, setTyped] = useState<Record<string, unknown>>(start ?? {});
  const [more, setMore] = useState(false);
  const [signedIn, setSignedIn] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  /** Saved from here, but it didn't work: saving again changes that one. */
  const [made, setMade] = useState<{ step: string; connection: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // What the server is doing right now ("Installing slack-sdk"), so a slow first install doesn't look stuck.
  const [doing, setDoing] = useState<string | null>(null);
  useEffect(() => {
    if (!saving || checking || made || step) return;
    setDoing(null);
    const timer = setInterval(async () => {
      try {
        const r = await fetch(`${API_BASE}/templates/install-progress/${projectId}`);
        if (r.ok) setDoing((await r.json()).message || null);
      } catch { /* the save itself reports any problem */ }
    }, 1000);
    return () => clearInterval(timer);
  }, [saving, checking, made, step, projectId]);

  useEscape(() => { if (!saving) onClose(); });

  const save = async () => {
    setSaving(true);
    setProblem(null);
    try {
      const r = await connectionsApi.save(projectId, { component_id: componentId, step: made?.step ?? step, values: { ...data?.values, ...typed }, sign_in: signedIn ?? undefined });
      await useProjectStore.getState().loadProject(projectId);
      if (r.can_test) {
        setChecking(true);
        // Not being able to ask isn't the same as a wrong key.
        const tried = await connectionsApi.test(projectId, r.step).catch(() => null);
        setChecking(false);
        if (tried && !tried.ok) {
          setMade({ step: r.step, connection: r.connection });
          setProblem(`It's saved, but it doesn't work yet. ${tried.message}`);
          setSaving(false);
          return;
        }
        if (tried) notify.success(`${title.replace(/^Connect /, '')}: ${tried.message}`);
      }
      onSaved(r.connection);
    } catch (e) {
      setProblem(words(e, 'It could not be saved.'));
      setSaving(false);
    }
  };
  const answers = { ...data?.values, ...typed };
  // A general login asks for what its service needs, by the name that service has for it.
  const asked = (data?.fields ?? [])
    .filter((f) => !(service && f.name === 'service') && isFieldVisible({ 'x-dagster-visible-when': f.visible_when }, answers))
    .map((f) => ({ ...f, label: labelFor({ 'x-dagster-label-by': f.label_by }, answers, f.label) }));
  // The client of an earlier Google sign-in is used again, unless another one is typed.
  const client = data?.sign_in?.client;
  const [otherClient, setOtherClient] = useState(false);
  const [fileProblem, setFileProblem] = useState('');
  const builtIn = data?.sign_in?.built_in;
  const knownClient = (!!builtIn || !!client) && !otherClient;
  const readClient = async (file?: File) => {
    if (!file) return;
    const found = googleClientFrom(await file.text());
    if ('problem' in found) return setFileProblem(found.problem);
    setFileProblem('');
    setSignedIn(null);
    setTyped((t) => ({ ...t, ...found }));
  };
  const text = (name: string) => String(answers[name] ?? '').trim() || undefined;
  const google = data?.sign_in && 'client' in data.sign_in ? { client_id: text('client_id'), client_secret: text('client_secret'), access: text('access'), own_client: otherClient || undefined, step } : undefined;
  // The short forms for a tool server name its key after the server, so what it is called depends on the other answers.
  const known = (f: ConnectionField): ConnectionField => client && f.name === 'client_id' ? { ...f, help: `Leave empty to use the one from before (${client.slice(0, 12)}…).` }
    : f.name === 'key' && f.secret && !f.named ? { ...f, saves_as: serverKeyName(componentId, answers) ?? undefined, or_named: componentId === 'github_server' ? ['GITHUB_TOKEN'] : undefined } : f;
  const show = (f: ConnectionField) => (
    <Field key={f.name} projectId={projectId} field={known(f)} value={typed[f.name] ?? data?.values[f.name]} onChange={(v) => { setTyped((t) => ({ ...t, [f.name]: v })); if (google && ['access', 'client_id', 'client_secret'].includes(f.name)) setSignedIn(null); }} />
  );
  const { data: version } = useLibraryVersion(projectId);
  // Listed already, but no release of the library has it: saving could only fail.
  const unreleased = !step && componentVersionNote(version, componentId)?.kind === 'unreleased';
  const url = String(answers.url ?? '').trim();
  // Another permission is only given by signing in again.
  const needsSignIn = !!data?.sign_in && !signedIn && !(data.sign_in.done && url === String(data.values.url ?? '') && answers.access === data.values.access);
  const rare = asked.filter((f) => f.more);
  // What agents may use of a service you sign in to: everything it offers, unless some are left out.
  const [offered, setOffered] = useState<string[] | null>(null);
  const allTools = offered ?? (data?.values.tools ? data.sign_in?.tools ?? [] : []);
  const chosenTools = (answers.tools as string[] | undefined) ?? allTools;
  const signedInAs = (id: string | null, tools: string[] = []) => {
    setSignedIn(id);
    if (!id) return;
    // Signing in again keeps what was left out before.
    setTyped((t) => ({ ...t, tools: toolsAfterSignIn(tools, allTools, chosenTools) }));
    setOffered(tools);
  };

  const noTools = !!allTools.length && !chosenTools.length;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
      <form
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (data && !saving && !unreleased && !needsSignIn && !noTools) save(); }}
        className="flex max-h-[85vh] w-full max-w-md flex-col rounded-lg bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900">{title}</h2>
          <button type="button" onClick={onClose} disabled={saving} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-50"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-4 overflow-y-auto px-5 py-4">
          {error ? (
            <p className="text-sm text-gray-600">{words(error, "The form couldn't be loaded.")} <button type="button" onClick={() => refetch()} className="text-primary underline">Try again</button></p>
          ) : !data ? (
            <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
          ) : (
            <>
              {builtIn && knownClient && (
                <p className="text-sm text-gray-600">
                  Sign in with your Google account, and tick everything Google asks for.{!builtIn.verified && ' Google may say it hasn’t verified Dagster Designer yet: choose Advanced, then Go to Dagster Designer.'}
                  {!step && <span className="mt-1 block text-xs text-gray-500">Does your company block it? <button type="button" onClick={() => setOtherClient(true)} className="text-primary underline">Use a Google client of your own</button></span>}
                </p>
              )}
              {data.key_help && !step && knownClient && !builtIn && (
                <p className="text-sm text-gray-600">
                  Uses the Google setup you made before, so you only have to sign in.{' '}
                  <button type="button" onClick={() => setOtherClient(true)} className="text-primary underline">Use another one</button>
                  <span className="mt-1 block text-xs text-gray-500">First time with this Google service? <button type="button" onClick={() => openExternalUrl(data.key_help!.url)} className="text-primary underline">{data.key_help.label}</button>, the same one as before.</span>
                </p>
              )}
              {data.key_help && !step && !knownClient && (
                <div className="rounded-md border border-violet-200 bg-violet-50 px-3 py-2.5">
                  <button type="button" onClick={() => openExternalUrl(data.key_help!.url)} className="inline-flex items-center gap-1.5 text-sm font-medium text-violet-800 hover:underline">
                    {data.key_help.label} <ExternalLink className="h-3.5 w-3.5" />
                  </button>
                  <ol className={`mt-1 space-y-0.5 pl-4 text-xs text-gray-700 ${data.key_help.steps.length > 1 ? 'list-decimal' : 'list-none !pl-0'}`}>
                    {data.key_help.steps.map((s) => <li key={s}>{s}</li>)}
                  </ol>
                </div>
              )}
              {google && !knownClient && (
                <div>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 focus-within:ring-2 focus-within:ring-primary hover:bg-gray-50">
                    <FileJson className="h-4 w-4" /> Choose the file from Google
                    <input type="file" accept=".json,application/json" className="sr-only" onChange={(e) => { readClient(e.target.files?.[0]); e.target.value = ''; }} />
                  </label>
                  <p role={fileProblem ? 'alert' : undefined} className={`mt-1 text-xs ${fileProblem ? 'text-red-600' : 'text-gray-500'}`}>{fileProblem || 'It fills in the two fields below. You can also paste them.'}</p>
                </div>
              )}
              {asked.filter((f) => !f.more && !(google && knownClient && (!step || builtIn) && ['client_id', 'client_secret'].includes(f.name))).map(show)}
              {data.sign_in && <SignIn key={google ? `${google.client_id}|${google.client_secret}|${google.access}|${otherClient}` : url} google={google} projectId={projectId} form={componentId} url={'url' in answers || asked.some((f) => f.name === 'url') ? url : undefined} before={!needsSignIn && !signedIn} onChange={signedInAs} />}
              {data.sign_in && !needsSignIn && allTools.length > 1 && <ToolChoice all={allTools} chosen={chosenTools} onChange={(tools) => setTyped((t) => ({ ...t, tools }))} />}
              {rare.length > 0 && (
                <div>
                  <button type="button" onClick={() => setMore((m) => !m)} aria-expanded={more} className="flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
                    <ChevronRight className={`h-4 w-4 transition-transform ${more ? 'rotate-90' : ''}`} /> More settings
                  </button>
                  {more && <div className="mt-3 space-y-4">{rare.map(show)}</div>}
                </div>
              )}
              <p className="text-xs text-gray-500">{data.sign_in ? 'The sign-in is kept on this computer, outside the project. It works for runs here. To publish the project to Dagster+, choose “Use it on Dagster+” next to it in Connections.' : "Keys are kept in this project's .env file on your computer."}</p>
            </>
          )}
          {unreleased && <p role="status" className="text-sm text-amber-700">This connection is new and comes with the next update of the component library, so it can't be added yet.</p>}
          {problem && <p role="alert" className="break-words text-sm text-red-700">{problem}</p>}
        </div>
        {saving && (checking || !(step || made)) && (
          <p role="status" className="border-t border-gray-200 px-5 pt-3 text-xs text-gray-600">
            {checking ? 'Checking that it works…' : `${doing || `Adding what ${title.replace(/^Connect /, '')} needs…`} The first time can take a minute.`}
          </p>
        )}
        <div className={`flex items-center justify-end gap-2 px-5 py-3 ${saving && (checking || !(step || made)) ? '' : 'border-t border-gray-200'}`}>
          <button type="button" onClick={() => (made ? onSaved(made.connection) : onClose())} disabled={saving} className="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-50">{made ? 'Keep it anyway' : 'Cancel'}</button>
          <button type="submit" disabled={!data || saving || unreleased || needsSignIn || noTools} className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50">
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {saving ? (checking ? 'Checking…' : 'Saving…') : made ? 'Try again' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}
