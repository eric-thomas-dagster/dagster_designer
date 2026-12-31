import { useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { connectionsApi, type WebService, type WebServiceAction } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { useEscape } from '@/hooks/useEscape';
import { serverKeyName } from '@/lib/keyNames';
import { atFirst, nameFor } from '@/lib/webService';
import { KeyFromPlus } from './KeyFromPlus';

const words = (e: any, fallback: string) => e?.response?.data?.detail || e?.message || fallback;
const input = 'mt-1 w-full rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-900';

function Actions({ title, note, actions, chosen, onChange }: { title: string; note: string; actions: WebServiceAction[]; chosen: string[]; onChange: (ids: string[]) => void }) {
  if (!actions.length) return null;
  const ids = actions.map((a) => a.id);
  const all = ids.every((i) => chosen.includes(i));
  return (
    <fieldset>
      <legend className="sr-only">{title}</legend>
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="font-medium text-gray-800">{title}</span>
        <button type="button" onClick={() => onChange(all ? chosen.filter((c) => !ids.includes(c)) : [...new Set([...chosen, ...ids])])} className="shrink-0 text-xs text-primary hover:underline">{all ? 'None' : 'All'}</button>
      </div>
      <p className="text-xs text-gray-500">{note}</p>
      <ul className="mt-1.5 max-h-52 space-y-1.5 overflow-y-auto rounded-md border border-gray-200 p-2.5">
        {actions.map((a) => (
          <li key={a.id}>
            <label className="flex items-start gap-2 text-sm text-gray-800" title={a.id}>
              <input type="checkbox" className="mt-0.5" checked={chosen.includes(a.id)} onChange={(e) => onChange(e.target.checked ? [...chosen, a.id] : chosen.filter((c) => c !== a.id))} />
              <span>{a.text}{a.old && <span className="text-xs text-gray-500"> (going away)</span>}</span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

/** Give agents some of what a web service can do: paste its address, tick what they may do. */
export function WebServiceTools({ projectId, step, onClose, onSaved }: {
  projectId: string;
  /** The one being changed; leave out for a new one. */
  step?: string;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const [address, setAddress] = useState('');
  const [service, setService] = useState<WebService | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [named, setNamed] = useState(false);
  const [key, setKey] = useState('');
  /** The name of a key that was copied here from Dagster+, instead of a typed one. */
  const [copied, setCopied] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ url: string; key: boolean } | null>(null);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState<'looking' | 'saving' | null>(step ? 'looking' : null);
  const [problem, setProblem] = useState<string | null>(null);
  useEscape(() => { if (busy !== 'saving') onClose(); });

  const look = async (where: string, before?: string[]) => {
    setBusy('looking');
    setProblem(null);
    try {
      const found = await connectionsApi.webService(projectId, where);
      // What was ticked before comes first: a service can have hundreds.
      setService(before ? { ...found, can: [...found.can].sort((a, b) => Number(before.includes(b.id)) - Number(before.includes(a.id))) } : found);
      setAddress(found.url);
      setSearch('');
      setChosen(before ? before.filter((b) => found.can.some((c) => c.id === b)) : atFirst(found.can));
      if (!step && !named) setName(nameFor(found.title));
    } catch (e) {
      setService(null);
      setProblem(words(e, 'It could not be read.'));
    } finally {
      setBusy(null);
    }
  };
  useEffect(() => {
    if (!step) return;
    let gone = false;
    connectionsApi.form(projectId, 'web_service', step).then((form) => {
      if (gone) return;
      const url = String(form.values.url ?? '');
      setAddress(url);
      setName(String(form.values.resource_key ?? ''));
      setSaved({ url, key: !!form.fields.find((f) => f.name === 'key')?.saved });
      look(url, (form.values.tools as string[] | undefined) ?? []);
    }, (e) => { if (!gone) { setProblem(words(e, "The form couldn't be loaded.")); setBusy(null); } });
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, step]);

  const keySaved = !!saved?.key && saved.url === service?.url;
  const save = async () => {
    setBusy('saving');
    setProblem(null);
    try {
      const r = await connectionsApi.save(projectId, { component_id: 'web_service', step, values: { resource_key: name.trim(), url: service!.url, tools: chosen, key: copied ? { variable: copied } : key } });
      await useProjectStore.getState().loadProject(projectId);
      onSaved(r.connection);
    } catch (e) {
      setProblem(words(e, 'It could not be saved.'));
      setBusy(null);
    }
  };

  const q = search.trim().toLowerCase();
  const shown = (service?.can ?? []).filter((a) => !q || `${a.text} ${a.id}`.toLowerCase().includes(q));
  const way = service?.key;
  const askKey = !!way && way.kind !== 'unsupported';
  const hasKey = !!copied || !!key.trim();
  const waits = !!way?.next_update && (way.needed || hasKey);
  const noKey = !!way?.needed && !keySaved && !hasKey;
  const keyName = serverKeyName('web_service', { resource_key: name });
  const ready = !!service && !!chosen.length && !!name.trim() && !waits && !noKey && !busy;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
      <form
        role="dialog" aria-modal="true" aria-label="A web service for agents"
        onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (!service) { if (address.trim() && !busy) look(address); } else if (ready) save(); }}
        className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-lg bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900">{step ? 'What agents may do with it' : 'Connect a web service'}</h2>
          <button type="button" onClick={onClose} disabled={busy === 'saving'} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-50"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-4 overflow-y-auto px-5 py-4">
          <div>
            <label className="block text-sm font-medium text-gray-800" htmlFor="web-service-address">Address of its API documentation</label>
            <div className="mt-1 flex gap-2">
              <input id="web-service-address" autoFocus={!step} value={address} onChange={(e) => { setAddress(e.target.value); setService(null); setCopied(null); setProblem(null); }} placeholder="https://api.example.com/docs" autoComplete="off" spellCheck={false} className={input.replace('mt-1 ', '')} />
              {!service && <button type="submit" disabled={!address.trim() || !!busy} className="flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50">{busy === 'looking' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{busy === 'looking' ? 'Looking…' : 'Look'}</button>}
            </div>
            {!service && !problem && <p className="mt-1 text-xs text-gray-500">The page that shows what its API can do, or its OpenAPI file. Many company tools have one too: ask whoever runs it.</p>}
          </div>
          {service && (
            <>
              <p className="text-sm text-gray-700"><span className="font-medium text-gray-900">{service.title}</span> can do {service.can.length} {service.can.length === 1 ? 'thing' : 'things'}. Tick what agents may do. They can’t do anything else with it.</p>
              {service.can.length > 12 && <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search what it can do" placeholder="Search" className={input} />}
              <Actions title="Look things up" note="These are meant to only read." actions={shown.filter((a) => a.looks)} chosen={chosen} onChange={setChosen} />
              <Actions title="Do something" note="These can add, change or delete things there, or only search. Agents don’t ask first." actions={shown.filter((a) => !a.looks)} chosen={chosen} onChange={setChosen} />
              {!shown.length && <p className="text-sm text-gray-500">Nothing matches that.</p>}
              {chosen.length > 20 && <p className="text-xs text-amber-700">You ticked {chosen.length}. Agents choose better from a short list.</p>}
              {askKey && copied && <p className="text-sm text-gray-800"><span className="font-medium">Key</span><span className="mt-1 block text-xs text-gray-500">Uses <span className="break-all font-mono text-gray-700">{copied}</span>, copied from Dagster+. <button type="button" onClick={() => setCopied(null)} className="text-primary hover:underline">Paste one instead</button></span></p>}
              {askKey && !copied && (<div>
                <label className="block text-sm font-medium text-gray-800">
                  {way.kind === 'password' ? 'User name and password' : 'Key'}{way.needed && <span className="text-red-600"> *</span>}
                  <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" placeholder={keySaved ? 'Saved. Type a new one to replace it.' : ''} className={input} />
                  <span className="mt-1 block text-xs font-normal text-gray-500">
                    {way.kind === 'password' ? 'Written as name:password. ' : ''}{way.needed ? 'You get one from the service. It is kept in the project’s .env file.' : 'Leave empty if it doesn’t need one.'}
                  </span>
                </label>
                {!key && !keySaved && keyName && <KeyFromPlus projectId={projectId} names={[keyName]} sayName onCopied={setCopied} />}
              </div>)}
              {waits && <p role="status" className="text-sm text-amber-700">Keys for this service work from the next update of the component library.{way?.needed ? ' It can’t be added yet.' : ' Leave the key empty to add it without one.'}</p>}
              <label className="block text-sm font-medium text-gray-800">
                Name
                <input value={name} onChange={(e) => { setName(e.target.value); setNamed(true); }} autoComplete="off" spellCheck={false} className={input} />
                <span className="mt-1 block text-xs font-normal text-gray-500">What agents call it.</span>
              </label>
            </>
          )}
          {problem && <p role="alert" className="break-words text-sm text-red-700">{problem}</p>}
        </div>
        {busy === 'saving' && !step && <p role="status" className="border-t border-gray-200 px-5 pt-3 text-xs text-gray-600">Adding what it needs… The first time can take a minute.</p>}
        <div className={`flex items-center justify-end gap-2 px-5 py-3 ${busy === 'saving' && !step ? '' : 'border-t border-gray-200'}`}>
          <button type="button" onClick={onClose} disabled={busy === 'saving'} className="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-50">Cancel</button>
          {service && (
            <button type="submit" disabled={!ready} className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50">
              {busy === 'saving' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{busy === 'saving' ? 'Saving…' : 'Save'}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
