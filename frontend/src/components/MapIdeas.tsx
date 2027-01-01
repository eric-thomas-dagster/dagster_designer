import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EyeOff, Lightbulb } from 'lucide-react';
import { assetsApi, type MapIdea } from '@/services/api';
import type { Project } from '@/types';
import { tell } from '@/lib/mapIdeas';
import { openRecipeEditor } from '@/lib/recipeEditor';
import { openRun } from '@/lib/runLink';
import { stepTitle } from '@/lib/stepTitle';
import { confirmDialog, notify } from './Notifications';

/** A few ways the project could be simpler or faster, on the map. Only there when there is one; it never changes anything by itself. */
export function MapIdeas({ projectId, version, canEdit, onChanged }: { projectId: string; version: string; canEdit: boolean; onChanged: (p: Project) => void }) {
  const key = `designer:ideas-hidden:${projectId}`;
  const [hidden, setHidden] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; } });
  const [open, setOpen] = useState(false), [busy, setBusy] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const { data, refetch } = useQuery({ queryKey: ['map-ideas', projectId, version], queryFn: () => assetsApi.mapIdeas(projectId), staleTime: 60_000, retry: false });
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', away);
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', away); };
  }, [open]);

  const shown = (data ?? []).map((idea) => ({ idea, told: tell(idea) })).filter((x) => !hidden.includes(x.told.id));
  if (!shown.length) return null;

  const hide = (id: string) => { const next = [...hidden, id].slice(-200); setHidden(next); try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* hidden until the page is left */ } };
  const remove = async (idea: Extract<MapIdea, { kind: 'unused' }>) => {
    const name = stepTitle(idea.step);
    if (!(await confirmDialog(`It comes out of ${stepTitle(idea.component)}. The steps after it then wait for the one before it. If the project has tests that name ${name}, they need the same change.`, { title: `Remove ${name}?`, destructive: true, confirmLabel: 'Remove it' }))) return;
    setBusy(idea.step);
    try {
      onChanged(await assetsApi.removeUnusedStep(projectId, idea.component, idea.step));
      notify.success(`Removed ${name}.`);
      void refetch();
    } catch (e: any) {
      notify.error(`Couldn't remove it: ${e?.response?.data?.detail || e.message}`);
    } finally { setBusy(''); }
  };
  const small = 'rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-60';

  return (
    <div ref={box} className="relative">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center gap-1.5 rounded-md border border-gray-200 bg-white/90 px-2 py-1 text-xs text-gray-700 hover:bg-gray-50">
        <Lightbulb className="h-3.5 w-3.5 text-amber-600" aria-hidden /> {shown.length === 1 ? '1 idea' : `${shown.length} ideas`}
      </button>
      {open && (
        <section aria-label="Ideas for this project" className="nowheel absolute left-0 top-full z-20 mt-1 max-h-96 w-96 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg">
          <ul className="divide-y divide-gray-100">
            {shown.map(({ idea, told }) => (
              <li key={told.id} className="px-4 py-3">
                <div className="flex items-start gap-2">
                  <p className="min-w-0 flex-1 break-words text-sm font-medium text-gray-900">{told.title}</p>
                  <button type="button" onClick={() => hide(told.id)} aria-label={`Hide: ${told.title}`} title="Hide this" className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700"><EyeOff className="h-3.5 w-3.5" /></button>
                </div>
                <p className="mt-0.5 text-xs text-gray-600">{told.text}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {idea.kind === 'slow' && <button type="button" className={small} onClick={() => { setOpen(false); openRun(idea.run_id); }}>See the run</button>}
                  {idea.kind === 'unused' && <button type="button" className={small} onClick={() => { setOpen(false); openRecipeEditor(idea.component, idea.index); }}>See the step</button>}
                  {idea.kind === 'unused' && canEdit && <button type="button" disabled={!!busy} className={small} onClick={() => void remove(idea)}>{busy === idea.step ? 'Removing…' : 'Remove it'}</button>}
                  {idea.kind === 'twice' && idea.places.slice(0, 3).map((p) => <button key={`${p.component}.${p.step}`} type="button" className={small} onClick={() => { setOpen(false); openRecipeEditor(p.component, p.index); }}>See {stepTitle(p.step)}</button>)}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
