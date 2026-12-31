import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, Loader2, X } from 'lucide-react';
import { readable, stepLabel } from '@/lib/agentFlow';
import { howLong, money } from '@/lib/agentHistory';
import { answerOf, callName } from '@/lib/agentReceipts';
import { friendlyError } from '@/lib/friendlyError';
import { openRun } from '@/lib/runLink';
import { agentsApi, knowledgeApi, type AgentReceipt as Receipt, type ReceiptCall, type ReceiptStep } from '@/services/api';
import { AnswerText } from './AgentAnswerView';
import { MadeFiles } from './MadeFiles';
import { RateAnswer, useRatings } from './RateAnswer';

const PART = 'text-xs font-semibold uppercase tracking-wide text-gray-500';
const when = (at: number) => new Date(at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** One run of an agent, to read from top to bottom: what went in, what it answered, how it got there and what it cost. */
export function AgentReceipt({ projectId, name, runId, assets, inputTag, given, more, onClose }: {
  projectId: string;
  name: string;
  runId: string;
  /** What the agent saves. The first one stands for the agent. */
  assets: string[];
  inputTag?: string;
  /** What it works on when nothing was typed for it. */
  given?: string | null;
  /** Further things to do with it. */
  more?: (receipt: Receipt) => ReactNode;
  onClose: () => void;
}) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['agent-receipt', projectId, runId, assets], queryFn: () => agentsApi.receipt(projectId, runId, assets, inputTag), retry: false, staleTime: 60_000,
    refetchInterval: (q) => (q.state.data?.ready === false ? 4_000 : false),
  });
  const ratings = useRatings(projectId);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  const r = data?.receipt;
  const last = r ? answerOf(r.steps) : null;
  // The day of the run, and not the name that stands for it.
  const input = (r?.input || given)?.split('{partition_key}').join(r?.partition || '{partition_key}');
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={`Receipt of ${name}`} className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-200 px-5 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold text-gray-900">{name}</h2>
            <p className="text-sm text-gray-600">{r ? [r.at && when(r.at), r.partition && `for ${r.partition}`, `started by ${r.started_by.replace(/, after run .*/, '')}`].filter(Boolean).join(' · ') : 'Receipt'}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4 text-sm text-gray-800">
          {(isLoading || data?.ready === false) && <p role="status" className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> {data?.ready === false ? 'Dagster is still starting…' : 'Getting the receipt…'}</p>}
          {error && <p role="alert" className="text-red-700">{friendlyError((error as any)?.response?.data?.detail ?? (error as Error).message).summary}</p>}
          {r && (
            <>
              <section><h3 className={PART}>What went in</h3>
                {input ? <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-gray-50 px-3 py-2">{input}</p> : <p className="mt-1 text-gray-600">What went in wasn’t kept with this run.</p>}
              </section>
              {last && (
                <section aria-label="What it answered"><h3 className={PART}>What it answered</h3>
                  <div className="mt-1 rounded-md border border-gray-200"><AnswerText text={last.text ?? ''} cut={last.cut} /></div>
                  {!!r.files?.length && <div className="mt-2"><MadeFiles files={r.files} at={(f) => agentsApi.runFile(projectId, runId, f.id)} /></div>}
                </section>
              )}
              <section><h3 className={PART}>What it did</h3>
                {r.steps.length ? <ol className="mt-1 divide-y divide-gray-100 rounded-md border border-gray-200">{r.steps.map((s) => <Did key={s.asset} step={s} last={s === last} />)}</ol>
                  : <p className="mt-1 text-gray-600">{r.status === 'SUCCESS' ? 'It saved nothing in this run.' : 'It stopped before it saved anything.'}</p>}
              </section>
              {r.lookups.length > 0 && <details><summary className="cursor-pointer select-none text-primary hover:underline">What it looked up in {[...new Set(r.lookups.map((l) => readable(l.knowledge)))].join(', ')}</summary><LookedUp projectId={projectId} lookups={r.lookups} /></details>}
              <dl className="flex flex-wrap gap-x-8 gap-y-2 border-t border-dashed border-gray-300 pt-3">
                {[['Cost', r.steps.length && r.steps.every((s) => s.plan || !s.cost) && r.steps.some((s) => s.plan) ? 'Nothing extra, on your plan' : r.cost === null ? 'Not known' : `${money(r.cost)}${r.cost_known ? '' : ' or more'}`],
                  ['Time', r.seconds === null ? 'Not known' : howLong(r.seconds)], ...(r.tokens ? [['Tokens', r.tokens.toLocaleString()]] : [])].map(([k, v]) => <div key={k}><dt className="text-xs text-gray-500">{k}</dt><dd className="tabular-nums text-gray-900">{v}</dd></div>)}
              </dl>
            </>
          )}
        </div>
        {r && (
          <div className="flex flex-wrap items-start justify-between gap-3 border-t border-gray-200 px-5 py-3">
            {assets[0] && r.steps.length > 0 ? <div className="min-w-0 flex-1"><RateAnswer projectId={projectId} runId={runId} asset={assets[0]} version={r.version} rating={(ratings ? ratings[assets[0]]?.[runId] : r.rating) ?? null} /></div> : <span />}
            <div className="flex flex-wrap items-center gap-2">{more?.({ ...r, rating: (ratings ? ratings[assets[0]]?.[runId] : r.rating) ?? null })}<button type="button" onClick={() => { onClose(); openRun(runId); }} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">See the run</button></div>
          </div>
        )}
      </div>
    </div>, document.body);
}

