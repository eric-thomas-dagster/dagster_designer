import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Loader2, Plus, Trash2 } from 'lucide-react';
import { brandingApi } from '@/services/api';
import type { Brand, BrandingState } from '@/lib/branding';
import { notify } from './Notifications';
import { button, input, primary, said } from './brandingParts';

/** The brandings somebody keeps on this computer. Each project picks one and has its own copy. */
export function MyBrandings({ projectId, brand, state, unsaved, onDone }: { projectId: string; brand?: Brand; state: BrandingState; unsaved?: boolean; onDone: (s: BrandingState) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ message: string; yes: string; go: () => void } | null>(null);
  const follows = brand?.source?.saved, now = follows ?? brand?.kept_as;
  const { data: news, refetch } = useQuery({ queryKey: ['branding-newer', projectId, brand?.step, follows, JSON.stringify(brand?.settings), brand?.files.join()], queryFn: () => brandingApi.newer(projectId, brand!.step), enabled: !!follows, retry: false });
  const run = async (what: string, work: () => Promise<BrandingState | void>, done?: string, again?: () => void, yes = 'Replace') => {
    setBusy(what); setAsked(null);
    try {
      const s = await work();
      if (s) onDone(s);
      if (follows) void refetch();
      setNaming(null);
      if (done) notify.success(done);
    } catch (e) {
      const { message, code } = said(e);
      if (code && again) setAsked({ message, yes, go: again }); else notify.error(message);
    } finally { setBusy(null); }
  };
  const use = (name: string, replace = false) => run(name, () => brandingApi.bringSaved(projectId, name, replace), `This project uses ${name}.`, () => use(name, true));
  const keep = (name: string, replace = false) => run('save', () => brandingApi.saveAs(projectId, brand!.step, name, replace), `${name} is ready for your other projects.`, () => keep(name, true));
  const forget = (name: string) => setAsked({
    message: `Remove ${name} from this computer? Projects that use it keep their own copy.`, yes: 'Remove',
    go: () => run(name, async () => { const { saved } = await brandingApi.forget(name); return { ...state, saved }; }),
  });
  const mine = state.saved ?? [];
  if (!mine.length && !brand) return null;
  return (
    <section aria-label="Your brandings" className="rounded-lg border border-gray-200 bg-white px-5 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-2 text-sm font-semibold text-gray-900">Your brandings</h3>
        {mine.map((m) => (
          <span key={m.name} className={`group inline-flex items-center rounded-full border text-sm ${m.name === now ? 'border-gray-900 text-gray-900' : 'border-gray-300 text-gray-700'}`}>
            <button type="button" aria-pressed={m.name === now} disabled={!!busy || (m.name === now && !brand?.source?.url) || unsaved} onClick={() => use(m.name)} className="inline-flex items-center gap-2 rounded-full py-1 pl-2.5 pr-1.5 enabled:hover:bg-gray-50">
              {busy === m.name ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <span className="h-3 w-3 rounded-full border border-black/10" style={{ background: m.accent_color || '#ddd' }} />}{m.name}{m.name === now && <Check className="h-3.5 w-3.5" aria-label="in use" />}
            </button>
            <button type="button" aria-label={`Remove ${m.name}`} disabled={!!busy} onClick={() => forget(m.name)} className="mr-2 text-gray-400 hover:text-red-700"><Trash2 className="h-3.5 w-3.5" /></button>
          </span>
        ))}
        {brand && naming === null && !now && <button type="button" className={button} disabled={!!busy || unsaved} onClick={() => setNaming((brand.settings.company_name ?? '').slice(0, 60).trim())}><Plus className="h-4 w-4" />Keep this one for other projects</button>}
        {brand && naming === null && now && <button type="button" className="text-sm text-gray-500 underline disabled:opacity-50" disabled={!!busy || unsaved} onClick={() => setNaming('')}>Save as another</button>}
        {follows && news?.newer && <button type="button" className={button} disabled={!!busy} onClick={() => use(follows)}>Update to the newest {follows}</button>}
        {follows && news?.changed_here && !news.newer && <button type="button" className={button} disabled={!!busy || unsaved} onClick={() => keep(follows, true)}>{busy === 'save' && <Loader2 className="h-4 w-4 animate-spin" />}Save these changes to {follows}</button>}
      </div>
      {!mine.length && naming === null && <p className="mt-1 text-xs text-gray-500">Save it once under a name, such as Work or Personal, and pick it in any project.</p>}
      {unsaved && <p className="mt-1 text-xs text-gray-500">Save or undo your changes below first.</p>}
      {naming !== null && (
        <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void keep(naming.trim()); }}>
          <input aria-label="Name for this branding" autoFocus value={naming} maxLength={60} placeholder="Work" onChange={(e) => setNaming(e.target.value)} className={`${input} w-56`} />
          <button type="submit" className={primary} disabled={!!busy || !naming.trim()}>{busy === 'save' && <Loader2 className="h-4 w-4 animate-spin" />}Save</button>
          <button type="button" className={button} onClick={() => setNaming(null)}>Cancel</button>
        </form>
      )}
      {asked && (
        <div role="alert" className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {asked.message}
          <div className="mt-2 flex gap-2"><button type="button" className={button} onClick={asked.go}>{asked.yes}</button><button type="button" className={button} onClick={() => setAsked(null)}>Cancel</button></div>
        </div>
      )}
    </section>
  );
}
