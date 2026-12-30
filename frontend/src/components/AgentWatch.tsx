import { SimpleMarkdown } from './SimpleMarkdown';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Loader2, Sparkles, X } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { readable, stepsOf } from '@/lib/agentFlow';
import { isTrying, outcomeOf } from '@/lib/agentTry';
import { agentsApi } from '@/services/api';
import { TryMark } from './AgentTry';
import { FlowPicture } from './FlowPicture';

/** Sent by LiveRefreshHost while a connected AI builds or tries an agent. */
export const AGENT_EVENT = 'designer:agent';
interface Seen { projectId: string; name: string; state: 'building' | 'added' | 'failed' | 'trying'; attributes: Record<string, any>; job?: string }

/** Follow along: the picture of the agent that Claude (or another connected AI) is building, over whatever page is open. */
export function AgentWatch({ onOpen }: { onOpen: () => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id);
  const [seen, setSeen] = useState<Seen | null>(null);
  useEffect(() => {
    const listen = (e: Event) => setSeen((e as CustomEvent<Seen>).detail);
    window.addEventListener(AGENT_EVENT, listen);
    return () => window.removeEventListener(AGENT_EVENT, listen);
  }, []);
  const { data: tried } = useQuery({
    queryKey: ['agent-try', seen?.job], queryFn: () => agentsApi.tryStatus(seen!.job!), enabled: !!seen?.job, retry: 1, refetchIntervalInBackground: true,
    refetchInterval: (q) => (q.state.data && !isTrying(q.state.data) ? false : 700),
  });
  const working = seen?.state === 'building' || (seen?.state === 'trying' && (!tried || isTrying(tried)));
  // Finished and nothing new: out of the way. What went wrong stays until it's closed.
  const settled = !!seen && !working && seen.state !== 'failed' && tried?.state !== 'failed';
  useEffect(() => {
    if (!settled) return;
    const t = setTimeout(() => setSeen(null), 45_000);
    return () => clearTimeout(t);
  }, [settled, seen]);
  if (!seen || seen.projectId !== projectId) return null;

  const name = readable(seen.name);
  const title = seen.state === 'building' ? `Your AI is building “${name}”` : seen.state === 'added' ? `“${name}” is in your project` : seen.state === 'failed' ? `“${name}” didn’t load, so it wasn’t saved`
    : !tried || isTrying(tried) ? `Trying “${name}” on an example` : tried.state === 'done' ? `“${name}” worked on that example` : `“${name}” stopped on that example`;
  const steps = stepsOf(seen.attributes);
  const latest = [...steps].reverse().find((s) => tried?.steps[s.id] && tried.steps[s.id].state !== 'skipped');
  const answer = latest && tried!.steps[latest.id];
  return (
    <section aria-label="What your AI is building" className="fixed bottom-6 left-1/2 z-40 flex max-h-[60vh] w-[min(60rem,calc(100vw-3rem))] -translate-x-1/2 flex-col rounded-xl border border-violet-200 bg-white shadow-2xl">
      <header className="flex items-center gap-2 border-b border-gray-100 px-4 py-2.5">
        {working ? <Loader2 className="h-4 w-4 flex-shrink-0 animate-spin text-violet-600" /> : seen.state === 'failed' || tried?.state === 'failed' ? <Sparkles className="h-4 w-4 flex-shrink-0 text-amber-600" /> : <Check className="h-4 w-4 flex-shrink-0 text-emerald-600" />}
        <h2 role="status" className="min-w-0 flex-1 truncate text-sm font-semibold text-gray-900">{title}</h2>
        {seen.state !== 'building' && seen.state !== 'failed' && <button type="button" onClick={() => { setSeen(null); onOpen(); }} className="whitespace-nowrap rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">Open it</button>}
        <button type="button" aria-label="Close" onClick={() => setSeen(null)} className="p-1 text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>
      </header>
      <div className="min-h-0 overflow-y-auto p-4">
        <FlowPicture key={seen.name} attributes={seen.attributes} open={null} drawn tried={tried?.steps} />
        {answer?.text && (
          <div className="mt-3 text-sm">
            <p className="flex items-center gap-1.5 text-xs text-gray-500"><TryMark state={answer.state} /><b className="font-medium text-gray-900">{readable(latest!.id)}</b> {outcomeOf(answer)}</p>
            <div className="mt-1 max-h-28 overflow-y-auto break-words"><SimpleMarkdown large text={answer.text} /></div>
          </div>
        )}
        {tried?.error && <p className="mt-2 break-words text-xs text-red-700">{tried.error}</p>}
      </div>
    </section>
  );
}
