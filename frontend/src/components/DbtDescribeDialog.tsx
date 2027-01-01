import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Loader2, Sparkles, X } from 'lucide-react';
import { projectsApi, type DbtSuggestedTest } from '@/services/api';
import { useAiModel } from '@/hooks/useAiModel';
import { notify } from './Notifications';

type Model = Awaited<ReturnType<typeof projectsApi.listDbtModels>>['models'][number];
interface Draft { unique_id: string; name: string; description: string; columns: Record<string, string>; tests: Array<DbtSuggestedTest & { on: boolean }> }

const AT_ONCE = 8;
const own = (text?: string | null) => (text && !/^dbt (model|seed|snapshot) for:/.test(text) ? text : '');
const draftOf = (m: Model): Draft => ({ unique_id: m.unique_id, name: m.name, description: own(m.description), columns: Object.fromEntries(Object.entries(m.columns ?? {}).map(([c, v]) => [c, v.description ?? ''])), tests: [] });
const TEST: Record<DbtSuggestedTest['kind'], (t: DbtSuggestedTest) => string> = {
  not_null: (t) => `${t.column} is never empty`,
  unique: (t) => `${t.column} never appears twice`,
  accepted_values: (t) => `${t.column} is always one of ${(t.values ?? []).join(', ')}`,
  relationships: (t) => `every ${t.column} is found in ${t.to_model}`,
};

