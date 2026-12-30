import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { BookOpen, Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useEscape } from '@/hooks/useEscape';
import { aiApi, type ProjectNote } from '@/services/api';
import { notify } from './Notifications';

// Last notes seen per project, so reopening the dialog shows them at once while a fresh copy loads behind them.
const notesCache = new Map<string, ProjectNote[]>();

/** Everything the AI has been told is true about this project. Added from a plan's "Confirm & remember", or typed here. */
export function ProjectNotesDialog({ projectId, projectName, onClose, onChanged }: {
  projectId: string;
  projectName: string;
  onClose: () => void;
  onChanged?: (notes: ProjectNote[]) => void;
}) {
  const [notes, setNotes] = useState<ProjectNote[] | null>(() => notesCache.get(projectId) ?? null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEscape(() => { if (!draft.trim() && !editing) onClose(); });
  useEffect(() => {
    aiApi.projectNotes(projectId).then(setNotes).catch(() => setNotes((cur) => cur ?? []));
  }, [projectId]);

  useEffect(() => { if (notes) notesCache.set(projectId, notes); }, [notes, projectId]);

  const run = async (fn: () => Promise<ProjectNote[]>) => {
    setBusy(true);
    try {
      const next = await fn();
      setNotes(next);
      onChanged?.(next);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || 'That did not save.');
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[70] bg-black/40 flex items-center justify-center p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-label="Project notes for the AI" className="bg-white rounded-lg shadow-xl w-full max-w-xl max-h-[85vh] flex flex-col">
        <div className="flex items-start justify-between gap-3 px-5 pt-4">
          <div>
            <div className="flex items-center gap-2 text-base font-semibold text-gray-900"><BookOpen className="w-4 h-4 text-primary" /> What the AI knows about {projectName}</div>
            <p className="mt-1 text-xs text-gray-500">
              Facts you've confirmed. Every AI plan for this project starts from them, so it stops asking or assuming. Write them as plain statements,
              like “Revenue is the total column, in dollars” or “A cancelled order has status = cancelled”.
            </p>
          </div>
          <button onClick={onClose} aria-label="Close"><X className="w-5 h-5 text-gray-400 hover:text-gray-600" /></button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-3">
          {notes === null ? (
            <p className="text-sm text-gray-400">Loading…</p>
          ) : notes.length === 0 ? (
            <p className="text-sm text-gray-500">Nothing saved yet. Use “Confirm &amp; remember” under an AI plan, or add a fact below.</p>
          ) : (
            <ul className="space-y-2">
              {notes.map((n) => (
                <li key={n.id} className="flex items-start gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800">
                  {editing?.id === n.id ? (
                    <>
                      <textarea
                        autoFocus rows={2} value={editing.text}
                        onChange={(e) => setEditing({ id: n.id, text: e.target.value })}
                        className="flex-1 min-w-0 resize-none rounded border border-gray-300 px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                      />
                      <button disabled={busy || !editing.text.trim()} onClick={() => run(() => aiApi.editProjectNote(projectId, n.id, editing.text)).then(() => setEditing(null))} aria-label="Save" className="text-emerald-600 hover:text-emerald-700 disabled:opacity-40"><Check className="w-4 h-4" /></button>
                      <button onClick={() => setEditing(null)} aria-label="Cancel" className="text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
                    </>
                  ) : (
                    <>
                      <span className="flex-1 min-w-0">{n.text}</span>
                      <button onClick={() => setEditing({ id: n.id, text: n.text })} aria-label="Edit" title="Edit" className="text-gray-400 hover:text-gray-700"><Pencil className="w-3.5 h-3.5" /></button>
                      <button disabled={busy} onClick={() => run(() => aiApi.deleteProjectNote(projectId, n.id))} aria-label="Forget" title="Forget this fact" className="text-gray-400 hover:text-red-600 disabled:opacity-40"><Trash2 className="w-3.5 h-3.5" /></button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex items-start gap-2 border-t border-gray-100 px-5 py-3">
          <textarea
            rows={2} value={draft} onChange={(e) => setDraft(e.target.value)}
            placeholder="Add a fact about this project…"
            className="flex-1 resize-none rounded border border-gray-300 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
          <button
            disabled={busy || !draft.trim()}
            onClick={() => run(() => aiApi.addProjectNote(projectId, draft)).then(() => setDraft(''))}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-accent disabled:opacity-40"
          >
            <Plus className="w-4 h-4" /> Add
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
