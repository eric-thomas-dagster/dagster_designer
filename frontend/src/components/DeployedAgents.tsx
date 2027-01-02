import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BarChart3, Loader2, Plug, Plus, Workflow } from 'lucide-react';
import { friendlyError } from '@/lib/friendlyError';
import { readable, type Step } from '@/lib/agentFlow';
import { agentsApi, type DeployedAgent } from '@/services/api';
import { useSeen } from '@/hooks/useSeen';
import { useLiveAgents } from '@/lib/agentLive';
import { AgentLook, givenTo } from './AgentLook';
import { DeployedTests, testFrom } from './AgentTests';
import { AgentVersions } from './AgentVersions';
import { AgentAnswers } from './AgentTry';
import type { Way } from '@/lib/agentHistory';
import { takeWantedAgent } from '@/lib/agentLink';
import { useRatings } from './RateAnswer';
import { PlusAnswer } from './PlusAnswer';
import { AgentChangeDialog } from './AgentChangeDialog';
import { AgentAdviceCard } from './AgentAdviceCard';
import { AgentDetailPage } from './AgentDetailPage';
import { AgentLine, AgentsSummary, PeriodPicker, useAgentHistory } from './AgentStats';
import { DeployedWarnings } from './AgentWarnings';
import { AgentApprovals } from './AgentApprovals';
import { DeployedMemory } from './DeployedMemory';
import { ChatDeployed, DeployedRules, ReceiptsLink, RunDeployed, useCantRate } from './DeployedParts';
import { DeployedKnowledge } from './DeployedKnowledge';
import { PageHeader } from './PageHeader';
import { BackButton } from './BackButton';
import { HowAgentsWork } from './NewAgent';
import { LiveChange } from './LiveChange';
import { EditLiveAgent, type EditLive } from './EditLiveAgent';
import { ShareAgent } from './ShareAgent';

/** The agent's picture, with what each step did the last time it ran. */
function Drawing({ agent, projectId, onWay }: { agent: DeployedAgent; projectId: string; /** Someone wants to see a change of theirs. */ onWay?: (way: Way) => void }) {
  const live = useLiveAgents(projectId, true)[agent.name];
  const ratings = useRatings(onWay ? projectId : undefined);
  const [changing, setChanging] = useState<string | null>(null);
  // Each asks Dagster+ for a few seconds, and a page can have forty.
  const [spot, seen] = useSeen<HTMLDivElement>();
  const attributes = useMemo(() => ({ asset_name_prefix: agent.name, source: agent.source ?? {}, steps: agent.steps }), [agent]);
  const { data: last, refetch } = useQuery({
    queryKey: ['deployed-agent-last-run', projectId, agent.code_location, agent.name], queryFn: ({ signal }) => agentsApi.deployedLastRun(projectId, agent.assets, signal),
    staleTime: 60_000, enabled: seen && agent.assets.length > 0,
    refetchInterval: (q) => (changing && q.state.data?.run_id !== changing ? 10_000 : false),
  });
  // Its answers are there once the run is over.
  const at = live?.run_id;
  useEffect(() => { if (at) return () => void refetch(); }, [at, refetch]);
  const ran = last ? agent.steps.map((s) => String(s.id)).filter((id) => last.steps[id]) : [];
  const cost = ran.reduce((sum, id) => sum + (last!.steps[id].cost ?? 0), 0);
  return (
    <div ref={spot}>
      <AgentLook attributes={attributes} last={last ?? null} live={live} openLast={!!onWay}
        under={onWay && ((step, of) => <PlusAnswer key={step} projectId={projectId} agent={agent} step={step} last={of} rating={ratings?.[agent.assets[0]]?.[of.run_id]} onRuns={setChanging} onWay={onWay} />)} />
      {last && ran.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-gray-600 hover:text-gray-900">
            Last ran {new Date(last.at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}{cost > 0 && `, for $${cost.toFixed(cost < 0.01 ? 4 : 2)}`}. See what each step answered
          </summary>
          <div className="mt-2"><AgentAnswers ids={ran} answers={last.steps} /></div>
        </details>
      )}
    </div>
  );
}

