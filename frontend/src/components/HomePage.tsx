import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, CheckCircle2, Clock, Coins, ExternalLink, EyeOff, FileEdit, Loader2, Play, ShieldCheck, Table2, Zap } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { isAgentFlow, readable, readsFrom, stepsOf, type Step } from '@/lib/agentFlow';
import { money, totalsOf, within } from '@/lib/agentHistory';
import { openAgent } from '@/lib/agentLink';
import { useAutomations } from './AutomationControls';
import { startedBefore } from '@/lib/dagsterUp';
import { readable as appName } from '@/lib/shareApp';
import { asDagsterSays, byLevel, dagsterOff, fromAgents, fromChecks, fromDrafts, fromMade, fromRuns, fromSchedules, neverRun, type AgentHere, type Go, type Insight } from '@/lib/insights';
import { judge, withLastMade } from '@/lib/lateData';
import { comingUp, happened } from '@/lib/today';
import { useAnyRunning } from '@/lib/runningAssets';
import { openMonitor, openRun, openRunsList } from '@/lib/runLink';
import { agentsApi, dagsterUIApi, primitivesApi, projectsApi, runsApi, shareAppApi } from '@/services/api';
import { AgentApprovals } from './AgentApprovals';
import { useAgentHistory } from './AgentStats';
import { madeBy } from './AgentRun';
import { KpiCard } from './KpiCard';
import { PageHeader } from './PageHeader';
import { RefreshButton } from './RefreshButton';
import { TodayStory } from './TodayStory';

const ICONS = { runs: Play, late: Clock, checks: ShieldCheck, schedules: Zap, agents: Bot, catalog: Table2, drafts: FileEdit };
const HEADS = { now: 'Needs a look', look: 'Worth checking', idea: 'Could be better' };
const TONES = { now: 'bg-red-50 text-red-700', look: 'bg-amber-50 text-amber-700', idea: 'bg-indigo-50 text-indigo-700' };
const NONE: Record<string, string[]> = {};
const tab = (name: string) => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: name }));

function useHidden(projectId: string) {
  const key = `designer:insights-hidden:${projectId}`;
  const [hidden, setHidden] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; } });
  const save = (next: string[]) => { setHidden(next); try { localStorage.setItem(key, JSON.stringify(next.slice(-200))); } catch { /* still hidden until the page is left */ } };
  return { hidden, hide: (id: string) => save([...hidden, id]), showAll: () => save([]) };
}

