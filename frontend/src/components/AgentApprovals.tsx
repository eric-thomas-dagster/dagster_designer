import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Hand, Loader2 } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { needDagster } from '@/lib/dagsterUp';
import { ASSETS_RAN_EVENT } from '@/lib/runResult';
import { agentsApi, type Approval } from '@/services/api';
import { notify } from './Notifications';
import { SimpleMarkdown } from './SimpleMarkdown';

/** The summary is often the start of the answer, cut off as "… [+135 chars]": then the answer alone is enough. */
export const sameText = (summary: string, preview?: string | null) => !!preview && preview.trim().startsWith(summary.replace(/(…|\.\.\.)\s*\[\+\d+ chars\]\s*$/, '').trim());

/** What the project's agents wait for a person to say yes or no to. Nothing when there is nothing. */
export function AgentApprovals({ projectId }: { projectId: string }) {
  const { data } = useQuery({ queryKey: ['agent-approvals', projectId], queryFn: () => agentsApi.approvals(projectId), refetchInterval: 15_000 });
  if (!data?.approvals.length && !data?.problems?.length) return null;
  return (
    <section aria-label="Waiting for you">
      <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-gray-900"><Hand className="h-4 w-4 text-amber-600" /> Waiting for you</h3>
      <ul className="space-y-3">{data.approvals.map((a) => <Asked key={`${a.component}:${a.step}:${a.key}:${a.fingerprint}`} projectId={projectId} asked={a} short />)}</ul>
      {data.problems?.map((p) => <p key={p.agent + p.text} className="mt-2 text-sm text-gray-600"><b className="font-medium text-gray-900">{readable(p.agent)}</b> may be waiting for an answer. {p.text}</p>)}
    </section>
  );
}

const useAsked = (projectId: string) => useQuery({ queryKey: ['agent-approvals', projectId], queryFn: () => agentsApi.approvals(projectId), refetchInterval: 15_000 });
const askedAt = (all: Approval[] | undefined, assetKey: string) => {
  const last = assetKey.split('/').pop();
  return all?.filter((a) => last === a.step || last === `${a.agent}_${a.step}`) ?? [];
};

/** On a step's box: it ran, so it looks finished, but somebody has to answer first. */
export function WaitsForYou({ projectId, assetKey }: { projectId: string; assetKey: string }) {
  const { data } = useAsked(projectId);
  if (!askedAt(data?.approvals, assetKey).length) return null;
  return <div className="inline-flex items-center gap-0.5 rounded border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800" title="Select this step to say yes or no"><Hand className="h-2.5 w-2.5" /> Waiting for you</div>;
}

/** The same question where the step's result is: there is none yet, or only the one from last time. */
export function AskedHere({ projectId, assetKey, otherwise }: { projectId: string; assetKey: string; otherwise: React.ReactNode }) {
  const { data, isLoading, refetch } = useAsked(projectId);
  const [answered, setAnswered] = useState<{ asked: Approval; yes: boolean } | null>(null);
  useEffect(() => {
    // It carried on, or ran again: what it said before is over.
    const onRan = () => { setAnswered(null); void refetch(); };
    window.addEventListener(ASSETS_RAN_EVENT, onRan);
    return () => window.removeEventListener(ASSETS_RAN_EVENT, onRan);
  }, [refetch]);
  const asked = askedAt(data?.approvals, assetKey);
  if (isLoading) return <>{otherwise}</>;
  if (!asked.length && answered && !answered.yes) return <p className="px-4 py-8 text-center text-xs text-gray-600">You said no, so "{readable(answered.asked.agent)}" stopped here.</p>;
  if (!asked.length && answered?.asked.resumes) return <p className="flex items-center justify-center gap-2 px-4 py-8 text-xs text-gray-600"><Loader2 className="h-4 w-4 animate-spin" /> You answered. "{readable(answered.asked.agent)}" carries on by itself, which can take a minute or two.</p>;
  if (!asked.length) return <>{otherwise}</>;
  return <ul aria-label="Waiting for you" className="space-y-3 p-3">{asked.map((a) => <Asked key={`${a.component}:${a.step}:${a.key}:${a.fingerprint}`} projectId={projectId} asked={a} onAnswered={(yes) => setAnswered({ asked: a, yes })} />)}</ul>;
}

function Asked({ projectId, asked, short = false, onAnswered }: { projectId: string; asked: Approval; /** Shows the start of a long answer, and the rest on a click. */ short?: boolean; onAnswered?: (yes: boolean) => void }) {
  const refresh = useQueryClient();
  const [why, setWhy] = useState('');
  const [sending, setSending] = useState(false);
  const [all, setAll] = useState(false);
  const cut = short && !all && !!asked.preview && (asked.preview.length > 400 || asked.preview.split('\n').length > 5);
  const answer = async (yes: boolean) => {
    setSending(true);
    try {
      await agentsApi.decide(projectId, asked, yes, why.trim());
      onAnswered?.(yes);
      notify.over(`${readable(asked.agent)} waits for your yes or no.`);
      // It carries on by itself only while Dagster runs, so make sure that it does.
      if (asked.resumes && !asked.cloud) void needDagster(projectId);
      notify.success(asked.cloud && asked.resumes ? `${yes ? 'Approved' : 'Rejected'}. "${readable(asked.agent)}" carries on within a few minutes, wherever it runs.` : asked.resumes ? `${yes ? 'Approved' : 'Rejected'}. "${readable(asked.agent)}" carries on within a minute or so.` : `${yes ? 'Approved' : 'Rejected'}.`);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail ?? String(e?.message ?? e));
    } finally {
      setSending(false);
      void refresh.invalidateQueries({ queryKey: ['agent-approvals', projectId] });
    }
  };
  return (
    <li className="rounded-lg border border-amber-200 bg-white p-4">
      <p className="text-sm font-medium text-gray-900">{readable(asked.agent)}: {readable(asked.step)}</p>
      {asked.again && <p className="mt-1 text-sm text-amber-800">You already approved this, but the agent couldn't carry on. See what went wrong under Runs, then approve it again to retry.</p>}
      {asked.summary && !sameText(asked.summary, asked.preview) && <p className="mt-1 whitespace-pre-wrap break-words text-sm text-gray-700">{asked.summary}</p>}
      {asked.preview && <div className={`mt-2 break-words rounded-md ${cut ? 'max-h-28 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]' : short ? '' : 'max-h-56 overflow-y-auto'} border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-800`}><SimpleMarkdown text={asked.preview.replace(/([^\n])\n(?!\n)/g, '$1  \n')} /></div>}
      {(cut || (short && all)) && <button type="button" onClick={() => setAll(!all)} className="mt-1 text-xs font-medium text-primary hover:underline">{all ? 'Show less' : 'Read all of it'}</button>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input aria-label="Why (optional)" placeholder="Why (optional)" value={why} disabled={sending} onChange={(e) => setWhy(e.target.value)} className="min-w-[12rem] flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        {sending && <Loader2 className="h-4 w-4 animate-spin text-gray-400" />}
        <button type="button" disabled={sending} onClick={() => void answer(false)} className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">Reject</button>
        <button type="button" disabled={sending} onClick={() => void answer(true)} className="rounded-md bg-emerald-600 px-3 py-1.5 text-sm text-white hover:bg-emerald-700 disabled:opacity-50">Approve</button>
      </div>
    </li>
  );
}
