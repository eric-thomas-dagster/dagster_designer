import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link2, Loader2 } from 'lucide-react';
import { brandingApi } from '@/services/api';
import type { Brand, BrandFileKind, BrandingState, FoundFiles } from '@/lib/branding';
import { ConnectionForm } from './ConnectionForm';
import { notify } from './Notifications';
import { button, input, primary, said, Section } from './brandingParts';

const CALLED: Record<BrandFileKind, string> = { logo: 'Logo', picture: 'Picture', powerpoint: 'PowerPoint template', word: 'Word template', excel: 'Excel template', letterhead: 'Letterhead', font: 'Font' };

const whereFrom = (link: string) => { const host = new URL(link).hostname.replace(/^www\./, ''); return /notion\.(so|com|site)$/.test(host) ? 'Notion' : /google\.com$/.test(host) ? 'Google Drive' : host; };

/** Logos, templates and the rest from where a company keeps them: a Notion page, a Drive folder or a link to a file. */
export function BrandingFromLink({ projectId, brand, onDone }: { projectId: string; brand: Brand; onDone: (s: BrandingState) => void }) {
  const [url, setUrl] = useState('');
  const [found, setFound] = useState<FoundFiles | null>(null);
  const [picked, setPicked] = useState<Record<number, BrandFileKind>>({});
  const [busy, setBusy] = useState<'look' | 'bring' | null>(null);
  const [problem, setProblem] = useState<{ message: string; code?: string } | null>(null);
  const [connecting, setConnecting] = useState<'notion_sign_in' | 'notion_resource' | 'google_drive_sign_in' | null>(null);
  const [keep, setKeep] = useState(true);
  const links = brand.follows ? [] : Object.entries(brand.settings.file_links ?? {}).map(([path, link]) => ({ name: path.split('/').pop()!, link }));
  // What is shown here keeps up too. Dagster fetches its own copies when it starts.
  const { data: now, isFetching, refetch } = useQuery({
    queryKey: ['branding-files', projectId, brand.step, links.map((l) => l.link).join()], queryFn: () => brandingApi.newestFiles(projectId, brand.step),
    enabled: links.length > 0, staleTime: 300_000, refetchOnWindowFocus: false, retry: false,
  });
  useEffect(() => { if (now?.changed.length) { const { changed: _c, failed: _f, ...state } = now; onDone(state); } }, [now]); // eslint-disable-line react-hooks/exhaustive-deps
  const letGo = async (name: string) => { try { onDone(await brandingApi.letGo(projectId, brand.step, name)); } catch (e) { setProblem(said(e)); } };
  const look = async () => {
    setBusy('look'); setProblem(null); setFound(null); setPicked({});
    try { setFound(await brandingApi.look(projectId, url.trim())); } catch (e) { setProblem(said(e)); } finally { setBusy(null); }
  };
  const bring = async () => {
    setBusy('bring'); setProblem(null);
    try {
      const { failed, brought, ...state } = await brandingApi.bringFound(projectId, brand.step, found!.look, picked, keep);
      onDone(state);
      if (brought) notify.success(brought === 1 ? 'One file is in your branding.' : `${brought} files are in your branding.`);
      if (failed.length) setProblem({ message: failed.map((f) => `${f.name}: ${f.why}`).join('\n') });
      setPicked({});
    } catch (e) { setProblem(said(e)); } finally { setBusy(null); }
  };
  const count = Object.keys(picked).length;
  return (
    <Section title="Bring files in from a link" about="A Notion page with your company's assets, a Google Drive file or folder, or a file on the web.">
      {links.length > 0 && (
        <div className="mb-4">
          <div className="flex items-center gap-3 text-sm"><span className="font-medium text-gray-900">Kept up to date</span>
            <button type="button" className="text-xs text-gray-600 underline disabled:opacity-50" disabled={isFetching} onClick={() => void refetch()}>{isFetching ? 'Looking…' : 'Look again'}</button></div>
          <ul className="mt-1 divide-y divide-gray-100">{links.map(({ name, link }) => {
            const why = now?.failed.find((f) => f.name === name)?.why;
            return (
              <li key={name} className="flex items-center gap-3 py-1.5 text-sm">
                <span className="min-w-0 flex-1 truncate"><span className="text-gray-900">{name}</span> <a href={link} target="_blank" rel="noreferrer" className="text-gray-500 underline">{whereFrom(link)}</a>{why && <span className="text-amber-700"> {why}. Using the copy here.</span>}</span>
                <button type="button" aria-label={`Stop updating ${name}`} className="flex-shrink-0 text-xs text-gray-600 underline" onClick={() => letGo(name)}>Stop</button>
              </li>
            );
          })}</ul>
        </div>
      )}
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void look(); }}>
        <input aria-label="Link" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.notion.so/…" className={`${input} min-w-0 flex-1`} />
        <button type="submit" className={button} disabled={!!busy || url.trim().length < 4}>{busy === 'look' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}{busy === 'look' ? 'Looking…' : "See what's there"}</button>
      </form>
      {problem && (
        <div role="alert" className="mt-3 text-sm text-red-700"><span className="whitespace-pre-line">{problem.message}</span>
          {problem.code === 'notion' && (
            <span className="mt-2 flex items-center gap-3">
              <button type="button" className={button} onClick={() => setConnecting('notion_sign_in')}>Sign in with Notion</button>
              <button type="button" className="text-xs text-gray-600 underline" onClick={() => setConnecting('notion_resource')}>Use a token instead</button>
            </span>
          )}</div>
      )}
      {found && !found.items.length && <p className="mt-3 text-sm text-gray-700">Nothing there can be used as it is.</p>}
      {found && found.items.length > 0 && (
        <>
          <ul className="mt-3 max-h-80 divide-y divide-gray-100 overflow-y-auto">
            {found.items.map((i) => (
              <li key={i.n} className="flex items-center gap-3 py-2 text-sm">
                <label className="flex min-w-0 flex-1 items-center gap-2.5">
                  <input type="checkbox" checked={i.n in picked} disabled={!!busy} onChange={(e) => setPicked((p) => { const { [i.n]: _gone, ...rest } = p; return e.target.checked ? { ...rest, [i.n]: i.kind } : rest; })} />
                  <span className="min-w-0 truncate"><span className="text-gray-900">{i.label}</span>{i.label !== i.name && <span className="text-gray-500"> {i.name}</span>}</span>
                </label>
                {i.n in picked && (i.kind === 'logo' || i.kind === 'picture') ? (
                  <select aria-label={`Use ${i.label} as`} value={picked[i.n]} onChange={(e) => setPicked((p) => ({ ...p, [i.n]: e.target.value as BrandFileKind }))} className="rounded-md border border-gray-300 bg-white px-2 py-1 text-xs">
                    {(['logo', 'picture'] as const).map((k) => <option key={k} value={k}>{CALLED[k]}</option>)}
                  </select>
                ) : <span className="text-xs text-gray-500">{CALLED[i.kind]}</span>}
              </li>
            ))}
          </ul>
          {!brand.follows && (
            <label className="mt-3 flex items-start gap-2.5 text-sm text-gray-900">
              <input type="checkbox" className="mt-0.5" checked={keep} disabled={!!busy} onChange={(e) => setKeep(e.target.checked)} />
              <span>Keep them up to date<span className="block text-xs text-gray-500">A change there reaches this project when it starts here and each time you publish. If it can't be reached, your project goes on with the copy it has.
                {keep && found.items.some((i) => i.private && i.n in picked) && ' For files that only open with your sign-in to keep up on Dagster+ too, choose “Use it on Dagster+” next to that sign-in in Connections.'}</span></span>
            </label>
          )}
          <button type="button" className={`${primary} mt-3`} disabled={!count || !!busy} onClick={bring}>{busy === 'bring' && <Loader2 className="h-4 w-4 animate-spin" />}{count > 1 ? `Add ${count} files` : 'Add this file'}</button>
        </>
      )}
      {found && !found.signed_in && found.skipped.some((s) => /google\.com/.test(s.url)) && <p className="mt-3 flex items-center gap-3 text-sm text-gray-700">Some of these are private Google files. <button type="button" className={button} onClick={() => setConnecting('google_drive_sign_in')}>Sign in to Google Drive</button></p>}
      {found && found.skipped.length > 0 && (
        <details className="mt-3 text-sm text-gray-600">
          <summary className="cursor-pointer">{found.skipped.length === 1 ? '1 link left out' : `${found.skipped.length} links left out`}</summary>
          <ul className="mt-2 space-y-1">{found.skipped.map((s) => <li key={s.url + s.name} className="flex gap-2"><a href={s.url} target="_blank" rel="noreferrer" className="min-w-0 truncate text-gray-700 underline">{s.name}</a><span className="flex-shrink-0 text-gray-500">{s.why}</span></li>)}</ul>
        </details>
      )}
      {found?.more && <p className="mt-2 text-xs text-gray-500">The page has more than could be read at once. Use the link of a smaller part of it for the rest.</p>}
      {connecting && <ConnectionForm projectId={projectId} componentId={connecting} title={connecting === 'google_drive_sign_in' ? 'Google Drive' : 'Notion'} onClose={() => setConnecting(null)} onSaved={() => { setConnecting(null); void look(); }} />}
    </Section>
  );
}
