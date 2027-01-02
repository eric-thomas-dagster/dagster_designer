import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Loader2, Play, Plus, Sparkles, X } from 'lucide-react';
import { ago } from '@/lib/catalog';
import { friendlyError } from '@/lib/friendlyError';
import { allFound, EMPTY, LOOK_IN, PASS, problemOf, toGolden, toRow, type Row } from '@/lib/knowledgeChecks';
import { agentsApi, type KnowledgeAsks, type KnowledgeCheckRun } from '@/services/api';
import { AiProblem, noAiYet } from './NeedsAi';

const said = (e: any): string => { const d = e?.response?.data?.detail; return typeof d === 'string' ? d : friendlyError(e?.message ?? String(e)).summary; };
const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const INPUT = 'w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm';
const percent = (n: number) => `${Math.round(n * 100)}%`;

/** How the last one went, in a sentence. */
export function outcome(run: KnowledgeCheckRun): string {
  const all = run.results ?? [], good = all.filter(allFound).length;
  if (!all.length) return `It found ${percent(run.score)} of what it should`;
  if (good === all.length) return all.length === 1 ? 'It found what it should for the one question' : `It found what it should for all ${all.length} questions`;
  return good ? `It found what it should for ${good} of ${all.length} questions` : all.length === 1 ? 'It didn’t find what it should' : `It didn’t find what it should for any of the ${all.length} questions`;
}

