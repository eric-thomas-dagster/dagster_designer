import { changeStep } from '@/lib/changeStep';
import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BarChart3, BookOpenCheck, Bot, CalendarClock, ListOrdered, Loader2, MessageCircle, Pencil, Play, Plus, Sparkles, Workflow } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { isAgentFlow, readable, stepsOf, withChange } from '@/lib/agentFlow';
import { useAgentTemplates } from '@/hooks/useAgentTemplates';
import { EMPTY_AGENT, isOneAgent, ONE_AGENT, type AgentStarter } from '@/lib/agentStarters';
import { fromSlack, openSlack } from '@/lib/agentSlack';
import { fromTeams } from '@/lib/agentTriggers';
import { friendlyError } from '@/lib/friendlyError';
import { extractMaterializeErrorMessage } from '@/lib/materializeError';
import { agentsApi, partitionsApi, projectsApi } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { BRING_EVENT, takeWantedAgent, takeWantedTask } from '@/lib/agentLink';
import type { From } from '@/lib/claudeTask';
import { RateAnswer, useRatings } from './RateAnswer';
import { WhatAgentsKnow } from './WhatAgentsKnow';
import { lookupsIn } from '@/lib/agentLookups';
import { AgentApprovals } from './AgentApprovals';
import { askWhatGoesIn, madeBy, newestPart } from './AgentRun';
import { notify } from './Notifications';
import { BackButton } from './BackButton';
import { PageHeader } from './PageHeader';
import { DeployedAgents } from './DeployedAgents';
import type { EditLive } from './EditLiveAgent';
import { AgentPipelineBuilder } from './AgentPipelineBuilder';
import { ClaudeTaskDialog } from './ClaudeTaskDialog';
import { SkillDialog } from './SkillDialog';
import { useLiveAgents } from '@/lib/agentLive';
import { announceRan } from '@/lib/runResult';
import { firstToSay } from '@/lib/runTransitions';
import { AgentLook, givenTo, useLastRun } from './AgentLook';
import { AgentAdviceCard } from './AgentAdviceCard';
import { AgentAsking } from './AgentAsking';
import { AgentMemory } from './AgentMemory';
import { AgentRules } from './AgentRules';
import { AgentDetailPage } from './AgentDetailPage';
import { ShareAgent } from './ShareAgent';
import { AgentWarnings } from './AgentWarnings';
import { AgentTests, testFrom } from './AgentTests';
import { AgentVersions } from './AgentVersions';
import { WhatIfButton } from './WhatIf';
import { ChangeAnswer } from './ChangeAnswer';
import { AgentChat } from './AgentChat';
import { cantChat, isTalker, tried } from '@/lib/agentChat';
import { AgentLine, AgentsTotals, PeriodPicker, useAgentHistory } from './AgentStats';

const NOTHING = {};
const nameOf = (agent: ComponentInstance) => readable(String(agent.attributes?.asset_name_prefix || agent.label || agent.id));
function Look({ projectId, attributes, openLast, under, small }: { small?: boolean; projectId: string; attributes: Record<string, any>; openLast?: boolean; under?: ComponentProps<typeof AgentLook>['under'] }) { return <AgentLook small={small} openLast={openLast} under={under} attributes={attributes} last={useLastRun(projectId, attributes)} live={useLiveAgents(projectId)[String(attributes.asset_name_prefix)]} />; }
const SMALL = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50';
const CARD = 'flex flex-col items-start rounded-lg border border-gray-200 bg-white p-4 text-left hover:border-violet-300 hover:shadow-sm';

