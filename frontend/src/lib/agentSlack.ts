/**
 * Slack as what goes into an agent and where its answer goes. In the project that takes three more components around the
 * agent: a sensor that starts it when somebody writes, a tool that reads the message, and a step that posts the answer.
 * On screen it is `source: { kind: 'slack', … }` and `slack_reply: { … }` in the agent's own settings; `openSlack` makes those from
 * what is saved, and `saveAgentWithSlack` saves them as the components.
 */
import { projectsApi } from '../services/api';
import { addStep, type SavedStep } from './addStep';
import { explicit, INPUT, pointed, stepsOf, type Step } from './agentFlow';
import { extractComponentId } from './componentId';

type Settings = Record<string, any>;
interface Component { id: string; component_type: string; attributes?: Settings }

export interface SlackIn {
  kind: 'slack';
  /** The saved Slack connection. */
  connection?: string;
  /** Channel IDs. */
  channels?: string[];
  /** 'mention': when somebody mentions the bot. 'all': every new message. */
  listens?: 'mention' | 'all';
}
export interface SlackReply {
  /** The step whose result is posted. */
  step: string;
  /** Only needed when it isn't started from Slack. */
  connection?: string;
  channel?: string;
}

/** The step that reads the message. It is drawn as what goes in, not as a step. */
const READER = 'slack_message';
/** Whether a tool only reads the message for an agent that starts from Slack, so there is no choosing it. */
export const readsSlack = (components: Component[], tool: string): boolean => components.some((c) => stepsOf(c.attributes ?? {}).some((s) => s.op === 'mcp_call' && s.mcp_tool_name === 'get_thread' && s.server?.server_resource_key === tool));
const isReader = (s: Step) => s.op === 'mcp_call' && s.mcp_tool_name === 'get_thread' && !!s.server?.server_resource_key;

/** The first library whose Slack pieces all take a saved connection, and the first whose reply can post to a channel. */
export const SLACK_LIBRARY = '0.10.289';
export const SLACK_CHANNEL_LIBRARY = '0.10.293';

export const fromSlack = (a: Settings) => a.source?.kind === 'slack';
/** Whether these settings say so on screen; `slack_reply: false` is an agent whose reply was taken away. */
export const usesSlack = (a: Settings) => fromSlack(a) || !!a.slack_reply;

/** The components that connect this agent to Slack. */
interface Pieces { tools?: Component; sensor?: Component; reply?: Component }
export function slackPieces(components: Component[], agent: Settings): Pieces {
  const all = (id: string) => components.filter((c) => extractComponentId(c.component_type) === id);
  const made = new Set(stepsOf(agent).map((s) => `${agent.asset_name_prefix}_${s.id}`));
  const key = stepsOf(agent).find(isReader)?.server.server_resource_key;
  const reply = all('slack_reply').find((c) => made.has([c.attributes?.upstream_asset_key].flat()[0]));
  const started = (c: Component) => [c.attributes?.asset_selection].flat().some((k) => made.has(k));
  return {
    reply, sensor: all('slack_agent_request_sensor').find(started),
    tools: key ? all('slack_chat_tools').find((c) => c.attributes?.mcp_server_resource_key === key) : undefined,
  };
}

/** The agent's saved settings, with Slack as what goes in and out. */
export function openSlack(components: Component[], agent: Settings): Settings {
  if (usesSlack(agent) || 'slack_reply' in agent) return agent;
  const { sensor, reply } = slackPieces(components, agent);
  const reader = stepsOf(agent).find(isReader);
  const known = reader && sensor;
  const steps = known ? stepsOf(agent).filter((s) => s !== reader).map((s) => pointed(s, reader.id, [INPUT])) : agent.steps;
  const s = sensor?.attributes ?? {};
  const r = reply?.attributes ?? {};
  return known || reply ? {
    ...agent, steps,
    ...(known ? { source: { kind: 'slack', connection: s.resource_key, channels: s.slack_channel_ids ?? [s.slack_channel_id].filter(Boolean), listens: s.trigger_mode === 'mention' || !s.trigger_mode ? 'mention' : 'all' } } : {}),
    ...(reply ? { slack_reply: { step: String([r.upstream_asset_key].flat()[0]).slice(`${agent.asset_name_prefix}_`.length), connection: r.resource_key, channel: r.channel } } : {}),
  } : agent;
}