/** The first page of a project: what waits for you, what happened, what needs a look, and what could be better, each with the way there. */
export function HomePage({ onOpenLate, drafts }: { onOpenLate: () => void; drafts: string[] }) {
  const project = useProjectStore((s) => s.currentProject)!;
  const id = project.id, live = !!project.is_dagster_plus;
  const cache = useQueryClient();
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => { const every = setInterval(() => setNow(Date.now() / 1000), 60_000); return () => clearInterval(every); }, []);
  const { hidden, hide, showAll } = useHidden(`${id}:${project.dagster_plus_deployment ?? ''}`);

  const runs = useQuery({ queryKey: ['home-runs', id], queryFn: () => runsApi.query(id, { limit: 100 }), staleTime: 30_000 });
  const checks = useQuery({ queryKey: ['home-checks', id], queryFn: () => projectsApi.listMonitors(id), staleTime: 30_000 });
  const parts = useQuery({ queryKey: ['home-schedules', id], queryFn: () => primitivesApi.listAll(id), staleTime: 30_000 });
  const dagster = useQuery({ queryKey: ['dagster-running', id], queryFn: () => dagsterUIApi.getStatus(id), enabled: !live, staleTime: 5_000, refetchInterval: 20_000 });
  // Only while it runs: asking would start it.
  const { data: automations } = useAutomations(id, !live && !!dagster.data?.running);
  const { schedules, sensors } = useMemo(() => {
    const p = parts.data?.primitives;
    if (!p || live) return { schedules: p?.schedules ?? [], sensors: p?.sensors ?? [] };
    return automations ? { schedules: asDagsterSays('schedule', p.schedules, automations), sensors: asDagsterSays('sensor', p.sensors, automations) } : { schedules: [], sensors: [] };
  }, [parts.data, live, automations]);
  // Opening a project starts Dagster: until that is done, saying that nothing runs by itself would be wrong in a few seconds.
  const startStatus = useProjectStore((s) => s.devServerStartStatus);
  useEffect(() => { if (startStatus === 'success') void cache.invalidateQueries({ queryKey: ['dagster-running', id] }); }, [startStatus, cache, id]);
  const off = !live && dagster.data?.running === false && ['idle', 'error'].includes(startStatus) && startedBefore(id);
  const made = useQuery({ queryKey: ['last-made', id], queryFn: () => projectsApi.lastMade(id), staleTime: 30_000 });
  const deployed = useQuery({ queryKey: ['deployed-agents', id], queryFn: () => agentsApi.deployed(id), enabled: live, staleTime: 60_000 });

  const apps = useQuery({ queryKey: ['apps', id, project.components.length], queryFn: () => shareAppApi.apps(id), staleTime: 60_000 });
  const online = (apps.data?.apps ?? []).filter((a) => a.url);

  // Its checks and schedules are only known once its steps have been read, which a new project is still busy with.
  const read = useRef(project.graph);
  useEffect(() => {
    if (read.current === project.graph) return;
    read.current = project.graph;
    for (const what of ['home-checks', 'home-schedules']) void cache.invalidateQueries({ queryKey: [what, id] });
  }, [project.graph, cache, id]);

  const agents = useMemo(() => {
    const here: Array<AgentHere & { saves: string[] }> = [];
    const add = (key: string, name: string, steps: Step[], saves: string[], ordered: boolean) => here.push({
      id: key, name, saves, order: ordered ? steps.map((s) => String(s.id)) : [], reads: (step) => { const s = steps.find((x) => x.id === step); return s ? readsFrom(s) : []; } });
    if (live) for (const a of deployed.data?.agents ?? []) add(`${a.code_location}::${a.name}`, readable(a.name), a.steps as Step[], a.assets, a.complete);
    else for (const c of project.components) if (isAgentFlow(c.component_type)) add(c.id, readable(String(c.attributes?.asset_name_prefix || c.label || c.id)), stepsOf(c.attributes ?? {}), madeBy(c.attributes ?? {}), true);
    return here;
  }, [live, deployed.data, project.components]);
  const saves = useMemo(() => (agents.length ? Object.fromEntries(agents.map((a) => [a.id, a.saves])) : NONE), [agents]);
  const { history, reading, starting } = useAgentHistory(id, saves);

  const asked = useQuery({ queryKey: ['agent-approvals', id], queryFn: () => agentsApi.approvals(id), enabled: !live && agents.length > 0, refetchInterval: 15_000 });
  const lately = useMemo(() => happened(runs.data?.runs ?? [], agents, history, now), [runs.data, agents, history, now]);
  const next = useMemo(() => comingUp(off ? [] : schedules, now), [schedules, off, now]);

  const all = useMemo<Insight[]>(() => [
    ...(runs.data ? fromRuns(runs.data.runs, now) : []),
    ...(parts.data ? fromSchedules(off ? [] : schedules, off ? [] : sensors, withLastMade(parts.data.primitives.freshness_policies ?? [], made.data?.assets), now) : []),
    ...(off && parts.data ? dagsterOff(parts.data.primitives.schedules, parts.data.primitives.sensors) : []),
    ...(checks.data ? fromChecks(checks.data.monitors, now) : []),
    ...(history ? fromAgents(agents, history, now) : []),
    ...(made.data ? fromMade(made.data.assets) : []),
    ...fromDrafts(drafts),
  ], [runs.data, parts.data, schedules, sensors, off, checks.data, history, agents, made.data, drafts, now]);
  const steps = useMemo(() => (live || project.graph?.lazy ? [] : (project.graph?.nodes ?? []).filter((n) => n.node_kind === 'asset').map((n) => String((n.data as { asset_key?: string })?.asset_key || n.id))), [live, project.graph]);
  const running = useAnyRunning(id, steps);
  const fresh = !!runs.data && !!made.data && neverRun(steps.length, runs.data.runs, made.data.assets);
  // A check runs together with its step: the button that runs everything says it all.
  const matters = fresh ? all.filter((i) => i.id !== 'neverchecked' && i.id !== 'dagsteroff') : all;
  const shown = matters.filter((i) => !hidden.includes(i.id)), away = matters.length - shown.length;

  const waiting = [runs.isLoading && 'runs', parts.isLoading && 'schedules', checks.isLoading && 'checks', made.isLoading && 'tables', (deployed.isLoading || (agents.length > 0 && reading && !starting)) && 'agents'].filter(Boolean) as string[];
  const unread = [runs.error && 'runs', parts.error && 'schedules', checks.error && 'checks', made.error && 'tables', deployed.error && 'agents'].filter(Boolean) as string[];
  const week = (runs.data?.runs ?? []).filter((r) => (r.start_time ?? 0) > now - 7 * 86_400);
  const failed = week.filter((r) => ['FAILURE', 'FAILED'].includes(r.status.toUpperCase())).length;
  const rules = parts.data?.primitives.freshness_policies ?? [];
  const late = rules.filter((r) => judge(r, now).state === 'late').length;
  const bad = checks.data ? all.filter((i) => i.about === 'checks' && i.level === 'now').reduce((n, i) => n + (i.more?.length ?? 1), 0) : 0;
  const spent = history ? totalsOf(agents.flatMap((a) => within(history[a.id], 30, now * 1000))).cost : null;

  const go = (to: Go) => {
    if (to.to === 'run') openRun(to.runId);
    else if (to.to === 'runs') openRunsList();
    else if (to.to === 'check') openMonitor(to.asset, to.check);
    else if (to.to === 'checks') tab('monitors');
    else if (to.to === 'late') onOpenLate();
    else if (to.to === 'schedules') tab('primitives');
    else if (to.to === 'agent') openAgent(to.agent);
    else if (to.to === 'agents') tab('agents');
    else if (to.to === 'catalog') tab('catalog');
    else window.dispatchEvent(new CustomEvent('designer:open-drafts'));
  };
  const refresh = () => { setNow(Date.now() / 1000); for (const key of ['home-runs', 'home-checks', 'home-schedules', 'dagster-running', 'automations', 'last-made', 'deployed-agents', 'agent-history', 'agent-approvals', 'apps']) void cache.invalidateQueries({ queryKey: [key, id] }); };
  const dash = (known: unknown, v: string | number) => (known ? v : '—');

  return (
    <div className="h-full overflow-y-auto bg-gray-50 [scrollbar-gutter:stable]">
      <PageHeader title="Today" about={`What happened in ${project.name}, what waits for you, and what needs a look.`}><RefreshButton onClick={refresh} busy={runs.isFetching || parts.isFetching || checks.isFetching} /></PageHeader>
      <div className="space-y-6 px-8 pb-8">
        {!live && agents.length > 0 && <AgentApprovals projectId={id} />}
        <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
          <KpiCard label="Runs (7 days)" value={dash(runs.data, week.length >= 100 ? '100+' : week.length)} hint={runs.data ? (!week.length ? undefined : `${failed || 'none'}${week.length >= 100 ? ' of the last 100' : ''} failed`) : undefined} icon={Play} tone={failed ? 'warning' : 'neutral'} />
          <KpiCard label="Late" value={dash(parts.data, late)} hint={parts.data ? (rules.length ? `of ${rules.length.toLocaleString()} with a rule` : 'no rules yet') : undefined} icon={Clock} tone={late ? 'warning' : 'neutral'} />
          <KpiCard label="Checks to look at" value={dash(checks.data, bad)} hint={checks.data ? (checks.data.monitors.length ? `of ${checks.data.monitors.length.toLocaleString()}` : 'no checks yet') : undefined} icon={ShieldCheck} tone={bad ? 'warning' : 'neutral'} />
          <KpiCard label="Spent on agents (30 days)" value={spent === null ? '—' : money(spent)} hint={agents.length ? `${agents.length} agent${agents.length === 1 ? '' : 's'}` : deployed.isLoading ? undefined : 'no agents yet'} icon={Coins} tone="neutral" />
        </div>

        {fresh && (
          <section aria-label="Nothing has run yet" className="flex flex-wrap items-center gap-4 rounded-lg border border-indigo-200 bg-indigo-50 px-5 py-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-gray-900">{running ? 'Running it for the first time' : 'Nothing has run yet'}</p>
              <p className="mt-0.5 text-sm text-gray-700">{running ? 'This page fills in as soon as it is done.' : `Run ${steps.length === 1 ? 'its step' : `its ${steps.length.toLocaleString()} steps`} once to see what comes out${agents.length ? '. Agents use your AI account for it' : ''}.`}</p>
            </div>
            <button type="button" onClick={() => tab('assets')} className="whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-700 hover:bg-gray-50">See the map</button>
            <button type="button" disabled={running} onClick={() => window.dispatchEvent(new CustomEvent('designer:run-all'))} className="inline-flex items-center gap-2 whitespace-nowrap rounded-md bg-primary px-3 py-2 text-sm font-medium text-white hover:bg-primary/90 disabled:opacity-60">
              {running ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Play className="h-4 w-4" aria-hidden />}{running ? 'Running…' : steps.length === 1 ? 'Run it' : 'Run everything'}
            </button>
          </section>
        )}

        <TodayStory projectId={id} days={lately.days} items={lately.items} agents={agents} waiting={(asked.data?.approvals ?? []).map((a) => a.component)} next={next} now={now} answers={!live} />

        {online.length > 0 && (
          <section aria-label="Online now">
            <h3 className="mb-2 flex items-center justify-between text-sm font-semibold text-gray-900"><span>Online now <span className="font-normal text-gray-500">{online.length}</span></span>
              <button type="button" onClick={() => tab('apps')} className="text-sm font-normal text-primary hover:underline">See all apps</button></h3>
            <ul className="flex flex-wrap gap-2">
              {online.slice(0, 6).map((a) => (
                <li key={a.key}><a href={a.url!} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 hover:bg-gray-50">
                  <span className="font-medium">{a.title || appName(a.key.split('/').pop()!)}</span><span className="text-xs text-gray-500">{a.kind}</span><ExternalLink className="h-3.5 w-3.5 text-gray-400" aria-hidden /></a></li>
              ))}
            </ul>
          </section>
        )}

        {byLevel(shown).map(({ level, items }) => (
          <section key={level} aria-label={HEADS[level]}>
            <h3 className="mb-2 text-sm font-semibold text-gray-900">{HEADS[level]} <span className="font-normal text-gray-500">{items.length}</span></h3>
            <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
              {items.map((i) => {
                const Icon = ICONS[i.about];
                return (
                  <li key={i.id} className="group flex items-start gap-3 px-4 py-3">
                    <span className={`mt-0.5 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md ${TONES[level]}`}><Icon className="h-4 w-4" aria-hidden /></span>
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-medium text-gray-900">{i.title}</p>
                      {i.text && <p className="mt-0.5 text-sm text-gray-600">{i.text}</p>}
                      {!!i.more?.length && <p className="mt-0.5 break-words text-xs text-gray-500" title={i.more.join('\n')}>{i.more.slice(0, 4).join(', ')}{i.more.length > 4 && ` and ${(i.more.length - 4).toLocaleString()} more`}</p>}
                    </div>
                    <button type="button" onClick={() => hide(i.id)} aria-label={`Hide: ${i.title}`} title="Hide this" className="rounded p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700"><EyeOff className="h-4 w-4" /></button>
                    <button type="button" onClick={() => go(i.go)} className="whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">{i.label}</button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}

        {waiting.length > 0 && <p role="status" className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Still reading its {waiting.join(', ')}…</p>}
        {!waiting.length && !shown.length && !unread.length && !fresh && <p className="flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-4 py-6 text-sm text-gray-700"><CheckCircle2 className="h-5 w-5 text-emerald-600" aria-hidden /> Nothing needs a look right now.</p>}
        {unread.length > 0 && <p role="alert" className="text-sm text-gray-700">Its {unread.join(', ')} couldn’t be read, so there may be more. <button type="button" onClick={refresh} className="text-primary underline">Try again</button></p>}
        {starting && <p className="text-sm text-gray-600">What its agents cost shows here once Dagster has started.</p>}
        {away > 0 && <button type="button" onClick={showAll} className="text-sm text-primary hover:underline">Show {away} hidden</button>}
      </div>
    </div>
  );
}