/** What models and their columns are, written by hand or by AI, and the tests AI suggests. Nothing is saved before "Save". */
export function DbtDescribeDialog({ projectId, dbtPath, models, ask, onClose, onSaved }: {
  projectId: string; dbtPath: string; models: Model[]; /** Start with the AI writing. */ ask: boolean; onClose: () => void; onSaved: () => void;
}) {
  const [these] = useState(() => models.slice(0, AT_ONCE));
  const [drafts, setDrafts] = useState<Draft[]>(() => these.map(draftOf));
  const [writing, setWriting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const ai = useAiModel(true);
  const started = useRef(false), gone = useRef(false);
  useEffect(() => { gone.current = false; return () => { gone.current = true; }; }, []);

  const write = async () => {
    setWriting(true); setProblem('');
    try {
      const said = await projectsApi.suggestDbtDocs(projectId, { dbt_relative_path: dbtPath, unique_ids: these.map((m) => m.unique_id), ai_model: ai.model });
      if (gone.current) return;
      // Only empty places are filled: what somebody wrote stays.
      setDrafts((now) => now.map((d) => {
        const s = said.find((x) => x.unique_id === d.unique_id);
        if (!s) return d;
        const columns = { ...d.columns };
        for (const [c, text] of Object.entries(s.columns)) if (!columns[c]?.trim()) columns[c] = text;
        return { ...d, description: d.description.trim() ? d.description : s.description, columns, tests: s.tests.map((t) => ({ ...t, on: true })) };
      }));
      if (said.every((s) => !s.description && !Object.keys(s.columns).length && !s.tests.length)) setProblem('The AI had nothing to add.');
    } catch (e: any) {
      if (!gone.current) setProblem(e?.response?.data?.detail || e?.message || 'The AI didn’t answer. Try again.');
    } finally {
      if (!gone.current) setWriting(false);
    }
  };
  useEffect(() => {
    if (!ask || started.current || !ai.loaded) return;
    started.current = true;
    if (ai.model) void write();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask, ai.loaded, ai.model]);

  const changed = drafts.map((d, i) => {
    const was = draftOf(these[i]);
    return {
      unique_id: d.unique_id,
      description: d.description.trim() !== was.description.trim() ? d.description.trim() : null,
      columns: Object.fromEntries(Object.entries(d.columns).filter(([c, t]) => t.trim() !== (was.columns[c] ?? '').trim()).map(([c, t]) => [c, t.trim()])),
      tests: d.tests.filter((t) => t.on).map(({ kind, column, values, to_model, to_field }) => ({ kind, column, values, to_model, to_field })),
    };
  }).filter((d) => d.description !== null || Object.keys(d.columns).length || d.tests.length);

  const save = async () => {
    setSaving(true); setProblem('');
    try {
      await projectsApi.saveDbtDocs(projectId, { dbt_relative_path: dbtPath, models: changed });
      const tests = changed.reduce((n, d) => n + d.tests.length, 0);
      notify.success(`Saved${changed.length > 1 ? ` for ${changed.length} models` : ''}.${tests ? ` ${tests} ${tests === 1 ? 'test runs' : 'tests run'} the next time.` : ''}`);
      onSaved(); onClose();
    } catch (e: any) {
      setProblem(e?.response?.data?.detail || e?.message || 'It wasn’t saved. Try again.');
    } finally { setSaving(false); }
  };
  const edit = (id: string, next: Partial<Draft>) => setDrafts((now) => now.map((d) => (d.unique_id === id ? { ...d, ...next } : d)));
  const one = these.length === 1;

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o && !saving) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-[60] flex max-h-[90vh] w-[720px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg bg-white shadow-2xl">
          <div className="flex items-start justify-between gap-3 border-b border-gray-200 px-5 py-4">
            <div>
              <Dialog.Title className="text-base font-semibold text-gray-900">{one ? `Describe ${these[0].name}` : `Describe ${these.length} models`}</Dialog.Title>
              <p className="mt-0.5 text-xs text-gray-500">Saved in your dbt project, next to the models.{models.length > AT_ONCE && ` These are the first ${AT_ONCE} of ${models.length}.`}</p>
            </div>
            <Dialog.Close className="rounded p-1 hover:bg-gray-100" aria-label="Close"><X className="h-4 w-4 text-gray-500" /></Dialog.Close>
          </div>
          <div className="flex items-center gap-2 border-b border-gray-100 px-5 py-2.5">
            <button type="button" onClick={write} disabled={writing || saving || !ai.model} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">
              {writing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4 text-violet-600" />} {writing ? 'Reading the SQL…' : 'Fill in the gaps with AI'}
            </button>
            {ai.models.length > 1 && (
              <select aria-label="AI model" value={ai.model} onChange={(e) => ai.setModel(e.target.value)} disabled={writing} className="rounded border border-gray-300 bg-white px-2 py-1.5 text-xs">
                {ai.models.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            )}
            {ai.loaded && !ai.model && <span className="text-xs text-gray-600">Turn on an AI in Settings to have it written for you.</span>}
          </div>
          <div className="flex-1 space-y-6 overflow-y-auto px-5 py-4">
            {drafts.map((d) => (
              <section key={d.unique_id} aria-label={d.name}>
                {!one && <h3 className="mb-1 text-sm font-semibold text-gray-900">{d.name}</h3>}
                <label className="block text-xs text-gray-600">What it is
                  <textarea value={d.description} onChange={(e) => edit(d.unique_id, { description: e.target.value })} rows={2} placeholder="One row per order, with what was paid." className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 text-sm text-gray-900" />
                </label>
                {Object.keys(d.columns).length > 0 && (
                  <div className="mt-2">
                    <p className="text-xs text-gray-600">Columns</p>
                    <div className="mt-1 space-y-1">
                      {Object.entries(d.columns).map(([c, text]) => (
                        <label key={c} className="grid grid-cols-[180px_1fr] items-center gap-2 text-sm">
                          <span className="truncate text-gray-700" title={c}>{c}</span>
                          <input value={text} onChange={(e) => edit(d.unique_id, { columns: { ...d.columns, [c]: e.target.value } })} className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900" />
                        </label>
                      ))}
                    </div>
                  </div>
                )}
                {d.tests.length > 0 && (
                  <div className="mt-3">
                    <p className="text-xs text-gray-600">Tests to add</p>
                    <div className="mt-1 space-y-1">
                      {d.tests.map((t, i) => (
                        <label key={i} className="flex items-start gap-2 text-sm text-gray-800">
                          <input type="checkbox" checked={t.on} onChange={() => edit(d.unique_id, { tests: d.tests.map((x, j) => (j === i ? { ...x, on: !x.on } : x)) })} className="mt-1" />
                          <span>Check that {TEST[t.kind](t)}{t.why && <span className="text-gray-500">: {t.why.replace(/\.$/, '')}</span>}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            ))}
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-gray-200 px-5 py-3">
            <p role="status" className="min-w-0 whitespace-pre-wrap break-words text-xs text-rose-700">{problem}</p>
            <div className="flex flex-shrink-0 gap-2">
              <button type="button" onClick={onClose} disabled={saving} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">Cancel</button>
              <button type="button" onClick={save} disabled={saving || writing || !changed.length} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:bg-accent disabled:opacity-50">
                {saving && <Loader2 className="h-4 w-4 animate-spin" />} Save
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