const idOf = (a: DeployedAgent) => `${a.code_location}::${a.name}`;
const Uses = ({ agent }: { agent: DeployedAgent }) => (!agent.uses?.length ? null : (
  <ul aria-label="Connections it uses" className="mb-2 flex flex-wrap gap-1.5">
    {agent.uses.map((name) => <li key={name} title={`Uses ${name}`} className="inline-flex items-center gap-1 rounded-full border border-teal-300 bg-teal-50 px-2 py-0.5 text-[11px] text-teal-800"><Plug className="h-3 w-3" aria-hidden />{name}</li>)}
  </ul>
));

/** The agents that run in a Dagster+ deployment, drawn from what their assets say about them. */
export function DeployedAgents({ projectId, onShowOnMap, onEdit, start, windows }: { projectId: string; /** The ways to make a new one, and what opens when one is picked. */ start?: ReactNode; windows?: ReactNode; onEdit?: EditLive; onShowOnMap: (assets: string[]) => void }) {
  const [days, setDays] = useState(30);
  const [picking, setPicking] = useState(false);
  const [open, setOpen] = useState<string | null>(takeWantedAgent);
  const [cheaper, setCheaper] = useState<Way[] | null>(null);
  const [own, setOwn] = useState<Way[] | null>(null);
  const [making, setMaking] = useState<ReturnType<typeof testFrom> | null>(null);
  const [reworded, setReworded] = useState<Way[] | null>(null);
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['deployed-agents', projectId], queryFn: () => agentsApi.deployed(projectId), staleTime: 60_000 });
  const agents = data?.agents ?? [];
  const saves = useMemo(() => Object.fromEntries((data?.agents ?? []).map((a) => [idOf(a), a.assets])), [data]);
  const { history, reading, error: noHistory } = useAgentHistory(projectId, saves);
  const onMap = (a: DeployedAgent) => <button type="button" onClick={() => onShowOnMap(a.assets)} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50"><Workflow className="h-3.5 w-3.5" /> Show on the map</button>;
  const one = agents.find((a) => idOf(a) === open);
  const cantRate = useCantRate(projectId, one);
  if (one) return (
    <AgentDetailPage name={readable(one.name)} about={`Agent with ${one.steps.length} step${one.steps.length === 1 ? '' : 's'}, in ${one.code_location}`} steps={one.steps as Step[]} history={history?.[idOf(one)]} reading={reading}
      problem={noHistory ? friendlyError((noHistory as Error).message).summary : undefined} days={days} onDays={setDays} onBack={() => setOpen(null)} inOrder={one.complete}
      rules={<><DeployedRules projectId={projectId} agent={one} /><ReceiptsLink projectId={projectId} agent={one} /></>}
      memory={<DeployedMemory key={`memory ${idOf(one)}`} projectId={projectId} agent={one} />}
      warnings={<DeployedWarnings />} cantRate={cantRate}
      actions={<>{onEdit && <EditLiveAgent key={`edit ${idOf(one)}`} projectId={projectId} agent={one} onEdit={onEdit} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50" />}{one.assets[0] && <LiveChange key={`remove ${idOf(one)}`} projectId={projectId} location={one.code_location} name={one.assets[0]} kind="asset" only="remove" />}<ChatDeployed key={`chat ${idOf(one)}`} projectId={projectId} agent={one} /><RunDeployed key={idOf(one)} projectId={projectId} agent={one} /><ShareAgent projectId={projectId} name={readable(one.name)} attributes={{ asset_name_prefix: one.name, source: one.source ?? {}, steps: one.steps }} assets={one.assets} history={history?.[idOf(one)]} days={days} readLast={() => agentsApi.deployedLastRun(projectId, one.assets)} />{onMap(one)}</>}
      receipts={{ projectId, assets: one.assets, given: givenTo({ source: one.source ?? { kind: 'unknown' } }),
        more: (r, close) => <button type="button" onClick={() => { setMaking(testFrom(r)); close(); }} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">Make a test of it</button> }}
      tests={<DeployedTests key={`tests ${idOf(one)}`} projectId={projectId} location={one.code_location} agent={one.name} making={making} onMade={() => setMaking(null)} />}
      testing={!!making} dialogs={<>
        {reworded && <AgentChangeDialog better projectId={projectId} location={one.code_location} agent={one.name} name={readable(one.name)} ways={reworded} onClose={() => setReworded(null)} />}
        {cheaper && <AgentChangeDialog projectId={projectId} location={one.code_location} agent={one.name} name={readable(one.name)} ways={cheaper} onClose={() => setCheaper(null)} />}
        {own && <AgentChangeDialog better title={`Your change to ${readable(one.name)}`} projectId={projectId} location={one.code_location} agent={one.name} name={readable(one.name)} ways={own} onClose={() => setOwn(null)} />}
      </>}
      onSpendLess={{ label: 'Draft this change', run: (way, all) => setCheaper([way, ...all.filter((w) => w !== way)]) }}
      past={<AgentVersions key={`past ${idOf(one)}`} projectId={projectId} name={readable(one.name)} asset={one.assets[0]} runs={history?.[idOf(one)]?.runs} />}
      better={<AgentAdviceCard key={idOf(one)} projectId={projectId} of={{ code_location: one.code_location, agent: one.name }} assets={one.assets} label={(n) => (n === 1 ? 'Draft this change' : `Draft these ${n} changes`)}
        onUse={(picked) => setReworded(picked.map((s) => ({ text: s.title, change: { step: s.step, edits: s.edits }, does: s.title, why: s.why })))} />}>
      <Uses agent={one} />
      <Drawing agent={one} projectId={projectId} onWay={(way) => setOwn([way])} />
    </AgentDetailPage>
  );
  // One thing at a time: the agents that are there, or a new one.
  if (picking) return (
    <div className="h-full overflow-y-auto bg-gray-50 [scrollbar-gutter:stable]">
      <div className="px-8 pt-6"><BackButton to="Agents" onClick={() => setPicking(false)} /></div>
      <PageHeader title="New agent" about="Pick a ready-made one, or start your own. It goes to Dagster+ as a pull request." className="px-8 pt-4" />
      <div className="px-8 pb-6"><HowAgentsWork /></div>
      <div className="space-y-6 px-8 pb-8">{start}</div>
      {windows}
    </div>
  );
  return (
    <div className="h-full overflow-y-auto bg-gray-50 [scrollbar-gutter:stable]">
      <div className="space-y-4 px-8 py-6">
        <PageHeader title="Agents" about="The agents running in this Dagster+ deployment. Each box below is one agent, separate from the others." className="">
          {agents.length > 0 && <PeriodPicker days={days} onChange={setDays} />}
          {start && agents.length > 0 && <button type="button" onClick={() => setPicking(true)} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-accent"><Plus className="h-4 w-4" /> New agent</button>}
        </PageHeader>
        {agents.length > 0 && <AgentsSummary agents={saves} history={history} reading={reading} days={days} />}
        {agents.length > 0 && <AgentApprovals projectId={projectId} />}
        {isLoading && <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Asking Dagster+…</p>}
        {error && <p role="alert" className="text-sm text-red-700">{friendlyError((error as Error).message).summary} <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p>}
        {data && !agents.length && <><p className="text-sm text-gray-600">There are no agents in this deployment yet. Make one here, and it goes to Dagster+ as a pull request.</p>{start}</>}
        <ul className={`grid grid-cols-1 items-start gap-3 ${agents.length > 1 ? 'xl:grid-cols-2' : ''}`}>
          {agents.map((a) => (
            <li key={`${a.code_location}/${a.name}`} className="min-w-0 rounded-lg border border-gray-200 bg-white p-4">
              <div className="mb-3 flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <h3 className="truncate text-sm font-medium text-gray-900"><button type="button" onClick={() => setOpen(idOf(a))} className="hover:underline">{readable(a.name)}</button></h3>
                  <p className="truncate text-xs text-gray-500">Agent with {a.steps.length} step{a.steps.length === 1 ? '' : 's'}, in {a.code_location}{history && <> · <AgentLine history={history[idOf(a)]} days={days} /></>}</p>
                </div>
                <button type="button" onClick={() => setOpen(idOf(a))} aria-label={`Details of ${readable(a.name)}`} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50"><BarChart3 className="h-3.5 w-3.5" /> Details</button>
                {onEdit && <EditLiveAgent projectId={projectId} agent={a} onEdit={onEdit} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50" />}
                {onMap(a)}
              </div>
              <Uses agent={a} />
              <Drawing agent={a} projectId={projectId} />
              {!a.complete && <p className="mt-2 text-xs text-gray-500">Only the steps that save a result are shown. Upgrade its component library and publish it again to see every step, choice and tool.</p>}
            </li>
          ))}
        </ul>
        <DeployedKnowledge projectId={projectId} days={days} />
      </div>
      {windows}
    </div>
  );
}
