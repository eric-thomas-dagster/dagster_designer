/** A new agent for a project on Dagster+: every step that has to be in its pull request. Nothing is read from a project on this computer, because there is none. */
import type { BatchInstallItem } from './installViaCli';
import type { Project } from '@/types';
import { needsEnvironment, ENVIRONMENT_SINCE } from './agentEnvironment';
import { stepsOf } from './agentFlow';
import { FILES, FILES_LIBRARY, isOlder, RUNS, toolSettings, usesTool, type Lookup } from './agentLookups';
import { answererFor, replyChanges } from './agentReplies';
import { agentItems, planSlack, slackLibrary, usesSlack } from './agentSlack';
import { pullsTool } from './agentStarters';
import { asksClaudeCode, CLAUDE_MODEL_SINCE } from './claudeCodeModel';
import { claudeStepSince, CLOUD_SINCE } from './claudeStep';
import { freeName } from './documentSources';
import { needsNewSteps, sinceOf } from './programStep';
import { daysOfSource, madeFirst } from './readsFrom';
import { PULLS_SINCE } from './workPlace';
import type { ModelChoice } from '@/components/KnowledgeFields';

type Settings = Record<string, any>;

/** The oldest component library that can do all of this. Undefined: any of them. */
export function agentNeeds(settings: Settings): string | undefined {
  const steps = stepsOf(settings), byClaude = steps.filter((s) => s.op === 'claude_code');
  const all = [
    ...(usesSlack(settings) ? [slackLibrary(settings)] : []),
    ...(byClaude.length ? [claudeStepSince(byClaude.find((s) => s.claude_account_folder)?.claude_account_folder)] : []),
    ...(steps.some((s) => needsEnvironment(s) || s.repository !== undefined) ? [ENVIRONMENT_SINCE] : []),
    ...(steps.some((s) => s.repository_pull_requests) ? [PULLS_SINCE] : []),
    ...(steps.some((s) => s.op === 'claude_cloud_task') ? [CLOUD_SINCE] : []),
    ...(asksClaudeCode(settings) ? [CLAUDE_MODEL_SINCE] : []),
    ...(needsNewSteps(steps) ? [sinceOf(steps)] : []),
    ...(uses(settings, FILES) ? [FILES_LIBRARY] : []),
  ].filter((v) => v && v !== '0');
  return all.reduce<string | undefined>((most, v) => (!most || isOlder(most, v) ? v : most), undefined);
}

const nameOfTool = (lookup: Lookup) => toolSettings([], lookup).mcp_server_resource_key;
const uses = (settings: Settings, lookup: Lookup) => stepsOf(settings).some((s) => [s, ...(s.specialists ?? [])].some((c) => usesTool(c, nameOfTool(lookup))));

export function liveAgentItems({ project, id, settings, model, there, pulls, schedule }: {
  /** The deployment, as the project it goes in sees it. */
  project: Project;
  id: string;
  settings: Settings;
  model: ModelChoice;
  /** The names of the connections that are there already. */
  there: string[];
  /** It reads pull requests. */
  pulls?: boolean;
  schedule?: Settings;
}): BatchInstallItem[] {
  const component = (component_id: string, { name, ...attributes }: Settings) => ({ id: String(name), component_type: `dagster_community_components.components.${component_id}.component.It`, attributes, component_id });
  const tools = [RUNS, FILES].filter((l) => uses(settings, l) && !there.includes(nameOfTool(l))).map((l) => component(l.tool, toolSettings([], l)));
  if (pulls) {
    const tool = pullsTool([], settings.source).settings;
    if (!tool) throw new Error('It reads pull requests, so what starts it has to be a pull request.');
    tools.push(component('github_pr_tools', tool));
  }
  const known = [...there.map((name) => ({ id: name, component_type: '', attributes: { resource_key: name } })), ...tools];
  const view: Settings = { asset_name_prefix: id, ...settings };
  const days = schedule ? daysOfSource(project, settings) : {};
  const needs = agentNeeds(settings);
  const agent = agentItems(known, id, { ...view, ...days }).map((i) => (i.component_id === 'agentic_pipeline' && needs ? { ...i, needs_version: needs } : i));
  // One more agent for each channel where it also answers what people say under its message.
  const taken = new Set([...project.graph.nodes.map((n) => String((n.data as any)?.asset_key || n.id)), ...known.map((c) => c.id), ...agent.map((i) => i.instance_name)]);
  const helpers = replyChanges([], view).flatMap(({ place }) => {
    const name = freeName(`${place.app.toLowerCase()}_helper`, taken);
    taken.add(name);
    return agentItems(known, name, { ...answererFor(known, view, place, model), asset_name_prefix: name });
  });
  return [
    ...tools.map(({ id: instance_name, component_id, attributes }) => ({ component_id, instance_name, attributes })),
    ...agent, ...helpers,
    ...(schedule ? [{ component_id: 'cron_schedule', instance_name: `${id}_schedule`, needs_version: '0.10.209', attributes: {
      execution_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...schedule, ...(schedule.partition_type ? days : {}), schedule_name: `${id}_schedule`,
      asset_keys: [...madeFirst(project, settings), ...(usesSlack(view) ? planSlack(known, view).runs : (view.outputs?.assets ?? stepsOf(view).map((s) => s.id)).map((s: string) => `${id}_${s}`))],
    } }] : []),
  ];
}
