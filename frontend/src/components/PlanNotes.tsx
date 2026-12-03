import { useEffect, useState } from 'react';
import { Check, ChevronDown, Trash2 } from 'lucide-react';
import { aiApi, type ProjectNote } from '@/services/api';
import { splitNotes } from '@/lib/planNotes';
import { notify } from './Notifications';

/**
 * The notes under an AI plan. Assumptions the person should check get a "Confirm & remember" button: the fact is saved
 * with the project and given to every later plan, so the same question never comes back. Minor FYIs fold away.
 */
export function PlanNotes({ projectId, notes }: { projectId: string; notes: string[] }) {
  const { confirm, fyi, other } = splitNotes(notes);
  const [saved, setSaved] = useState<ProjectNote[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [showSaved, setShowSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    aiApi.projectNotes(projectId).then((n) => { if (!cancelled) setSaved(n); }).catch(() => {});
    return () => { cancelled = true; };
  }, [projectId]);

  const isSaved = (text: string) => saved.some((s) => s.text.toLowerCase() === text.toLowerCase().replace(/\s+/g, ' ').trim());
  const remember = async (text: string) => {
    setBusy(text);
    try {
      const next = await aiApi.addProjectNote(projectId, text);
      setSaved(next);
      window.dispatchEvent(new CustomEvent('designer-ai-notes-changed', { detail: { projectId, count: next.length } }));
      notify.success('Saved. Every later plan for this project will start from it.');
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || 'Could not save that.');
    } finally {
      setBusy(null);
    }
  };
  const forget = async (id: string) => {
    try {
      const next = await aiApi.deleteProjectNote(projectId, id);
      setSaved(next);
      window.dispatchEvent(new CustomEvent('designer-ai-notes-changed', { detail: { projectId, count: next.length } }));
    } catch { notify.error('Could not remove that.'); }
  };

  if (!notes.length && !saved.length) return null;
  const open = confirm.filter((t) => !isSaved(t));
  return (
    <div className="px-4 py-2 bg-gray-50 border-t border-gray-100 text-xs space-y-1.5">
      {other.map((n, i) => (
        <div key={`o${i}`} className={n.startsWith('ℹ') ? 'text-gray-600' : 'text-amber-700'}>{n}</div>
      ))}

      {open.length > 0 && (
        <div>
          <div className="font-medium text-amber-700 mb-0.5">The AI assumed {open.length === 1 ? 'this' : 'these'} — check {open.length === 1 ? 'it' : 'them'}:</div>
          <ul className="space-y-1">
            {open.map((t) => (
              <li key={t} className="flex items-start gap-2 text-amber-700">
                <span className="flex-1 min-w-0">{t}</span>
                <button
                  onClick={() => remember(t)}
                  disabled={busy === t}
                  className="shrink-0 inline-flex items-center gap-1 rounded border border-amber-300 px-1.5 py-0.5 font-medium hover:bg-amber-100/60 disabled:opacity-50 dark:border-amber-400/40"
                  title="Save this as a fact about the project, so the AI stops assuming it"
                >
                  <Check className="w-3 h-3" /> Confirm &amp; remember
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {fyi.length > 0 && (
        <details className="text-gray-500">
          <summary className="cursor-pointer select-none">{fyi.length} minor note{fyi.length === 1 ? '' : 's'}</summary>
          <ul className="mt-1 space-y-0.5 list-disc pl-4">{fyi.map((t) => <li key={t}>{t}</li>)}</ul>
        </details>
      )}

      {saved.length > 0 && (
        <div>
          <button onClick={() => setShowSaved((v) => !v)} className="inline-flex items-center gap-1 text-gray-500 hover:text-gray-700">
            <ChevronDown className={`w-3 h-3 transition-transform ${showSaved ? '' : '-rotate-90'}`} />
            {saved.length} saved fact{saved.length === 1 ? '' : 's'} the AI already knows about this project
          </button>
          {showSaved && (
            <ul className="mt-1 space-y-1">
              {saved.map((n) => (
                <li key={n.id} className="flex items-start gap-2 text-gray-600">
                  <span className="flex-1 min-w-0">{n.text}</span>
                  <button onClick={() => forget(n.id)} aria-label="Forget this fact" title="Forget this fact" className="shrink-0 text-gray-400 hover:text-red-600">
                    <Trash2 className="w-3 h-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
