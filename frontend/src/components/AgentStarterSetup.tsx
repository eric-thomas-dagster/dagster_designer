import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { startsItself } from '@/lib/agentTriggers';
import { ADDING_HINT, addStep } from '@/lib/addStep';
import { canChangeDoer, withLooker } from '@/lib/doneBy';
import { changeFlowStep, flowProblem, readable, stepsOf, toId } from '@/lib/agentFlow';
import { installBatch } from '@/lib/installViaCli';
import { libraryProblem, RUNS, runsOf, saveTool, toolFor, toolSettings, usesTool } from '@/lib/agentLookups';
import { agentProblems, showAgentProblem } from '@/lib/agentProblems';
import { ownSettings, planSlack, slackProblem, usesSlack } from '@/lib/agentSlack';
import { pullsTool, startFrom, type AgentStarter } from '@/lib/agentStarters';
import { freeName, takenNames } from '@/lib/documentSources';
import { friendlyError } from '@/lib/friendlyError';
import { daysOfSource, madeFirst } from '@/lib/readsFrom';
import { madeBy } from './AgentRun';
import { BackButton } from './BackButton';
import { ENVIRONMENT_SINCE, needsEnvironment } from '@/lib/agentEnvironment';
import { claudeStepSince, CLOUD_SINCE } from '@/lib/claudeStep';
import { needsNewSteps, sinceOf } from '@/lib/programStep';
import { PULLS_SINCE } from '@/lib/workPlace';
import { AgentFlowEditor } from './AgentFlowEditor';
import { ChatBotSetup } from './ChatBotSetup';
import { FlowOutput, useSaveSlackAgent, useSlackConnection } from './AgentSlack';
import { useFirstModel } from './KnowledgeFields';
import { useClaudeModel } from '@/hooks/useClaudeHere';
import { asksClaudeCode, CLAUDE_MODEL_SINCE } from '@/lib/claudeCodeModel';
import { TaskSetup } from './TaskSetup';
import { connectionsApi, projectsApi } from '@/services/api';
import { LiveAgent } from '@/lib/liveAgent';
import { liveAgentItems } from '@/lib/liveAgentItems';
import { saveLivePipeline } from '@/lib/livePipeline';
import { NewOnPlus, placeName, type LivePlace } from '@/lib/livePlace';
import { inPlace } from '@/lib/pipelines';
import { LivePlaceField } from './LivePlaceField';
import { notify } from './Notifications';

