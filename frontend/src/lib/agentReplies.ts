/**
 * Answering people who write under a message an agent posted by itself, such as a report. The agent that listens in that channel does it,
 * or a new one, so it holds for everything posted there. On screen it is `answers` of `slack_reply` and of `sends.teams` (openSlack fills it in).
 */
import type { ModelChoice } from '../components/KnowledgeFields';
import { addStep } from './addStep';
import { modelOf, stepsOf, type Step } from './agentFlow';
import { RUNS, runsOf, saveTool, toolFor, toolSettings } from './agentLookups';
import { sendsOf } from './agentSends';
import { followsOwn, listenerOf, openSlack, saveAgentWithSlack, type SlackReply } from './agentSlack';
import { AGENT_TEMPLATES, startFrom } from './agentStarters';
import { TABLES_TOOL } from './agentTables';
import { extractComponentId } from './componentId';
import { freeName, takenNames } from './documentSources';
import { doneBy, lookerOf, withTicked } from './doneBy';

type Settings = Record<string, any>;
interface Component { id: string; component_type: string; attributes?: Settings }

interface Place { app: 'Slack' | 'Teams'; channel: string; on: boolean; source: Settings }
/** Every channel it posts in by itself, and whether replies there are to be answered. */
export function placesOf(view: Settings): Place[] {
  const reply = (view.slack_reply || undefined) as SlackReply | undefined, teams = sendsOf(view)?.teams;
  return [
    ...(reply?.channel && view.source?.kind !== 'slack' ? [{ app: 'Slack' as const, channel: reply.channel, on: !!reply.answers, source: { kind: 'slack', connection: reply.connection, channels: [reply.channel], listens: 'mention', replies: true } }] : []),
    ...(teams?.app && teams.channel ? [{ app: 'Teams' as const, channel: teams.channel, on: !!teams.answers, source: { kind: 'event', event: 'teams', settings: { resource_key: teams.connection, teams_team_id: teams.team, teams_channel_id: teams.channel, follow_up_own_messages: true } } }] : []),
  ];
}

export interface ReplyChange { place: Place; listener?: Component; on: boolean }
/** What has to change in the project for it. Turned off only where it was on for this agent: somebody else's channel is left alone. */
export function replyChanges(components: Component[], view: Settings, before?: Settings): ReplyChange[] {
  const was = before ? placesOf(openSlack(components, before)) : [];
  return placesOf(view).flatMap((place): ReplyChange[] => {
    const listener = listenerOf(components, place.channel), follows = !!listener?.attributes?.follow_up_own_messages;
    if (place.on) return follows ? [] : [{ place, listener, on: true }];
    return follows && was.some((w) => w.on && w.app === place.app && w.channel === place.channel) ? [{ place, listener, on: false }] : [];
  });
}

/** Tools that only read. Anybody in the channel can ask for something, so one that can change things doesn't come along. */
const READING = ['dagster_instance_tools', 'knowledge_search_server', 'knowledge_graph_search_server', TABLES_TOOL];
export function readingTools(components: Component[], view: Settings): string[] {
  const used = stepsOf(view).flatMap((s) => [s, ...(s.executor ? [s.executor] : []), ...(s.specialists ?? [])]).flatMap((s: Settings) => [...(lookerOf(s).mcp_servers ?? []), ...(s.server ? [s.server] : [])]).map((m: Settings) => m?.server_resource_key);
  const kind = (key: string) => components.filter((c) => c.attributes?.mcp_server_resource_key === key).map((c) => extractComponentId(c.component_type));
  const keys = [...new Set(used.filter(Boolean) as string[])];
  // What a pull request did shows in the runs after it.
  const runs = keys.some((k) => kind(k).includes('github_pr_tools')) ? [toolSettings(components, RUNS).mcp_server_resource_key] : [];
  return [...new Set([...keys.filter((k) => kind(k).some((t) => READING.includes(t))), ...runs])];
}

const PROMPT = (app: string, looks: boolean) => `This is a ${app} conversation, oldest message first. It usually starts with a message you posted yourself, such as a report. Answer the last question somebody asked you, from what is in the conversation${looks ? ' and what you look up. Look things up when the answer is not in it, more than once if you need to' : ''}. If you don't know, say so. Keep it short: a few sentences or a short list.`;

/** The agent that answers, done by whoever does the one that posts. */
export function answererFor(components: Component[], view: Settings, place: Pick<Place, 'app' | 'source'>, model: ModelChoice): Settings {
  const start = startFrom(AGENT_TEMPLATES.find((t) => t.id === 'slack')!, modelOf(view).model ? modelOf(view) : model);
  const tools = readingTools(components, view);
  const [first] = stepsOf(start);
  const step = { ...first, system_prompt: PROMPT(place.app, tools.length > 0), mcp_servers: tools.map((server_resource_key) => ({ server_resource_key })) } as Step;
  const own = stepsOf(view).find((s) => ['claude_code', 'codex', 'vibe'].includes(s.op));
  const others = own && !modelOf(view).model;
  const doer = others ? { ...doneBy(step, own.op).step, ...Object.fromEntries(['model', 'claude_account_folder', 'api_key_env_var'].flatMap((k) => (own[k] ? [[k, own[k]]] : []))) } as Step : withTicked(step, {});
  return { ...start, ...(view.llm_resource_key && !others ? { llm_resource_key: view.llm_resource_key } : {}), steps: [doer], source: place.source, slack_reply: place.app === 'Slack' && { step: doer.id, connection: place.source.connection } };
}

interface Project { id: string; components: Component[]; graph: { nodes: any[] }; root_module?: string | null; is_imported?: boolean }
/** Makes the project as `view` says. `read` gives the project as it is now, and is asked again after each change. */
export async function saveReplies(read: () => Promise<Project>, changes: ReplyChange[], view: Settings, model: ModelChoice): Promise<void> {
  const ok = (saved: { assets_regenerated?: boolean; regenerate_error?: string | null }) => { if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it."); };
  for (const { place, listener, on } of changes) {
    let project = await read();
    if (listener) {
      const { follow_up_own_messages: _on, follow_up_window_minutes, ...rest } = listener.attributes ?? {};
      const follow = !on ? {} : place.app === 'Slack' ? followsOwn(true, listener.attributes) : { ...(follow_up_window_minutes !== undefined ? { follow_up_window_minutes } : {}), follow_up_own_messages: true };
      ok(await addStep(project.id, extractComponentId(listener.component_type), { ...rest, ...follow, name: listener.id }, true));
      continue;
    }
    const runs = toolSettings(project.components, RUNS).mcp_server_resource_key;
    if (readingTools(project.components, view).includes(runs) && !toolFor(project.components, RUNS)) {
      await saveTool(project.id, project.components, runsOf(project));
      project = await read();
    }
    const name = freeName(`${place.app.toLowerCase()}_helper`, takenNames(project));
    ok(await saveAgentWithSlack(project.id, project.components, name, { ...answererFor(project.components, view, place, model), asset_name_prefix: name }));
  }
}