function Did({ step: s, last }: { step: ReceiptStep; last: boolean }) {
  const facts = [s.model?.split('/').pop(), s.seconds !== undefined && howLong(s.seconds), s.plan ? 'on your plan' : s.cost ? money(s.cost) : null].filter(Boolean).join(' · ');
  const failed = (s.calls ?? []).filter((c) => c.error).length;
  return (
    <li className="px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium text-gray-900">{readable(s.id)} <span className="font-normal text-gray-500">{s.op ? stepLabel(s.op) : ''}</span></span>
        <span className="text-xs tabular-nums text-gray-500">{s.state === 'skipped' ? 'Not needed this time' : facts}</span>
      </div>
      {s.decided && <p className={`mt-1 ${s.decided.yes ? 'text-emerald-800' : 'text-red-800'}`}>{s.decided.yes ? 'Approved' : 'Rejected'}{s.decided.by ? ` in ${s.decided.by}` : ''}{s.decided.why ? `: ${s.decided.why}` : ''}</p>}
      {s.picked && !s.decided && <p className="mt-1 text-gray-600">Chose: {readable(s.picked)}</p>}
      {!!s.calls?.length && (
        <details className="mt-1">
          <summary className="cursor-pointer text-primary hover:underline">Used its tools {s.calls.length + (s.more_calls ?? 0)} {s.calls.length + (s.more_calls ?? 0) === 1 ? 'time' : 'times'}{failed > 0 && <span className="text-red-700"> ({failed} didn’t work)</span>}</summary>
          <ul className="mt-1 space-y-1.5">{s.calls.map((c, i) => <Used key={i} call={c} />)}{!!s.more_calls && <li className="text-xs text-gray-500">and {s.more_calls} more</li>}</ul>
        </details>
      )}
      {s.text && !last && !s.decided && (
        <details className="mt-1"><summary className="cursor-pointer text-primary hover:underline">What it said</summary><div className="mt-1 max-h-72 overflow-y-auto rounded-md bg-gray-50"><AnswerText text={s.text} cut={s.cut} /></div></details>
      )}
    </li>
  );
}

function Used({ call: c }: { call: ReceiptCall }) {
  return (
    <li className="rounded bg-gray-50 px-2.5 py-1.5 text-xs">
      <p className="break-words"><b className="font-medium text-gray-900">{callName(c.tool)}</b>{c.asked && <span className="text-gray-700">: {c.asked}</span>}</p>
      {c.error && <p className="mt-0.5 break-words text-red-700">{c.error}</p>}
      {c.gave && <details className="mt-0.5"><summary className="cursor-pointer text-gray-500 hover:underline">What it got back</summary><p className="mt-0.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-gray-700">{c.gave}{c.more && '…'}</p></details>}
    </li>
  );
}

function LookedUp({ projectId, lookups }: { projectId: string; lookups: Receipt['lookups'] }) {
  const each = new Map<string, string[]>();
  for (const l of lookups) each.set(l.knowledge, [...new Set([...(each.get(l.knowledge) ?? []), ...l.passages])]);
  return <div className="mt-1 space-y-2">{[...each].map(([knowledge, ids]) => <Passages key={knowledge} projectId={projectId} knowledge={knowledge} ids={ids} />)}</div>;
}

/** The passages of a knowledge base with these ids, to read. */
export function Passages({ projectId, knowledge, ids, say }: { projectId: string; knowledge: string; ids: string[]; /** Next to each one. */ say?: (id: string) => ReactNode }) {
  const { data, isLoading } = useQuery({ queryKey: ['knowledge-passages', projectId, knowledge], queryFn: () => knowledgeApi.read(projectId, knowledge, 'passages'), staleTime: 60_000, retry: false });
  const none = !isLoading && !data?.passages?.length;
  const by = new Map((data?.passages ?? []).map((p) => [p.id, p]));
  return (
    <div className="rounded-md border border-gray-200">
      <p className="flex items-center gap-1.5 border-b border-gray-100 px-3 py-1.5 font-medium text-gray-900"><BookOpen className="h-3.5 w-3.5 text-violet-600" /> {readable(knowledge)} <span className="font-normal text-gray-500">{ids.length} {ids.length === 1 ? 'passage' : 'passages'}</span>{isLoading && <Loader2 className="h-3 w-3 animate-spin text-gray-400" />}</p>
      {none && <p className="border-b border-gray-100 px-3 py-1.5 text-xs text-gray-500">Only their names are known here, not what they say.</p>}
      <ul className="max-h-72 divide-y divide-gray-100 overflow-y-auto">
        {ids.map((id) => {
          const p = by.get(id);
          return <li key={id} className="px-3 py-2 text-xs"><p className="flex justify-between gap-2 text-gray-500"><span className="min-w-0 truncate">{p?.title ?? id}</span>{say?.(id)}</p>{p ? <details><summary className="line-clamp-2 cursor-pointer break-words text-gray-800">{p.text.replace(/\s+/g, ' ').trim()}</summary><p className="mt-1 whitespace-pre-wrap break-words rounded bg-gray-50 p-2 text-gray-800">{p.text}</p></details> : !isLoading && !none && <p className="text-gray-500">This passage isn’t in it any more, or can’t be shown here.</p>}</li>;
        })}
      </ul>
    </div>
  );
}
