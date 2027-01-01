import { useState } from 'react';
import { Link2, Loader2 } from 'lucide-react';
import { brandingApi } from '@/services/api';
import type { Brand, BrandFileKind, BrandingState, FoundFiles } from '@/lib/branding';
import { ConnectionForm } from './ConnectionForm';
import { notify } from './Notifications';
import { button, input, primary, said, Section } from './brandingParts';

const CALLED: Record<BrandFileKind, string> = { logo: 'Logo', picture: 'Picture', powerpoint: 'PowerPoint template', word: 'Word template', excel: 'Excel template', letterhead: 'Letterhead', font: 'Font' };

/** Logos, templates and the rest from where a company keeps them: a Notion page, a Drive folder or a link to a file. */
export function BrandingFromLink({ projectId, brand, onDone }: { projectId: string; brand: Brand; onDone: (s: BrandingState) => void }) {
  const [url, setUrl] = useState('');
  const [found, setFound] = useState<FoundFiles | null>(null);
  const [picked, setPicked] = useState<Record<number, BrandFileKind>>({});
  const [busy, setBusy] = useState<'look' | 'bring' | null>(null);
  const [problem, setProblem] = useState<{ message: string; code?: string } | null>(null);
  const [connecting, setConnecting] = useState(false);
  const look = async () => {
    setBusy('look'); setProblem(null); setFound(null); setPicked({});
    try { setFound(await brandingApi.look(projectId, url.trim())); } catch (e) { setProblem(said(e)); } finally { setBusy(null); }
  };
  const bring = async () => {
    setBusy('bring'); setProblem(null);
    try {
      const { failed, brought, ...state } = await brandingApi.bringFound(projectId, brand.step, found!.look, picked);
      onDone(state);
      if (brought) notify.success(brought === 1 ? 'One file is in your branding.' : `${brought} files are in your branding.`);
      if (failed.length) setProblem({ message: failed.map((f) => `${f.name}: ${f.why}`).join('\n') });
      setPicked({});
    } catch (e) { setProblem(said(e)); } finally { setBusy(null); }
  };
  const count = Object.keys(picked).length;
  return (
    <Section title="Bring files in from a link" about="A Notion page with your company's assets, a Google Drive file or folder, or a file on the web.">
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void look(); }}>
        <input aria-label="Link" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.notion.so/…" className={`${input} min-w-0 flex-1`} />
        <button type="submit" className={button} disabled={!!busy || url.trim().length < 4}>{busy === 'look' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}{busy === 'look' ? 'Looking…' : "See what's there"}</button>
      </form>
      {problem && (
        <div role="alert" className="mt-3 text-sm text-red-700"><span className="whitespace-pre-line">{problem.message}</span>
          {problem.code === 'notion' && <button type="button" className={`${button} ml-2`} onClick={() => setConnecting(true)}>Connect Notion</button>}</div>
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
          <button type="button" className={`${primary} mt-3`} disabled={!count || !!busy} onClick={bring}>{busy === 'bring' && <Loader2 className="h-4 w-4 animate-spin" />}{count > 1 ? `Add ${count} files` : 'Add this file'}</button>
        </>
      )}
      {found && found.skipped.length > 0 && (
        <details className="mt-3 text-sm text-gray-600">
          <summary className="cursor-pointer">{found.skipped.length === 1 ? '1 link left out' : `${found.skipped.length} links left out`}</summary>
          <ul className="mt-2 space-y-1">{found.skipped.map((s) => <li key={s.url + s.name} className="flex gap-2"><a href={s.url} target="_blank" rel="noreferrer" className="min-w-0 truncate text-gray-700 underline">{s.name}</a><span className="flex-shrink-0 text-gray-500">{s.why}</span></li>)}</ul>
          {!found.signed_in && found.skipped.some((s) => /google\.com/.test(s.url)) && <p className="mt-2 text-xs">Private Google files open once this project has the Google Drive sign-in (Agents, Tools). Or download them in your browser and add them here.</p>}
        </details>
      )}
      {found?.more && <p className="mt-2 text-xs text-gray-500">The page has more than could be read at once. Use the link of a smaller part of it for the rest.</p>}
      {connecting && <ConnectionForm projectId={projectId} componentId="notion_resource" title="Notion" onClose={() => setConnecting(false)} onSaved={() => { setConnecting(false); void look(); }} />}
    </Section>
  );
}
