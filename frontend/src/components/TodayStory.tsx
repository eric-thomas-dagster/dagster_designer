import { useQueries } from '@tanstack/react-query';
import { ArrowRight, Bot, CalendarClock, Check, CircleAlert, Loader2, Play } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { money } from '@/lib/agentHistory';
import { openAgent } from '@/lib/agentLink';
import { howLong } from '@/lib/lateData';
import { openRun } from '@/lib/runLink';
import { whenNext, type AgentPlace, type Happened } from '@/lib/today';
import { agentsApi, type AgentReceipt } from '@/services/api';
import { SimpleMarkdown } from './SimpleMarkdown';

const ANSWERS = 5;  // Each is read from Dagster by itself.
const ago = (at: number, now: number) => (now - at < 60 ? 'just now' : `${howLong(now - at)} ago`);

/** The last thing it wrote, and who said yes or no to it. */
export function saidLast(receipt: AgentReceipt | null | undefined): { text: string; decided?: string } | null {
  const steps = receipt?.steps ?? [];
  const wrote = [...steps].reverse().find((s) => s.state === 'done' && s.text?.trim());
  const gate = [...steps].reverse().find((s) => s.decided);
  const by = gate?.decided?.by;
  const decided = gate?.decided && `${gate.decided.yes ? 'Approved' : 'Rejected'}${by === 'Dagster Designer' ? ' in Designer' : by ? ` by ${by}` : ''}`;
  return wrote || decided ? { text: wrote?.text?.trim() ?? '', ...(decided && { decided }) } : null;
}

/** What ran lately, each with the last answer of its agent, and what starts next. */
export function TodayStory({ projectId, days, items, agents, waiting, next, now, answers }: {
  projectId: string; days: 1 | 7; items: Happened[]; agents: AgentPlace[]; /** Agents that wait for a yes. */ waiting: string[];
  next: Array<{ name: string; at: number }>; now: number; /** Whether what they said can be read here. */ answers: boolean;
}) {
  const asked = answers ? items.filter((i) => i.agent && !i.going).slice(0, ANSWERS) : [];
  const read = useQueries({ queries: asked.map((i) => ({
    queryKey: ['agent-receipt', projectId, i.runId], staleTime: 60_000,
    queryFn: () => agentsApi.receipt(projectId, i.runId, agents.find((a) => a.id === i.agent)!.saves), refetchInterval: (q: any) => (q.state.data?.ready === false ? 4_000 : false),
  })) });
  const answerOf = (i: Happened) => { const at = asked.indexOf(i); return at < 0 ? null : saidLast(read[at]?.data?.receipt); };
  if (!items.length && !next.length) return null;
  return (
    <>
      {items.length > 0 && (
        <section aria-label="What happened">
          <h3 className="mb-2 text-sm font-semibold text-gray-900">{days === 1 ? 'In the last 24 hours' : 'Nothing ran today. Earlier this week'}</h3>
          <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
            {items.map((i) => {
              const said = answerOf(i), waits = !!i.agent && waiting.includes(i.agent);
              const Icon = i.going ? Loader2 : i.lastFailed ? CircleAlert : i.agent ? Bot : Play;
              return (
                <li key={i.id} className="flex items-start gap-3 px-4 py-3">
                  <span className={`mt-0.5 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md ${i.lastFailed ? 'bg-red-50 text-red-700' : i.going ? 'bg-blue-50 text-blue-700' : 'bg-emerald-50 text-emerald-700'}`}><Icon className={`h-4 w-4 ${i.going ? 'animate-spin' : ''}`} aria-hidden /></span>
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm text-gray-900">
                      <span className="font-medium">{readable(i.name)}</span>{' '}
                      <span className="text-gray-600">
                        {i.going ? 'is running now' : i.lastFailed ? `failed ${ago(i.at, now)}` : waits ? `stopped to ask you, ${ago(i.at, now)}` : `finished ${ago(i.at, now)}`}
                        {i.times > 1 && `, ${i.times} times in all`}{i.failed > 0 && !(i.lastFailed && i.failed === 1) && `, ${i.failed} failed`}{!!i.cost && `. Cost ${money(i.cost)}`}
                      </span>
                      {said?.decided && !waits && <span className="ml-2 inline-flex items-center gap-1 rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-700"><Check className="h-3 w-3" aria-hidden />{said.decided}</span>}
                    </p>
                    {!!said?.text && !waits && <div className="mt-1 max-h-[4.5rem] overflow-hidden break-words text-sm text-gray-700 [mask-image:linear-gradient(black_60%,transparent)]"><SimpleMarkdown text={said.text.slice(0, 600)} /></div>}
                  </div>
                  <button type="button" onClick={() => (i.agent && !i.lastFailed ? openAgent(i.agent) : openRun(i.runId))} className="whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">{i.lastFailed ? 'See what went wrong' : i.agent ? 'See its answer' : 'See the run'}</button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {next.length > 0 && (
        <section aria-label="What comes next">
          <h3 className="mb-2 text-sm font-semibold text-gray-900">Coming up</h3>
          <ul className="flex flex-wrap gap-2">
            {next.slice(0, 4).map((n) => <li key={n.name} className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"><CalendarClock className="h-4 w-4 text-gray-400" aria-hidden />{n.name}<ArrowRight className="h-3 w-3 text-gray-300" aria-hidden /><span className="text-gray-600">{whenNext(n.at, now)}</span></li>)}
          </ul>
        </section>
      )}
    </>
  );
}
