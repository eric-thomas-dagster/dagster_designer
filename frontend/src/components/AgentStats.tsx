import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, CheckCircle2, Clock, Coins, Loader2, Play, ThumbsUp, TrendingUp } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { DAYS, howLong, inThousands, isPartOf, money, totalsOf, within, type AgentHistory, type AgentRun } from '@/lib/agentHistory';
import { outOf, ratedIn, type Rated } from '@/lib/agentReceipts';
import { needDagster } from '@/lib/dagsterUp';
import { agentsApi, type AgentRating } from '@/services/api';
import { KpiCard } from './KpiCard';

/** The past runs of these agents. `agents`: what each one saves, by a name of its own. */
export function useAgentHistory(projectId: string, agents: Record<string, string[]>) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['agent-history', projectId, agents], queryFn: () => agentsApi.history(projectId, agents), enabled: Object.values(agents).some((a) => a.length > 0),
    staleTime: 60_000, refetchInterval: (q) => (q.state.data?.ready === false ? 4_000 : false),
  });
  const starting = data?.ready === false;
  useEffect(() => { if (starting) void needDagster(projectId); }, [starting, projectId]);
  return { history: data?.ready ? data.agents : undefined, reading: isLoading || starting, starting, error };
}

export function PeriodPicker({ days, onChange }: { days: number; onChange: (days: number) => void }) {
  return (
    <div role="group" aria-label="Period" className="inline-flex rounded-md bg-gray-100 p-0.5">
      {DAYS.map((d) => <button key={d} type="button" aria-pressed={d === days} onClick={() => onChange(d)} className={`rounded px-2 py-1 text-xs ${d === days ? 'bg-white font-medium text-gray-900 shadow-sm' : 'text-gray-600'}`}>{d} days</button>)}
    </div>
  );
}

const went = (runs: number, failed: number) => (runs ? (failed ? `${failed} failed` : 'all finished') : undefined);

/** All agents together. */
export function AgentsSummary({ agents, history, reading, days }: { agents: Record<string, string[]>; history?: Record<string, AgentHistory>; reading: boolean; days: number }) {
  const each = Object.keys(agents).map((id) => ({ name: readable(id.split('::').pop()!), runs: within(history?.[id], days), part: isPartOf(history?.[id], days) }));
  const all = totalsOf(each.flatMap((a) => a.runs));
  const dearest = each.map((a) => ({ name: a.name, cost: totalsOf(a.runs).cost ?? 0 })).sort((a, b) => b.cost - a.cost)[0];
  const ran = each.filter((a) => a.runs.length).length;
  const n = (v: string | number) => (history ? v : '—');
  const waiting = reading ? 'reading…' : undefined;
  return (
    <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
      <KpiCard label="Agents" value={each.length} hint={history ? `${ran} ran in ${days} days` : waiting} icon={reading ? Loader2 : Bot} iconSpin={reading} tone="neutral" />
      <KpiCard label={`Runs (${days} days)`} value={n(all.runs)} hint={history ? went(all.runs, all.failed) : waiting} icon={Play} tone={all.failed ? 'warning' : 'success'} />
      <KpiCard label={`Spent (${days} days)`} value={n(all.cost === null ? '—' : money(all.cost))} hint={history ? (all.cost === null ? 'no prices known' : each.some((a) => a.part) ? 'from the last 50 runs of each' : `${inThousands(all.tokens ?? 0)} tokens`) : waiting} icon={Coins} tone="neutral" />
      <KpiCard label="Costs the most" value={n(dearest?.cost ? money(dearest.cost) : '—')} hint={dearest?.cost ? dearest.name : waiting} icon={TrendingUp} tone="neutral" />
    </div>
  );
}

/** The same in one line, for a page that is about the agents themselves. */
export function AgentsTotals({ agents, history, reading, days }: { agents: Record<string, string[]>; history?: Record<string, AgentHistory>; reading: boolean; days: number }) {
  if (!history) return <>{reading ? 'Reading their past runs…' : 'Each one reads something, thinks about it, and saves its answer in your project.'}</>;
  const each = Object.keys(agents).map((id) => ({ name: readable(id.split('::').pop()!), ...totalsOf(within(history[id], days)), part: isPartOf(history[id], days) }));
  const all = totalsOf(Object.keys(agents).flatMap((id) => within(history[id], days)));
  if (!all.runs) return <>None ran in the last {days} days</>;
  const dearest = [...each].sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0))[0];
  return (
    <>
      {`${all.runs.toLocaleString()}${each.some((a) => a.part) ? '+' : ''} run${all.runs === 1 ? '' : 's'} in ${days} days`}
      {all.failed > 0 && <span className="text-red-700">{`, ${all.failed.toLocaleString()} failed`}</span>}
      {all.cost !== null && ` · ${money(all.cost)} spent`}
      {each.length > 1 && !!dearest.cost && dearest.cost > all.cost! / 2 && `, most of it by ${dearest.name}`}
    </>
  );
}

/** One agent, in the same four numbers. */
export function AgentCards({ runs, days, part, rated }: { runs: AgentRun[]; days: number; part: boolean; /** What people thought of its answers. */ rated: Rated }) {
  const t = totalsOf(runs);
  return (
    <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
      <KpiCard label={`Runs (${days} days)`} value={part ? `${t.runs}+` : t.runs} hint={went(t.runs, t.failed)} icon={t.failed ? Play : CheckCircle2} tone={t.failed ? 'warning' : 'success'} />
      <KpiCard label="Spent" value={t.cost === null ? '—' : money(t.cost)} hint={t.usualCost !== null ? `usually ${money(t.usualCost)} a run` : undefined} icon={Coins} tone="neutral" />
      <KpiCard label="Usual time" value={t.seconds === null ? '—' : howLong(t.seconds)} hint={t.seconds === null ? undefined : 'a run'} icon={Clock} tone="neutral" />
      {rated.of > 0 ? <KpiCard label="Good answers" value={outOf(rated)} hint="rated" icon={ThumbsUp} tone={rated.good < rated.of / 2 ? 'warning' : 'success'} /> : <KpiCard label="Tokens" value={t.tokens === null ? '—' : inThousands(t.tokens)} hint={t.tokens && t.runs ? `${inThousands(t.tokens / t.runs)} a run` : undefined} icon={TrendingUp} tone="neutral" />}
    </div>
  );
}

/** The line under an agent's name in the list. */
export function AgentLine({ history, days, ratings }: { history?: AgentHistory; days: number; /** By run. */ ratings?: Record<string, AgentRating> }) {
  if (!history) return null;
  const runs = within(history, days), t = totalsOf(runs), rated = ratedIn(runs, ratings);
  if (!t.runs) return <span>Didn’t run in the last {days} days</span>;
  return <span>{[`${t.runs}${isPartOf(history, days) ? '+' : ''} run${t.runs === 1 ? '' : 's'} in ${days} days`, t.cost !== null && money(t.cost), t.seconds !== null && `usually ${howLong(t.seconds)}`, rated.of > 0 && `${outOf(rated)} good`].filter(Boolean).join(' · ')}{t.failed > 0 && <span className="text-red-700"> · {t.failed} failed</span>}</span>;
}