/** The agents in this project, each with a picture of its steps, and the ready-made ones to start from. */
export function AgentsPage({ onEdit, onEditLive, onShowOnMap, onOpenAsset }: { onEditLive?: EditLive; onEdit: (component: ComponentInstance, inPicture?: boolean) => void; onShowOnMap: (assets?: string[]) => void; onOpenAsset: (key: string) => void }) {
  const { currentProject, loadProject } = useProjectStore();
  const [starting, setStarting] = useState<AgentStarter | 'describe' | 'canvas' | null>(null);
  /** The page to pick a new one on, instead of the list. */
  const [picking, setPicking] = useState(false);
  const [skill, setSkill] = useState(false);
  const [tab, setTab] = useState<'agents' | 'know'>('agents');
  const [bringing, setBringing] = useState<From | null>(takeWantedTask);
  const starters = useAgentTemplates().filter((s) => s.featured);
  const refresh = useQueryClient();
  const [running, setRunning] = useState<string | null>(null);
  const [days, setDays] = useState(30);
  const [chatting, setChatting] = useState<string | null>(null);
  /** A test being made from a receipt, for the open agent. */
  const [making, setMaking] = useState<ReturnType<typeof testFrom> | null>(null);
  // On Dagster+ the page below asks which one instead.
  const [open, setOpen] = useState<string | null>(() => (currentProject?.is_dagster_plus ? null : takeWantedAgent()));
  useEffect(() => {
    const bring = () => { const app = takeWantedTask(); if (app) { setOpen(null); setBringing(app); } };
    window.addEventListener(BRING_EVENT, bring);
    return () => window.removeEventListener(BRING_EVENT, bring);
  }, []);
  const saves = useMemo(() => Object.fromEntries((currentProject?.components ?? []).filter((c) => isAgentFlow(c.component_type)).map((c) => [`${c.id}::${nameOf(c)}`, madeBy(c.attributes ?? {})])), [currentProject?.components]);
  const { history, reading, error: noHistory } = useAgentHistory(currentProject?.id ?? '', (currentProject as { is_dagster_plus?: boolean } | null)?.is_dagster_plus ? NOTHING : saves);
  const ratings = useRatings(currentProject?.is_dagster_plus ? undefined : currentProject?.id);
  if (!currentProject) return <div className="p-8 text-center text-sm text-gray-500">Open a project to build an agent.</div>;
  if ((currentProject as { is_dagster_plus?: boolean }).is_dagster_plus) return <DeployedAgents projectId={currentProject.id} onShowOnMap={onShowOnMap} onEdit={onEditLive} />;

  const agents = currentProject.components.filter((c) => isAgentFlow(c.component_type));
  const known = lookupsIn(currentProject.components).length;
  /** One that answers in a chat has nothing to answer without a message there. */
  const listens = (agent: ComponentInstance) => { const view = openSlack(currentProject.components, agent.attributes ?? {}); return fromSlack(view) || fromTeams(view); };
  const run = async (agent: ComponentInstance, name: string) => {
    const keys = madeBy(agent.attributes ?? {});
    const tags = await askWhatGoesIn(currentProject.components, keys);
    if (tags === null) return;
    setRunning(agent.id);
    try {
      const part = await newestPart(agent.attributes ?? {}, (key) => partitionsApi.getPartitionStatus(currentProject.id, key));
      if (part === null) { notify.info(`"${name}" keeps its answers apart. Pick which one to run on the map.`, { action: { label: 'Show on the map', onClick: () => onShowOnMap(keys) } }); return; }
      const r = await projectsApi.materialize(currentProject.id, keys, undefined, tags, part);
      if (!r.success) throw new Error(extractMaterializeErrorMessage(r.stdout, r.stderr) || r.message);
      const [asked] = await Promise.all([agentsApi.approvals(currentProject.id).catch(() => null), loadProject(currentProject.id, { silent: true })]);
      void refresh.invalidateQueries({ queryKey: ['agent-last-run', currentProject.id] });
      void refresh.invalidateQueries({ queryKey: ['agent-history', currentProject.id] });
      if (asked) refresh.setQueryData(['agent-approvals', currentProject.id], asked);
      announceRan(keys);
      if (asked?.approvals.some((a) => a.component === agent.id)) { if (firstToSay(name)) notify.info(`${name} waits for your yes or no, at the top of the Agents page.`); }
      else notify.success(`"${name}" is done${part ? ` for ${part}` : ''}.`, { action: { label: 'See the answer', onClick: () => onShowOnMap(keys) } });
    } catch (e: any) {
      const f = friendlyError(e?.message ?? String(e));
      void refresh.invalidateQueries({ queryKey: ['agent-history', currentProject.id] });
      notify.error(`"${name}" didn't finish. ${[f.summary, f.hint].filter(Boolean).join(' ')}`);
    } finally {
      setRunning(null);
    }
  };
  /** As it is on screen, with what starts it in one piece: its answers come from what is typed instead. */
  const seen = (agent: ComponentInstance) => openSlack(currentProject.components, agent.attributes ?? NOTHING);
  const talkedTo = agents.find((a) => a.id === chatting);
  const chat = talkedTo && (
    <AgentChat key={talkedTo.id} projectId={currentProject.id} agent={String(talkedTo.attributes?.asset_name_prefix ?? talkedTo.id)} name={nameOf(talkedTo)} talk={tried(currentProject.id, seen(talkedTo))}
      about="It remembers this conversation. Nothing is saved in the project or sent to anyone." onClose={() => setChatting(null)}
      under={(_, asked) => <button type="button" onClick={() => { setMaking({ text: asked, expect: [] }); setOpen(talkedTo.id); setChatting(null); }} className="text-primary hover:underline">Make a test of it</button>} />
  );
  const buttons = (agent: ComponentInstance, name: string) => (
    <>
      {(open ? !cantChat(seen(agent)) : isTalker(seen(agent))) && <button type="button" onClick={() => setChatting(agent.id)} aria-label={`Chat with ${name}`} className={SMALL}><MessageCircle className="h-3.5 w-3.5" /> Chat</button>}
      {!listens(agent) && (open || !isTalker(seen(agent))) && <button type="button" disabled={running !== null} onClick={() => void run(agent, name)} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-violet-300 bg-violet-50 px-2.5 py-1 text-xs text-violet-800 hover:bg-violet-100 disabled:opacity-50">{running === agent.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Run</button>}
      {!open && <button type="button" onClick={() => setOpen(agent.id)} aria-label={`Details of ${name}`} className={SMALL}><BarChart3 className="h-3.5 w-3.5" /> Details</button>}
      {open && <button type="button" onClick={() => onShowOnMap(madeBy(agent.attributes ?? {}))} className={SMALL}><Workflow className="h-3.5 w-3.5" /> Show on the map</button>}
      <button type="button" onClick={() => onEdit(agent)} aria-label={`Edit ${name}`} title="Edit" className={SMALL}><Pencil className="h-3.5 w-3.5" />{open && ' Edit'}</button>
    </>
  );
  const one = agents.find((a) => a.id === open);
  const keepSteps = async (steps: unknown[]) => {
    void changeStep(currentProject.id, one!.id, { steps }).saved.then(() => refresh.invalidateQueries({ queryKey: ['agent-asking', currentProject.id] }));
  };
  if (one) return (
    <AgentDetailPage name={nameOf(one)} about={`Agent with ${stepsOf(one.attributes ?? {}).length} step${stepsOf(one.attributes ?? {}).length === 1 ? '' : 's'}`} steps={stepsOf(one.attributes ?? {})} history={history?.[`${one.id}::${nameOf(one)}`]} reading={reading}
      problem={noHistory ? friendlyError((noHistory as Error).message).summary : undefined} days={days} onDays={setDays} onBack={() => setOpen(null)} testing={!!making} dialogs={chat}
      actions={<><ShareAgent limits projectId={currentProject.id} name={nameOf(one)} attributes={one.attributes ?? NOTHING} components={currentProject.components} assets={madeBy(one.attributes ?? {})} history={history?.[`${one.id}::${nameOf(one)}`]} days={days} readLast={async () => (await agentsApi.lastRun(currentProject.id, one.attributes?.asset_name_prefix ?? nameOf(one), madeBy(one.attributes ?? {}), one.attributes?.run_input_tag)).last} />{buttons(one, nameOf(one))}</>}
      receipts={{ projectId: currentProject.id, assets: madeBy(one.attributes ?? {}), inputTag: one.attributes?.run_input_tag, given: givenTo(one.attributes ?? {}),
        more: (r, close) => <button type="button" onClick={() => { setMaking(testFrom(r)); close(); }} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">Make a test of it</button> }}
      onSpendLess={{ label: 'Open it with this change', run: ({ change }) => onEdit({ ...one, attributes: withChange(one.attributes ?? {}, change!) }) }}
      rules={<AgentRules key={`rules ${one.id}`} projectId={currentProject.id} components={currentProject.components} agent={one} onPicture={() => onEdit(one, true)} onSave={async (policy, retries) => {
        const none = !Object.keys(policy).length;
        changeStep(currentProject.id, one.id, { ...(!none && { policy }), ...retries }, none ? ['policy'] : []);
      }} />}
      asking={<AgentAsking key={`asking ${one.id}`} projectId={currentProject.id} agents={agents} agent={one} nameOf={nameOf} onPicture={() => onEdit(one, true)} onChanged={() => loadProject(currentProject.id, { silent: true })} onSteps={keepSteps} />}
      warnings={<AgentWarnings key={`warnings ${one.id}`} projectId={currentProject.id} components={currentProject.components} agent={one} name={nameOf(one)} onChanged={() => loadProject(currentProject.id, { silent: true })} />}
      memory={<AgentMemory key={`memory ${one.id}`} projectId={currentProject.id} agent={one} onSteps={keepSteps} onChanged={() => loadProject(currentProject.id, { silent: true })} />}
      tests={<AgentTests key={`tests ${one.id}`} projectId={currentProject.id} component={one.id} attributes={one.attributes ?? NOTHING} making={making} onMade={() => setMaking(null)} />}
      past={<AgentVersions key={`past ${one.id}`} projectId={currentProject.id} name={nameOf(one)} agent={one} asset={madeBy(one.attributes ?? {})[0]} runs={history && (history[`${one.id}::${nameOf(one)}`]?.runs ?? [])} />}
      better={<AgentAdviceCard key={one.id} projectId={currentProject.id} of={{ component: one.id }} assets={madeBy(one.attributes ?? {})} label={(n) => (n === 1 ? 'Open it with this change' : `Open it with these ${n} changes`)}
        onUse={(picked) => onEdit({ ...one, attributes: picked.reduce((a, s) => withChange(a, s), one.attributes ?? {}) })} />}>
      <Look openLast projectId={currentProject.id} attributes={one.attributes ?? NOTHING}
        under={(step, last) => <><div className="mt-3"><RateAnswer projectId={currentProject.id} runId={last.run_id} asset={madeBy(one.attributes ?? {})[0]} version={history?.[`${one.id}::${nameOf(one)}`]?.runs.find((r) => r.run_id === last.run_id)?.version} rating={ratings?.[madeBy(one.attributes ?? {})[0]]?.[last.run_id]} /></div><WhatIfButton key={`if ${step}`} projectId={currentProject.id} attributes={one.attributes ?? NOTHING} step={step} last={last} onKeep={(attributes) => onEdit({ ...one, attributes })} /><ChangeAnswer key={step} projectId={currentProject.id} component={one.id} attributes={one.attributes ?? NOTHING} step={step} last={last} onKeep={(attributes) => onEdit({ ...one, attributes })} /></>} />
    </AgentDetailPage>
  );
  const howTheyWork = (
    <details className="mt-2 max-w-3xl text-sm text-gray-600">
      <summary className="cursor-pointer text-primary hover:underline">How agents work</summary>
      <h4 className="mt-3 font-medium text-gray-900">Why they have a picture here, and boxes on the map too</h4>
      <div className="mt-1.5 grid gap-3 sm:grid-cols-2">
        <p className="rounded-md border border-violet-200 bg-white p-3"><b className="block text-gray-900">Here: how the agent thinks</b>Its steps, the choices it can make, what it repeats, and the tools it may use. Which way it goes can be different each time.</p>
        <p className="rounded-md border border-blue-200 bg-white p-3"><b className="block text-gray-900">On the map: what your project makes</b>The answers it saves, next to your tables and files. What is made from what is always the same, so Dagster can schedule it, check it and keep its history.</p>
      </div>
      <h4 className="mt-3 font-medium text-gray-900">One step with good instructions, or several steps?</h4>
      <div className="mt-1.5 rounded-md border border-gray-200 bg-white p-3">
        <p><b className="text-gray-900">Start with one.</b> For most things it is enough, and the easiest to change. Split something off when you can say why:</p>
        <ul className="mt-1.5 list-disc space-y-0.5 pl-5">
          <li>It must always happen, or never without your approval. An instruction is a request; a step always runs.</li>
          <li>It needs no AI, such as fetching, filtering or saving. Then it costs nothing and does the same thing every time.</li>
          <li>It has to be done for many things. A step for each one doesn’t skip any.</li>
          <li>It goes wrong often. You can see that step’s answer, and run only that one again.</li>
          <li>It is easy. A cheaper model can do it.</li>
        </ul>
      </div>
    </details>
  );
  const start = (
    <>
        <section aria-label="Ready-made agents">
          <h3 className="text-sm font-semibold text-gray-900">Start from a ready-made one</h3>
          <p className="mb-2 mt-0.5 text-xs text-gray-500">Pick one to look inside. You can change all of it before you add it. <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'templates' }))} className="text-primary hover:underline">See more on the Templates page</button></p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {starters.map((s) => (
              <button key={s.id} type="button" onClick={() => setStarting(s)} className={CARD}>
                <span className="block text-sm font-medium text-gray-900">{s.title}</span>
                <span className="mb-2 mt-0.5 block text-xs text-gray-500">{s.description}</span>
                <span className="block text-xs text-violet-700">{isOneAgent(s) ? 'One agent' : `Pipeline: ${stepsOf(s.settings).map((step) => readable(step.id)).join(' → ')}`}</span>
              </button>
            ))}
          </div>
        </section>

        <section aria-label="Start a new one">
          <h3 className="mb-2 text-sm font-semibold text-gray-900">Start from nothing</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {([[ONE_AGENT, Bot], [EMPTY_AGENT, ListOrdered]] as const).map(([s, Icon]) => (
              <button key={s.id} type="button" onClick={() => setStarting(s)} className={CARD}>
                <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><Icon className="h-4 w-4 text-violet-600" /> {s.title}</span>
                <span className="mt-0.5 block text-xs text-gray-500">{s.description}</span>
              </button>
            ))}
            <button type="button" onClick={() => setStarting('canvas')} className={CARD}>
              <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><Workflow className="h-4 w-4 text-violet-600" /> Draw it</span>
              <span className="mt-0.5 block text-xs text-gray-500">Drag steps onto a canvas, join them, and drop on the things they can use.</span>
            </button>
            <button type="button" onClick={() => setStarting('describe')} className={CARD}>
              <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><Sparkles className="h-4 w-4 text-violet-600" /> Describe it</span>
              <span className="mt-0.5 block text-xs text-gray-500">Say what it should do in your own words, and AI sets it up.</span>
            </button>
          </div>
        </section>

        <section aria-label="Bring one over">
          <h3 className="mb-2 text-sm font-semibold text-gray-900">Bring over something you have</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <button type="button" onClick={() => setBringing('claude')} className={CARD}>
              <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><CalendarClock className="h-4 w-4 text-violet-600" /> Bring over a scheduled task</span>
              <span className="mt-0.5 block text-xs text-gray-500">Turn a scheduled task from Claude, ChatGPT, Gemini or Mistral Vibe into an agent here: every run is kept, its answer can be checked, and you hear when it goes wrong.</span>
            </button>
            <button type="button" onClick={() => setSkill(true)} className={CARD}>
              <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><BookOpenCheck className="h-4 w-4 text-violet-600" /> Bring over a skill</span>
              <span className="mt-0.5 block text-xs text-gray-500">Turn a skill you wrote for Claude into an agent here: try it on examples, improve it, compare AIs, and run it by itself.</span>
            </button>
          </div>
        </section>
    </>
  );
  const windows = (
    <>
      {skill && <SkillDialog onClose={() => setSkill(false)} onReady={(starter) => { setSkill(false); setStarting(starter); }} />}
      {bringing && <ClaudeTaskDialog from={bringing} onClose={() => setBringing(null)} onReady={(starter) => { setBringing(null); setStarting(starter); }} />}
      {starting && <AgentPipelineBuilder startWith={starting === 'describe' ? null : starting === 'canvas' ? EMPTY_AGENT : starting} onCanvas={starting === 'canvas'} onClose={() => setStarting(null)} onAdded={() => onShowOnMap()} />}
    </>
  );
  // One thing at a time: the agents that are there, or a new one.
  if (picking && agents.length > 0) return (
    <div className="h-full overflow-y-auto bg-gray-50 [scrollbar-gutter:stable]">
      <div className="px-8 pt-6"><BackButton to="Agents" onClick={() => setPicking(false)} /></div>
      <PageHeader title="New agent" about="Pick a ready-made one, or start your own." className="px-8 pt-4" />
      <div className="px-8 pb-6">{howTheyWork}</div>
      <div className="space-y-6 px-8 pb-8">{start}</div>
      {windows}
    </div>
  );
  return (
    <div className="h-full overflow-y-auto bg-gray-50 [scrollbar-gutter:stable]">
      <div className="space-y-6 px-8 py-6">
        <div>
          <PageHeader title="Agents" about={agents.length ? <AgentsTotals agents={saves} history={history} reading={reading} days={days} /> : 'Each one reads something, thinks about it, and saves its answer in your project.'} className="">
            {agents.length > 0 && <PeriodPicker days={days} onChange={setDays} />}
            {agents.length > 0 && <button type="button" onClick={() => setPicking(true)} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-accent"><Plus className="h-4 w-4" /> New agent</button>}
          </PageHeader>
          {!agents.length && howTheyWork}
        </div>

        <AgentApprovals projectId={currentProject.id} />

        {(agents.length > 0 || known > 0) && (
          <div role="tablist" aria-label="Agents, and what they know" className="flex gap-x-5 border-b border-gray-200">
            {([['agents', 'Your agents', agents.length], ['know', 'What they know', known]] as const).map(([t, label, n]) => (
              <button key={t} type="button" role="tab" id={`agents-tab-${t}`} aria-selected={tab === t} aria-controls={`agents-part-${t}`} onClick={() => setTab(t)}
                className={`-mb-px border-b-2 px-1 pb-2 text-sm ${tab === t ? 'border-violet-600 font-medium text-gray-900' : 'border-transparent text-gray-600 hover:text-gray-900'}`}>{label}{n > 0 && <span className="ml-1.5 text-xs font-normal text-gray-500">{n}</span>}</button>
            ))}
          </div>
        )}

        <div role="tabpanel" id="agents-part-agents" aria-labelledby="agents-tab-agents" hidden={tab !== 'agents'} className="space-y-6">
          {!agents.length ? start : (
            <ul className={`grid grid-cols-1 items-start gap-3 ${agents.length > 1 ? 'xl:grid-cols-2' : ''}`}>
              {agents.map((agent) => {
                const name = nameOf(agent);
                return (
                  <li key={agent.id} className="min-w-0 rounded-lg border border-gray-200 bg-white p-4">
                    <div className="mb-3 flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-xs text-gray-500"><button type="button" onClick={() => setOpen(agent.id)} className="block max-w-full truncate text-sm font-medium text-gray-900 hover:underline">{name}</button><AgentLine history={history?.[`${agent.id}::${name}`]} days={days} ratings={ratings?.[madeBy(agent.attributes ?? {})[0]]} /></span>
                      {buttons(agent, name)}
                    </div>
                    <Look small projectId={currentProject.id} attributes={agent.attributes ?? NOTHING} />
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Not read until it is looked at. */}
        {tab === 'know' && <div role="tabpanel" id="agents-part-know" aria-labelledby="agents-tab-know"><WhatAgentsKnow agents={agents.map((a) => ({ name: nameOf(a), attributes: a.attributes ?? NOTHING }))} days={days} onOpen={onOpenAsset} onChange={(c) => onEdit(c as any)} /></div>}
      </div>
      {windows}
      {chat}
    </div>
  );
}
