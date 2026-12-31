import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2, Search } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi } from '@/services/api';

const said = (e: any): string => { const d = e?.response?.data?.detail; return typeof d === 'string' ? d : friendlyError(e?.message ?? String(e)).summary; };
const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50';
/** Longer than a run on Dagster+ takes to start and look. */
const PATIENCE = 10 * 60_000;

/** Asks a knowledge base on Dagster+: a short run there looks it up, with the same search its agents use. */
export function AskDeployedKnowledge({ projectId, asset, location, canAsk }: { projectId: string; asset: string; location: string; canAsk: boolean }) {
  const [text, setText] = useState('');
  const draft = useMutation({ mutationFn: () => agentsApi.draftKnowledgeAsk(projectId, location, asset), onSuccess: () => { window.dispatchEvent(new CustomEvent('designer:open-drafts')); } });
  const ask = useMutation({ mutationFn: async (question: string) => ({ question, since: Date.now(), ...(await agentsApi.askKnowledge(projectId, location, asset, question)) }) });
  const run = ask.data;
  const found = useQuery({
    queryKey: ['deployed-knowledge-answer', projectId, run?.run_id], queryFn: () => agentsApi.knowledgeAnswer(projectId, location, asset, run!.question, run!.run_id),
    enabled: !!run, retry: 2, staleTime: Infinity,
    refetchInterval: (q) => (q.state.data?.status === 'looking' && Date.now() - run!.since < PATIENCE ? 3_000 : false),
  });
  if (!canAsk) return (
    <div className="mt-3 rounded-md bg-gray-50 px-3 py-2 text-gray-700">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto min-w-0 flex-1">Want to ask it something from here? It needs one more step in this project. What you ask and what it finds are kept in Dagster.</p>
        <button type="button" disabled={draft.isPending} onClick={() => draft.mutate()} className={BUTTON}>{draft.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Let me ask it</button>
      </div>
      {draft.error && <p role="alert" className="mt-1 text-xs text-red-700">{said(draft.error)}</p>}
    </div>
  );
  const late = found.data?.status === 'looking' && Date.now() - run!.since >= PATIENCE;
  const busy = ask.isPending || (!!run && !late && !found.error && (!found.data || found.data.status === 'looking'));
  const problem = ask.error ? said(ask.error) : !run || ask.isPending ? null : found.error ? said(found.error) : found.data?.status === 'failed' ? found.data.problem : late ? 'It is taking very long. Look at its run in Dagster+.' : null;
  const passages = !busy && !problem ? found.data?.passages : undefined;
  return (
    <div className="mt-3">
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (text.trim() && !busy) ask.mutate(text.trim()); }}>
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={300} aria-label={`Ask ${readable(asset)}`} placeholder="Ask something, to see what an agent would find" className="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm" />
        <button type="submit" disabled={!text.trim() || busy} className={BUTTON}>{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />} Look</button>
      </form>
      {busy && <p role="status" className="mt-2 text-xs text-gray-500">A short run on Dagster+ is looking. That can take a minute or two.</p>}
      {problem && <p role="alert" className="mt-2 break-words text-red-700">{problem}</p>}
      {passages && (passages.length
        ? <><p className="mt-2 text-xs text-gray-500">What it found for “{run!.question}”</p><ol className="mt-1 divide-y divide-gray-100 rounded-md border border-gray-200">{passages.map((p, i) => <li key={i} className="px-3 py-2 text-xs"><p className="truncate text-gray-500">{p.source}</p><p className="line-clamp-3 break-words text-gray-900">{p.text}</p></li>)}</ol></>
        : <p className="mt-2 text-gray-600">Nothing in it is close to that.</p>)}
    </div>
  );
}