/** A ready-made agent, open for changes before it's added. */
export function AgentStarterSetup({ starter, onBack, onDone, at, onCanvas = false }: { starter: AgentStarter; onBack: () => void; /** Where it goes, in a project on Dagster+. */ at: LivePlace; onDone: (where?: 'sandbox' | 'draft') => void; /** Opens as a drawing. */ onCanvas?: boolean }) {
  const { currentProject, loadProject } = useProjectStore();
  const components = currentProject?.components ?? [];
  const taken = useMemo(() => {
    const names = currentProject ? takenNames(currentProject) : new Set<string>();
    currentProject?.components.forEach((c) => { if (c.attributes?.asset_name_prefix) names.add(String(c.attributes.asset_name_prefix)); });
    return names;
  }, [currentProject]);
  const slack = useSlackConnection();
  const saveSlackAgent = useSaveSlackAgent();
  const [name, setName] = useState(() => readable(freeName(starter.name, taken)));
  const claude = useClaudeModel(currentProject?.id);
  const first = useFirstModel(components, claude.ready);
  const usualModel = first;
  const begin = (): Record<string, any> => {
    const start = startFrom(starter, first);
    if (start.source?.kind === 'slack') start.source = { ...start.source, connection: slack };
    const uses = [...(starter.runs ? [toolSettings(components, RUNS).mcp_server_resource_key] : []), ...(starter.pulls ? [pullsTool(components).name] : [])];
    if (!uses.length) return start;
    return { ...start, steps: stepsOf(start).map((s) => (['tool_use_loop', 'claude_code'].includes(s.op) ? { ...s, ...withLooker(s, { mcp_servers: uses.map((server_resource_key) => ({ server_resource_key })) }) } : s)) };
  };
  const [settings, setSettings] = useState(begin);
  // Whether Claude Code is here, and which keys are saved, can be known a moment later. What was changed by then stays.
  const untouched = useRef(settings);
  useEffect(() => {
    if (settings !== untouched.current) return;
    untouched.current = begin();
    setSettings(untouched.current);
  }, [first.provider, first.connection]); // eslint-disable-line react-hooks/exhaustive-deps
  /** One that looks after the project tells people about it, and somebody may ask more. */
  const watches = !!(starter.runs || starter.pulls) && !starter.chat && starter.settings.source?.kind !== 'slack';
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  const id = toId(name);
  const outputs = stepsOf(settings).map((s) => `${id}_${s.id}`);
  const reads = settings.source?.kind === 'upstream_asset' ? String(settings.source.upstream_asset_key ?? '') : '';
  // Picked while another project was chosen.
  const elsewhere = at.live && reads && !at.seen?.graph.nodes.some((n: any) => n.data?.asset_key === reads) ? `"${reads}" isn't in ${placeName(at.place)}. Pick what it reads again.` : null;
  const problem = at.unpicked ? at.unpicked : !id ? 'Give it a name.' : !saving && (taken.has(id) || outputs.some((o) => taken.has(o))) ? 'Something in this project has this name already.' : elsewhere ?? flowProblem(settings) ?? slackProblem(settings);

  // A chat bot's own form is what asks for things there.
  const shows = !!problem && !starter.chat && agentProblems(settings, !watches).some((p) => p.text === problem);

  const add = async () => {
    if (!currentProject || problem || saving) return;
    setSaving(true);
    let madeTool: string | null = null;
    try {
      if (at.live) {
        const there = (await connectionsApi.live(currentProject.id)).connections.filter((c) => c.code_location === at.place).map((c) => c.name);
        const items = liveAgentItems({ project: inPlace(currentProject, at.place), id, settings, model: usualModel, there, pulls: starter.pulls, schedule: starter.schedule });
        const where = await saveLivePipeline({ projectId: currentProject.id, deployment: currentProject.dagster_plus_deployment, place: at.place, title: readable(id), items, on: true, say: setProgress });
        notify.success(where === 'draft' ? `Saved "${readable(id)}" as a draft. Open its pull request when it looks right.` : `Added "${readable(id)}" to your sandbox.`);
        if (where === 'sandbox') void loadProject(currentProject.id);
        onDone(where);
        return;
      }
      const runs = toolSettings(components, RUNS).mcp_server_resource_key;
      const looksAtRuns = stepsOf(settings).some((s) => [s, ...(s.specialists ?? [])].some((c) => usesTool(c, runs)));
      const about = runsOf(currentProject);
      if (looksAtRuns && (!toolFor(components, RUNS) || (starter.runs && about.settings.definitions_module && !toolFor(components, RUNS)!.definitions_module))) {
        const old = await libraryProblem(currentProject.id);
        if (old) throw new Error(old.message);
        await saveTool(currentProject.id, components, about);
      }
      if (starter.pulls) {
        const tool = pullsTool(components, settings.source);
        if (!tool.settings) throw new Error('It reads pull requests, so what starts it has to be a pull request.');
        const saved = await addStep(currentProject.id, 'github_pr_tools', tool.settings);
        if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
        madeTool = tool.name;
      }
      const byClaude = stepsOf(settings).filter((s) => s.op === 'claude_code');
      if (byClaude.length) {
        const old = await libraryProblem(currentProject.id, claudeStepSince(byClaude.find((s) => s.claude_account_folder)?.claude_account_folder));
        if (old) throw new Error(old.message);
      }
      if (stepsOf(settings).some((s) => needsEnvironment(s) || s.repository !== undefined)) {
        const old = await libraryProblem(currentProject.id, stepsOf(settings).some((s) => s.repository_pull_requests) ? PULLS_SINCE : ENVIRONMENT_SINCE);
        if (old) throw new Error(old.message);
      }
      if (stepsOf(settings).some((s) => s.op === 'claude_cloud_task')) {
        const old = await libraryProblem(currentProject.id, CLOUD_SINCE);
        if (old) throw new Error(old.message);
      }
      if (asksClaudeCode(settings)) {
        const old = await libraryProblem(currentProject.id, CLAUDE_MODEL_SINCE);
        if (old) throw new Error(old.message);
      }
      if (needsNewSteps(stepsOf(settings))) {
        const old = await libraryProblem(currentProject.id, sinceOf(stepsOf(settings)));
        if (old) throw new Error(old.message);
      }
      const plain = ownSettings(settings);
      const days = starter.schedule ? daysOfSource(currentProject, settings) : {}, first = starter.schedule ? madeFirst(currentProject, settings) : [];
      const schedule = starter.schedule && { component_id: 'cron_schedule', instance_name: `${id}_schedule`, needs_version: '0.10.209',
        attributes: { execution_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...starter.schedule, ...(starter.schedule.partition_type ? days : {}), schedule_name: `${id}_schedule`, asset_keys: [...first, ...(usesSlack(settings) ? planSlack(components, { asset_name_prefix: id, ...settings }).runs : madeBy({ asset_name_prefix: id, ...settings }))] } };
      let warning: string | null | undefined;
      if (schedule && !usesSlack(settings)) {
        // Together: the project is loaded once, and when one of them can't be added neither is.
        const done = await installBatch(currentProject.id, [{ component_id: 'agentic_pipeline', instance_name: id, attributes: { asset_name_prefix: id, ...plain, ...days } }, schedule], setProgress);
        const failed = done.results.find((r) => !r.ok);
        if (done.rolled_back || failed) throw new Error(done.error || failed?.error || done.validation_error || "Dagster couldn't load it.");
        warning = done.dependencies?.failed;
      } else {
        const saved = usesSlack(settings) ? await saveSlackAgent(id, { asset_name_prefix: id, ...settings }, undefined, setProgress)
          : await addStep(currentProject.id, 'agentic_pipeline', { name: id, asset_name_prefix: id, ...plain });
        if (!saved) return;
        if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
        warning = saved.dependency_warning;
        if (schedule) {
          setProgress('Adding its schedule…');
          try {
            const done = await installBatch(currentProject.id, [schedule], setProgress);
            const failed = done.results.find((r) => !r.ok);
            if (done.rolled_back || failed) throw new Error(done.error || failed?.error || done.validation_error || "Dagster couldn't load it.");
          } catch (e) { notify.problem(e, { title: 'The agent was added, but not its schedule. Add one under Schedules & triggers' }); }
        }
      }
      await loadProject(currentProject.id);
      if (warning) notify.problem(warning, { title: 'Added, but not ready to run' });
      else notify.success(settings.source?.kind === 'slack' ? `Added "${id}". While Dagster is running, it answers in Slack within a minute.` : startsItself(settings) ? `Added "${id}". While Dagster is running, it starts by itself.` : starter.schedule?.default_status === 'RUNNING' && !first.length ? `Added "${id}". While Dagster is running, it runs by itself. You can change when under Schedules & triggers.` : first.length ? `Added "${id}". Its schedule also refreshes what it reads: ${first.slice(0, 3).join(', ')}${first.length > 3 ? ' and more' : ''}.` : `Added "${id}". Run it to see what it says.`);
      onDone();
    } catch (e: any) {
      if (madeTool) await projectsApi.deleteComponentInstance(currentProject.id, madeTool, { cascade: false }).catch(() => undefined);
      const f = friendlyError(e?.message ?? String(e));
      notify.error(`It wasn't added. ${[f.summary, f.hint].filter(Boolean).join(' ')}`);
    } finally {
      setSaving(false);
    }
  };

  const addButton = (
    <button type="button" onClick={add} disabled={!!problem || saving} title={problem ?? undefined} className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
      {saving ? <><Loader2 className="h-4 w-4 animate-spin" /> Adding…</> : <><Check className="h-4 w-4" /> {at.byPullRequest ? 'Save as a draft' : 'Add'}</>}
    </button>
  );
  const editor = (
    <AgentFlowEditor output={!watches} attributes={{ asset_name_prefix: id, ...settings }} onChange={({ asset_name_prefix: _own, ...next }) => setSettings(next)} startOnCanvas={onCanvas}
      canvasAction={(
        <>
          <input aria-label="Name" value={name} disabled={saving} onChange={(e) => setName(e.target.value)} className="w-40 rounded-md border border-gray-300 px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500" />
          {addButton}
        </>
      )} />
  );
  return (
    <LiveAgent.Provider value={at.live ? at.place : null}><NewOnPlus.Provider value={at.live}>
      <fieldset disabled={saving} className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
        <BackButton to="All agents" onClick={onBack} />
        <div>
          <h3 className="text-sm font-semibold text-gray-900">{starter.title}</h3>
          <p className="text-sm text-gray-500">{starter.description}</p>
        </div>
        <label className="block text-xs font-semibold text-gray-700">Name
          <input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-blue-500" />
        </label>
        <LivePlaceField at={at} />
        {starter.id === 'claude_task' && stepsOf(settings)[0] && canChangeDoer(stepsOf(settings)[0]) && <TaskSetup step={stepsOf(settings)[0]} set={(change) => setSettings((now) => changeFlowStep(now, stepsOf(now)[0].id, change))} />}
        {watches && <FlowOutput attributes={settings} onChange={setSettings} framed />}
        {starter.chat && !onCanvas ? (
          <>
            <ChatBotSetup attributes={{ asset_name_prefix: id, ...settings }} onChange={(change) => setSettings((now) => { const { asset_name_prefix: _own, ...next } = change({ asset_name_prefix: id, ...now }); return next; })} />
            <details>
              <summary className="cursor-pointer select-none text-sm text-gray-600 hover:text-gray-900">Try it, or change its instructions and steps</summary>
              <div className="mt-3">{editor}</div>
            </details>
          </>
        ) : editor}
      </fieldset>
      <div className="flex items-center justify-end gap-3 border-t border-gray-200 px-6 py-4">
        <span role="status" className="mr-auto text-xs text-gray-500">{saving ? progress ?? ADDING_HINT : problem}{shows && !saving && <> <button type="button" onClick={() => showAgentProblem(problem!)} className="text-primary hover:underline">Show me</button></>}</span>
        {addButton}
      </div>
    </NewOnPlus.Provider></LiveAgent.Provider>
  );
}