const filled = (settings: Settings) => Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined && v !== ''));

interface Plan { agent: Settings; tools: Settings | null; reply: Settings | null; sensor: Settings | null }
/** What to save for it: the agent's own settings, and those of each piece around it, or null for one it doesn't need. */
export function planSlack(components: Component[], view: Settings, had: Pieces = {}): Plan {
  const { slack_reply, ...agent } = view as Settings & { slack_reply?: SlackReply | false };
  const reply = slack_reply || undefined;
  const prefix = agent.asset_name_prefix;
  const taken = new Set(components.flatMap((c) => [c.id, c.attributes?.asset_name, c.attributes?.resource_key, c.attributes?.mcp_server_resource_key]).filter(Boolean));
  const free = (base: string) => { let name = base; for (let i = 2; taken.has(name); i++) name = `${base}_${i}`; return name; };
  const input = fromSlack(view) ? (view.source as SlackIn) : null;

  const toolName = had.tools?.id ?? free(`${prefix}_slack`);
  const server = had.tools?.attributes?.mcp_server_resource_key ?? toolName;
  let reader = READER;
  for (let i = 2; stepsOf(agent).some((s) => s.id === reader); i++) reader = `${READER}_${i}`;
  const saved: Settings = !input ? agent : {
    ...agent,
    // The message is read by the first step. This is only what it is handed, which it doesn't use.
    source: { kind: 'literal', text: 'A Slack message' },
    steps: [
      { id: reader, op: 'mcp_call', description: 'Reads the Slack message and the conversation it is part of.', source: INPUT, server: { server_resource_key: server }, mcp_tool_name: 'get_thread' },
      ...stepsOf(agent).map((s) => pointed(explicit(s), INPUT, [reader])),
    ],
  };

  const connection = input?.connection ?? reply?.connection;
  const replyName = had.reply?.id ?? free(`${prefix}_slack_reply`);
  const answered = !!reply && stepsOf(agent).some((s) => s.id === reply.step);
  return {
    agent: saved,
    tools: input ? filled({ ...had.tools?.attributes, name: toolName, resource_key: had.tools?.attributes?.resource_key ?? `${toolName}_thread`, mcp_server_resource_key: server, connection_resource_key: connection }) : null,
    reply: answered ? filled({
      ...had.reply?.attributes, name: replyName, asset_name: had.reply?.attributes?.asset_name ?? replyName, upstream_asset_key: `${prefix}_${reply.step}`, resource_key: connection,
      channel: input ? undefined : reply.channel?.trim(), group_name: agent.group_name || 'agents',
    }) : null,
    sensor: input ? filled({
      ...had.sensor?.attributes, name: had.sensor?.id ?? free(`${prefix}_slack_messages`), sensor_name: had.sensor?.attributes?.sensor_name ?? `${prefix}_slack_messages`,
      slack_channel_id: undefined, slack_channel_ids: input.channels, resource_key: connection, trigger_mode: input.listens ?? 'mention',
      // By name: working it out from the project would load the project again inside each of these.
      asset_selection: [...(saved.outputs?.assets ?? []).map((id: string) => `${prefix}_${id}`), ...(answered ? [had.reply?.attributes?.asset_name ?? replyName] : [])],
      default_status: had.sensor?.attributes?.default_status ?? 'RUNNING',
    }) : null,
  };
}

/** Why it can't be connected to Slack yet; null when it can, or needn't be. */
export function slackProblem(a: Settings): string | null {
  const reply = (a.slack_reply || undefined) as SlackReply | undefined;
  if (fromSlack(a)) {
    const s = a.source as SlackIn;
    if (!s.connection) return 'Pick the Slack connection it listens with.';
    if (!s.channels?.length) return 'Fill in the Slack channel it listens to.';
    const wrong = s.channels.find((c) => !isChannelId(c));
    if (wrong) return `"${wrong}" isn't a channel ID. They look like C0123ABCDEF.`;
  } else if (reply) {
    if (!reply.connection) return 'Pick the Slack connection it posts with.';
    if (!reply.channel?.trim()) return 'Fill in the Slack channel it posts to.';
  }
  if (reply && !stepsOf(a).some((s) => s.id === reply.step)) return 'Join a step to the Slack box, so it has something to post.';
  return null;
}
export const isChannelId = (text: string) => /^[CDG][A-Z0-9]{6,}$/.test(text);
/** Channel IDs as they're typed or pasted, also as the link Slack copies for a channel. */
export const channelsFrom = (text: string): string[] => [...new Set(text.split(/[\s,]+/).map((t) => t.match(/\/archives\/([A-Z0-9]+)/)?.[1] ?? t.trim()).filter(Boolean))];

