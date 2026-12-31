import { useMemo, useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { startsItself } from '@/lib/agentTriggers';
import { ADDING_HINT, addStep } from '@/lib/addStep';
import { canChangeDoer } from '@/lib/doneBy';
import { changeFlowStep, flowProblem, modelOf, stepsOf, toId } from '@/lib/agentFlow';
import { installBatch } from '@/lib/installViaCli';
import { libraryProblem, RUNS, runsOf, saveTool, toolFor, toolSettings, usesTool } from '@/lib/agentLookups';
import { sendsOf } from '@/lib/agentSends';
import { extractComponentId } from '@/lib/componentId';
import { followsOwn, isChannelId, listenerOf, ownSettings, planSlack, REPLIES_LIBRARY, saveAgentWithSlack, slackProblem, usesSlack } from '@/lib/agentSlack';
import { AGENT_TEMPLATES, pullsTool, startFrom, type AgentStarter } from '@/lib/agentStarters';
import { freeName, takenNames } from '@/lib/documentSources';
import { friendlyError } from '@/lib/friendlyError';
import { daysOfSource, madeFirst } from '@/lib/readsFrom';
import { madeBy } from './AgentRun';
import { BackButton } from './BackButton';
import { ENVIRONMENT_SINCE, needsEnvironment } from '@/lib/agentEnvironment';
import { claudeStepSince, CLOUD_SINCE } from '@/lib/claudeStep';
import { needsNewSteps, PROGRAM_SINCE } from '@/lib/programStep';
import { PULLS_SINCE } from '@/lib/workPlace';
import { AgentFlowEditor } from './AgentFlowEditor';
import { FlowOutput, useSaveSlackAgent, type Answers, useSlackConnection } from './AgentSlack';
import { firstModel } from './KnowledgeFields';
import { TaskSetup } from './TaskSetup';
import { projectsApi } from '@/services/api';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { confirmDialog, notify } from './Notifications';

/** A ready-made agent, open for changes before it's added. */
export function AgentStarterSetup({ starter, onBack, onDone, onCanvas = false }: { starter: AgentStarter; onBack: () => void; onDone: () => void; /** Opens as a drawing. */ onCanvas?: boolean }) {
  const { currentProject, loadProject } = useProjectStore();
  const components = currentProject?.components ?? [];
  const taken = useMemo(() => {
    const names = currentProject ? takenNames(currentProject) : new Set<string>();
    currentProject?.components.forEach((c) => { if (c.attributes?.asset_name_prefix) names.add(String(c.attributes.asset_name_prefix)); });
    return names;
  }, [currentProject]);
  const slack = useSlackConnection();
  const saveSlackAgent = useSaveSlackAgent();
  const update = useUpgradeLibrary(currentProject?.id);
  const [name, setName] = useState(() => freeName(starter.name, taken));
  const [settings, setSettings] = useState<Record<string, any>>(() => {
    const start = startFrom(starter, firstModel(components));
    if (start.source?.kind === 'slack') start.source = { ...start.source, connection: slack };
    const uses = [...(starter.runs ? [toolSettings(components, RUNS).mcp_server_resource_key] : []), ...(starter.pulls ? [pullsTool(components).name] : [])];
    if (!uses.length) return start;
    return { ...start, steps: stepsOf(start).map((s) => (s.op === 'tool_use_loop' ? { ...s, mcp_servers: uses.map((server_resource_key) => ({ server_resource_key })) } : s)) };
  });
  /** One that looks after the project tells people about it, and somebody may ask more. */
  const watches = !!(starter.runs || starter.pulls) && starter.settings.source?.kind !== 'slack';
  const [answers, setAnswers] = useState<Answers>({});
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  const id = toId(name);
  const outputs = stepsOf(settings).map((s) => `${id}_${s.id}`);
  const problem = !id ? 'Give it a name.' : !saving && (taken.has(id) || outputs.some((o) => taken.has(o))) ? 'Something in this project has this name already.' : flowProblem(settings) ?? slackProblem(settings)
    ?? (answers.slack && settings.slack_reply && !isChannelId(String((settings.slack_reply || {}).channel ?? '')) ? 'To answer replies, pick the channel from the list.' : null);

  /** Somebody who writes under the message gets an answer from the agent that listens in that channel, or from a new one. */
  const answerReplies = async (channel: string, source: Record<string, any>) => {
    const slackIn = source.kind === 'slack', app = slackIn ? 'Slack' : 'Teams';
    const project = useProjectStore.getState().currentProject!;
    const there = listenerOf(project.components, channel);
    if (there) {
      if (there.attributes?.follow_up_own_messages) return;
      const saved = await addStep(project.id, extractComponentId(there.component_type), { ...there.attributes, ...(slackIn ? followsOwn(true, there.attributes) : { follow_up_own_messages: true }), name: there.id }, true);
      if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
    } else {
      const start = startFrom(AGENT_TEMPLATES.find((t) => t.id === 'slack')!, modelOf(settings).model ? modelOf(settings) : firstModel(project.components));
      const runs = toolSettings(project.components, RUNS).mcp_server_resource_key;
      if (!toolFor(project.components, RUNS)) await saveTool(project.id, project.components, runsOf(project));
      const name = freeName(`${app.toLowerCase()}_helper`, takenNames(project));
      const saved = await saveAgentWithSlack(project.id, useProjectStore.getState().currentProject!.components, name, { ...start, asset_name_prefix: name,
        source, slack_reply: slackIn && { step: stepsOf(start)[0].id, connection: source.connection },
        steps: stepsOf(start).map((s) => ({ ...s, system_prompt: String(s.system_prompt ?? '').replace(/\bSlack\b/g, app), mcp_servers: [{ server_resource_key: runs }] })) });
      if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
    }
    await loadProject(project.id);
  };

  const add = async () => {
    if (!currentProject || problem || saving) return;
    setSaving(true);
    let madeTool: string | null = null;
    try {
      if (answers.slack || answers.teams) {
        const old = await libraryProblem(currentProject.id, REPLIES_LIBRARY);
        if (old && !old.canUpdate) throw new Error(old.message);
        if (old && !(await confirmDialog(`${old.message}\n\nUpdate it now? Your other steps keep working.`, { title: 'Library update needed' }))) return;
        if (old) await update.mutateAsync();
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
      if (needsNewSteps(stepsOf(settings))) {
        const old = await libraryProblem(currentProject.id, PROGRAM_SINCE);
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
        const saved = usesSlack(settings) ? await saveSlackAgent(id, { asset_name_prefix: id, ...settings })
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
      if (answers.slack || answers.teams) {
        setProgress('Setting up who answers replies…');
        const { connection, channel } = settings.slack_reply || {}, teams = sendsOf(settings)?.teams;
        try {
          if (answers.slack) await answerReplies(channel, { kind: 'slack', connection, channels: [channel], listens: 'mention', replies: true });
          if (answers.teams && teams?.app) await answerReplies(teams.channel!, { kind: 'event', event: 'teams', settings: { resource_key: teams.connection, teams_team_id: teams.team, teams_channel_id: teams.channel, follow_up_own_messages: true } });
        } catch (e) { notify.problem(e, { title: "The agent was added, but it can't answer replies yet" }); }
      }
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
      {saving ? <><Loader2 className="h-4 w-4 animate-spin" /> Adding…</> : <><Check className="h-4 w-4" /> Add</>}
    </button>
  );
  return (
    <>
      <fieldset disabled={saving} className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
        <BackButton to="All agents" onClick={onBack} />
        <div>
          <h3 className="text-sm font-semibold text-gray-900">{starter.title}</h3>
          <p className="text-sm text-gray-500">{starter.description}</p>
        </div>
        <label className="block text-xs font-semibold text-gray-700">Name
          <input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-blue-500" />
        </label>
        {starter.id === 'claude_task' && stepsOf(settings)[0] && canChangeDoer(stepsOf(settings)[0]) && <TaskSetup step={stepsOf(settings)[0]} set={(change) => setSettings((now) => changeFlowStep(now, stepsOf(now)[0].id, change))} />}
        {watches && <FlowOutput attributes={settings} onChange={setSettings} answers={answers} onAnswers={setAnswers} />}
        <AgentFlowEditor output={!watches} attributes={{ asset_name_prefix: id, ...settings }} onChange={({ asset_name_prefix: _own, ...next }) => setSettings(next)} startOnCanvas={onCanvas}
          canvasAction={(
            <>
              <input aria-label="Name" value={name} disabled={saving} onChange={(e) => setName(e.target.value)} className="w-40 rounded-md border border-gray-300 px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500" />
              {addButton}
            </>
          )} />
      </fieldset>
      <div className="flex items-center justify-end gap-3 border-t border-gray-200 px-6 py-4">
        <span role="status" className="mr-auto text-xs text-gray-500">{saving ? progress ?? ADDING_HINT : problem}</span>
        {addButton}
      </div>
    </>
  );
}
