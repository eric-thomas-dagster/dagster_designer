import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2, X } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { friendlyError } from '@/lib/friendlyError';
import { useLibraryVersion } from '@/lib/libraryVersion';
import { makeTemplate, planOf, stepsOf, type Question } from '@/lib/ownTemplates';
import { ownTemplatesApi } from '@/services/api';
import { notify } from './Notifications';
import { Field, INPUT, Tick } from './TemplateForm';

const HEAD = 'text-sm font-semibold text-gray-900';
const keyOf = (q: Question) => `${q.step}.${q.setting}`;
const shortly = (v: unknown) => { const t = Array.isArray(v) ? v.join(', ') : String(v); return t.length > 60 ? `${t.slice(0, 60)}…` : t; };

/** Steps of this project, kept to use again: here with other settings, or in another project. */
export function SaveTemplateDialog({ picked: first = [], onClose }: { picked?: string[]; onClose: () => void }) {
  const project = useProjectStore((s) => s.currentProject)!;
  const refresh = useQueryClient();
  const { data: library } = useLibraryVersion(project.id);
  const all = useMemo(() => stepsOf(project as any), [project]);
  const [picked, setPicked] = useState(() => first.filter((id) => all.some((s) => s.id === id && !s.cannot)));
  const plan = useMemo(() => planOf(project as any, picked), [project, picked]);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  /** Only what somebody clicked; the rest is as suggested. */
  const [clicked, setClicked] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const asks = (q: Question) => clicked[keyOf(q)] ?? q.suggested;
  const settings = new Map(project.components.map((c) => [c.id, c.attributes ?? {}]));
  const titles = new Map([...plan.steps, ...plan.along].map((s) => [s.id, s.title]));
  const question = (q: Question) => (
    <Tick key={keyOf(q)} on={asks(q)} onChange={(on) => setClicked((c) => ({ ...c, [keyOf(q)]: on }))}>
      <span className="min-w-0"><span className="text-gray-900">{q.label}</span> <span className="text-gray-500">{plan.steps.length + plan.along.length > 1 && `in ${titles.get(q.step)}`}, now {shortly(settings.get(q.step)?.[q.setting])}</span></span>
    </Tick>
  );
  const usual = plan.questions.filter((q) => q.suggested), others = plan.questions.filter((q) => !q.suggested);
  const missing = !picked.length ? 'Pick at least one step.' : !title.trim() ? 'Give it a name.' : null;
  const save = async () => {
    if (missing || saving) return;
    setSaving(true);
    setProblem(null);
    try {
      const { left_out } = await ownTemplatesApi.save(makeTemplate(project as any, picked, title, description, new Set(plan.questions.filter(asks).map(keyOf)), library?.installed));
      void refresh.invalidateQueries({ queryKey: ['own-templates'] });
      notify.success(`Saved “${title.trim()}”.${left_out.length ? ' It has no passwords or keys in it: it asks for those each time.' : ''}`, { durationMs: 12_000, action: { label: 'See my templates', onClick: () => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'templates' })) } });
      onClose();
    } catch (e: any) {
      const said = e?.response?.data?.detail;
      setProblem(friendlyError(typeof said === 'string' ? said : e?.message ?? String(e)).summary);
      setSaving(false);
    }
  };
  const groups = [...new Set(all.map((s) => s.group))];
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="Save as a template" className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-200 px-5 py-3">
          <div>
            <h2 className="text-base font-semibold text-gray-900">Save as a template</h2>
            <p className="text-sm text-gray-600">Use these steps again with other settings, here or in another project. The steps you have stay as they are.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
        </div>
        <fieldset disabled={saving} className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <div className="space-y-3">
            <Field label="Name"><input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="For example: Weekly numbers to Slack" className={INPUT} /></Field>
            <Field label="What it does (optional)"><input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} className={INPUT} /></Field>
          </div>
          <section aria-label="Steps">
            <h3 className={HEAD}>Steps</h3>
            <div className="mt-1.5 max-h-52 space-y-1.5 overflow-y-auto rounded-md border border-gray-200 p-3">
              {all.length === 0 && <p className="text-sm text-gray-500">This project has no steps yet.</p>}
              {groups.map((g) => (
                <div key={g} className="space-y-1.5">
                  {groups.length > 1 && <p className="pt-1 text-xs text-gray-500">{g || 'No group'}</p>}
                  {all.filter((s) => s.group === g).map((s) => s.cannot
                    ? <p key={s.id} className="pl-5 text-sm text-gray-400">{s.title}: {s.cannot}</p>
                    : <Tick key={s.id} on={picked.includes(s.id)} onChange={(on) => setPicked((p) => (on ? [...p, s.id] : p.filter((x) => x !== s.id)))}>{s.title}</Tick>)}
                </div>
              ))}
            </div>
            {plan.along.length > 0 && <p className="mt-1.5 text-xs text-gray-600">Comes along, because these steps need it or are started by it: {plan.along.map((a) => a.title).join(', ')}.</p>}
          </section>
          {plan.steps.length > 0 && (
            <section aria-label="What to ask each time">
              <h3 className={HEAD}>What to ask each time</h3>
              <p className="mt-0.5 text-xs text-gray-500">Anything you don’t tick stays as it is now. {plan.tables.length + plan.connections.length > 0 && 'It always asks which tables and connections to use, and when to run.'}</p>
              <div className="mt-2 space-y-1.5">{usual.map(question)}</div>
              {others.length > 0 && <details className="mt-2 text-sm"><summary className="cursor-pointer select-none text-primary hover:underline">{usual.length ? 'More settings' : 'Pick settings to ask for'} ({others.length})</summary><div className="mt-2 space-y-1.5">{others.map(question)}</div></details>}
            </section>
          )}
        </fieldset>
        <div className="flex items-center justify-end gap-3 border-t border-gray-200 px-5 py-3">
          {problem ? <span role="alert" className="mr-auto text-xs text-red-700">It wasn’t saved. {problem}</span> : <span role="status" className="mr-auto text-xs text-gray-500">{missing}</span>}
          <button type="button" onClick={() => void save()} disabled={!!missing || saving} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />} Save the template
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