/** Whether a knowledge base finds the right things: questions, what each needs, and how that goes over time. All of it is an asset of the project. */
export function KnowledgeChecks({ projectId, asset, location, asks, load, onSave, onRun, saves = 'Save', canSuggest = true }: {
  projectId: string; asset: string; location?: string;
  /** What it is asked, when that is known already. `load` gets it when somebody wants to change it. */
  asks?: KnowledgeAsks | null; load?: () => Promise<KnowledgeAsks | null>;
  onSave: (asks: KnowledgeAsks) => Promise<unknown>;
  /** Runs it. It may answer before the run is over. */
  onRun: (checks: string) => Promise<unknown>;
  saves?: string; canSuggest?: boolean;
}) {
  const client = useQueryClient();
  const [editing, setEditing] = useState<KnowledgeAsks | null>(null);
  const [all, setAll] = useState(false);
  const key = ['knowledge-checks', projectId, location, asset];
  const { data, error } = useQuery({
    queryKey: key, queryFn: ({ signal }) => agentsApi.knowledgeChecks(projectId, asset, location, signal), staleTime: 15_000, retry: false,
    // Dagster takes a moment to know one that was just added.
    refetchInterval: (q) => (q.state.data && (!q.state.data.ready || q.state.data.running || (!!asks && !q.state.data.asset)) ? 3_000 : false),
  });
  const fresh = () => client.invalidateQueries({ queryKey: key });
  const open = useMutation({ mutationFn: async () => asks ?? (data?.asset ? await load?.() : null) ?? { golden_set: [] }, onSuccess: setEditing });
  const run = useMutation({ mutationFn: (checks: string) => onRun(checks), onSettled: fresh });
  const last = data?.runs[0];
  const has = !!data?.asset || !!asks;
  if (editing) return <Editor projectId={projectId} asset={asset} from={editing} saves={saves} canSuggest={canSuggest} onSave={async (a) => { await onSave(a); await fresh(); setEditing(null); }} onClose={() => setEditing(null)} />;
  if (!has) return data?.ready ? (
    <p className="mt-3 flex flex-wrap items-center gap-2 rounded-md bg-gray-50 px-3 py-2 text-gray-700">
      <span className="mr-auto">Does it find the right things? Ask it a few questions, and see each time it changes.</span>
      <button type="button" onClick={() => open.mutate()} className={BUTTON}>Check it</button>
    </p>
  ) : null;
  const busy = run.isPending || !!data?.running;
  const bad = (last?.results ?? []).filter((r) => !allFound(r));
  const shown = all ? last?.results ?? [] : bad;
  return (
    <section aria-label="Does it find the right things?" className="mt-3 rounded-md border border-gray-200 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto min-w-0">{last
          ? <><span className={`mr-2 rounded-full px-2 py-0.5 text-xs font-medium ${last.passed ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>{last.passed ? 'Good enough' : 'Not good enough'}, {percent(last.score)}</span>{outcome(last)}, {ago(last.at)}.</>
          : data?.ready && data.asset ? 'Its questions were not asked yet.' : 'Dagster is reading its questions…'}</p>
        <button type="button" disabled={busy || !data?.asset} onClick={() => run.mutate(data!.asset!)} className={BUTTON}>{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} {busy ? 'Asking…' : last ? 'Ask again' : 'Ask them'}</button>
        <button type="button" disabled={open.isPending} onClick={() => open.mutate()} className={BUTTON}>{open.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Change the questions</button>
      </div>
      {(run.error || open.error || error) && <p role="alert" className="mt-1 text-xs text-red-700">{said(run.error || open.error || error)}</p>}
      {!busy && data?.failed && <p role="alert" className="mt-1 text-xs text-red-700">The last time it broke off before the end, so this is from before that.</p>}
      {last && !busy && !!data?.built && data.built > last.at && <p className="mt-1 text-xs text-amber-800">It was built again after that. Ask again to see whether it got better.</p>}
      {(data?.runs.length ?? 0) > 1 && (
        <ol aria-label="How it went before, oldest first" className="mt-2 flex h-8 items-end gap-1">{[...data!.runs].reverse().map((r) => {
          const says = `${percent(r.score)}, ${r.passed ? 'good enough' : 'not good enough'}, ${new Date(r.at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
          return <li key={r.run_id + r.at} title={says} aria-label={says} style={{ height: `${Math.max(8, r.score * 100)}%` }} className={`w-2 rounded-sm ${r.passed ? 'bg-emerald-400' : 'bg-red-400'}`} />;
        })}</ol>
      )}
      {shown.length > 0 && (
        <ul className="mt-2 divide-y divide-gray-100">{shown.map((r, i) => (
          <li key={i} className="flex gap-2 py-2">
            {allFound(r) ? <Check className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-600" aria-label="Found" /> : <X className="mt-0.5 h-4 w-4 flex-shrink-0 text-red-600" aria-label="Not found" />}
            <div className="min-w-0 text-xs">
              <p className="break-words text-sm text-gray-900">{r.question}</p>
              <p className="mt-0.5 flex flex-wrap gap-1">
                {r.found.map((w) => <span key={w} className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-800"><span className="sr-only">Found: </span>{w}</span>)}
                {r.missing.map((w) => <span key={w} className="rounded bg-red-50 px-1.5 py-0.5 text-red-800">{w} is missing</span>)}
              </p>
              {r.hit !== null && <p className="mt-0.5 text-gray-600">{r.hit ? (r.rank === 1 ? 'The right page came first.' : `The right page came as number ${r.rank}.`) : 'The right page didn’t come up.'}</p>}
              {!allFound(r) && <p className="mt-0.5 break-words text-gray-500">{r.pages.length ? `It found: ${[...new Set(r.pages.filter(Boolean))].join(', ')}` : 'It found nothing.'}</p>}
            </div>
          </li>
        ))}</ul>
      )}
      {!!last?.results?.length && bad.length < last.results.length && <button type="button" onClick={() => setAll(!all)} className="mt-1 text-xs text-primary hover:underline">{all ? (bad.length ? 'Only what went wrong' : 'Hide the questions') : 'Show all questions'}</button>}
    </section>
  );
}

function Editor({ projectId, asset, from, saves, canSuggest, onSave, onClose }: {
  projectId: string; asset: string; from: KnowledgeAsks; saves: string; canSuggest: boolean; onSave: (asks: KnowledgeAsks) => Promise<void>; onClose: () => void;
}) {
  const [rows, setRows] = useState<Row[]>(from.golden_set.length ? from.golden_set.map(toRow) : [EMPTY]);
  const [pass, setPass] = useState(from.min_score ?? PASS);
  const [k, setK] = useState(from.k ?? LOOK_IN);
  const [tried, setTried] = useState(false);
  const problem = problemOf(rows);
  const set = (i: number, change: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...change } : r)));
  const save = useMutation({ mutationFn: () => onSave({ golden_set: toGolden(rows, from.golden_set), k, min_score: pass }) });
  const suggest = useMutation({
    mutationFn: () => agentsApi.suggestKnowledgeChecks(projectId, asset),
    onSuccess: (found) => setRows((now) => [...now.filter((r) => r.question.trim() || r.words.trim()), ...found.map(toRow).filter((f) => !now.some((r) => r.question.trim() === f.question))]),
  });
  const passes = [...new Set([0.5, 0.6, 0.7, 0.8, 0.9, 1, pass])].sort((a, b) => a - b);
  return (
    <form aria-label="Questions to check it with" className="mt-3 space-y-3 rounded-md border border-gray-200 p-3" onSubmit={(e) => { e.preventDefault(); setTried(true); if (!problem) save.mutate(); }}>
      <div className="flex flex-wrap items-start gap-2">
        <p className="mr-auto min-w-0 flex-1 text-gray-700">Ask what people would ask, and say which words have to be in what it finds.</p>
        {canSuggest && <button type="button" disabled={suggest.isPending} onClick={() => suggest.mutate()} className={BUTTON}>{suggest.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />} {suggest.isPending ? 'Reading it…' : 'Suggest questions'}</button>}
      </div>
      {noAiYet(suggest.error) ? <AiProblem error={suggest.error} again={() => suggest.mutate()} /> : suggest.error && <p role="alert" className="text-xs text-red-700">{said(suggest.error)}</p>}
      <ol className="space-y-3">{rows.map((r, i) => (
        <li key={i} className="flex gap-2">
          <div className="grid min-w-0 flex-1 gap-1.5 sm:grid-cols-2">
            <input value={r.question} onChange={(e) => set(i, { question: e.target.value })} aria-label={`Question ${i + 1}`} placeholder="How long can I return something?" className={`${INPUT} sm:col-span-2`} />
            <input value={r.words} onChange={(e) => set(i, { words: e.target.value })} aria-label={`Words for question ${i + 1}`} placeholder="Words it needs, such as: 30 days, receipt" className={INPUT} />
            <input value={r.pages} onChange={(e) => set(i, { pages: e.target.value })} aria-label={`Page for question ${i + 1}`} placeholder="Part of the page’s name (optional)" className={INPUT} />
          </div>
          <button type="button" onClick={() => setRows(rows.length > 1 ? rows.filter((_, j) => j !== i) : [EMPTY])} aria-label={`Remove question ${i + 1}`} className="self-start p-1.5 text-gray-400 hover:text-gray-700"><X className="h-4 w-4" /></button>
        </li>
      ))}</ol>
      <button type="button" onClick={() => setRows([...rows, EMPTY])} className={BUTTON}><Plus className="h-3.5 w-3.5" /> Another question</button>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-700">
        <label className="flex items-center gap-1.5">Good enough when it finds
          <select value={pass} onChange={(e) => setPass(Number(e.target.value))} className="rounded-md border border-gray-300 px-1.5 py-1">{passes.map((p) => <option key={p} value={p}>{percent(p)}</option>)}</select> of the words</label>
        <label className="flex items-center gap-1.5">Look in the
          <input type="number" min={1} max={50} value={k} onChange={(e) => setK(Math.min(50, Math.max(1, Math.round(Number(e.target.value)) || 1)))} className="w-14 rounded-md border border-gray-300 px-1.5 py-1" /> closest passages</label>
      </div>
      {tried && problem && <p role="alert" className="text-xs text-red-700">{problem}</p>}
      {save.error && <p role="alert" className="text-xs text-red-700">{said(save.error)}</p>}
      <div className="flex gap-2">
        <button type="submit" disabled={save.isPending} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50">{save.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{saves}</button>
        <button type="button" disabled={save.isPending} onClick={onClose} className={BUTTON}>Cancel</button>
      </div>
    </form>
  );
}