/** Posts what this step makes, which then has to be saved in the project too. */
export function replyWith(a: Settings, step: string): Settings {
  const shown: string[] = a.outputs?.assets ?? [];
  return { ...a, slack_reply: { ...a.slack_reply, step }, outputs: { ...a.outputs, assets: shown.includes(step) ? shown : stepsOf(a).map((s) => s.id).filter((id) => id === step || shown.includes(id)) } };
}
export function withoutReply(a: Settings): Settings {
  return { ...a, slack_reply: false };
}

/** After a change to the steps: the reply follows a step that got another name, and is kept saved. When its step is gone, the last one answers. */
export function settleReply(next: Settings, before: Settings): Settings {
  const reply = next.slack_reply as SlackReply | undefined;
  if (!reply?.step) return next;
  const [was, now] = [stepsOf(before), stepsOf(next)];
  let step = reply.step;
  if (!now.some((s) => s.id === step)) {
    const at = was.findIndex((s) => s.id === step);
    const renamed = was.length === now.length && at >= 0 && !was.some((s) => s.id === now[at].id) ? now[at].id : undefined;
    step = renamed ?? now[now.length - 1]?.id ?? '';
  }
  return step === reply.step && (next.outputs?.assets ?? []).includes(step) ? next : replyWith(next, step);
}

const same = (a: Settings | null | undefined, b: Settings | undefined) => !!a && !!b && Object.keys({ ...a, ...b }).every((k) => k === 'name' || JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));

/** Whether saving it takes more than its own settings: it uses Slack, or did. */
export function touchesSlack(components: Component[], view: Settings, before?: Settings): boolean {
  const had = before ? slackPieces(components, before) : {};
  return usesSlack(view) || !!(had.reply || had.sensor || had.tools);
}
/** The library it takes. */
export const slackLibrary = (view: Settings) => (!fromSlack(view) && view.slack_reply ? SLACK_CHANNEL_LIBRARY : SLACK_LIBRARY);

/**
 * Saves an agent together with what connects it to Slack. `before` is how it is saved now, for one that was there already.
 * They name each other's results, so the project only loads once all of them are written: the last one checks them together.
 * Throws when that fails, after putting everything back.
 */
export async function saveAgentWithSlack(projectId: string, components: Component[], id: string, view: Settings, before?: Settings): Promise<SavedStep> {
  const had = before ? slackPieces(components, before) : {};
  const plan = planSlack(components, view, had);
  const put = (type: string, settings: Settings, isEditing: boolean, refresh = false) => addStep(projectId, type, settings, isEditing, { refresh });
  const drop = (name: string) => projectsApi.deleteComponentInstance(projectId, name, { refresh: false, cascade: false });
  const undo: (() => Promise<unknown>)[] = [];
  try {
    const pieces = [
      { type: 'slack_chat_tools', now: plan.tools, was: had.tools },
      { type: 'agentic_pipeline', now: { ...plan.agent, name: id }, was: before && { id, attributes: before } },
      { type: 'slack_reply', now: plan.reply, was: had.reply },
      { type: 'slack_agent_request_sensor', now: plan.sensor, was: had.sensor },
    ];
    for (const { type, now, was } of pieces) {
      if (now || !was) continue;
      await drop(was.id);
      undo.push(() => put(type, { ...was.attributes, name: was.id }, true));
    }
    const changed = pieces.filter((p) => p.now && (p.type === 'agentic_pipeline' || !same(p.now, p.was?.attributes)));
    let saved!: SavedStep;
    for (const [i, { type, now, was }] of changed.entries()) {
      undo.push(() => (was ? put(type, { ...was.attributes, name: was.id }, true) : drop(now!.name)));
      saved = await put(type, now!, !!was, i === changed.length - 1);
      if (saved.dependency_warning) throw new Error(saved.dependency_warning);
    }
    if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
    return saved;
  } catch (e) {
    // Best effort: one that can't be put back shouldn't keep the others from it, or hide what went wrong.
    for (const back of undo.reverse()) await back().catch(() => undefined);
    throw e;
  }
}
