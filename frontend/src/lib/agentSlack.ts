/**
 * Slack as what goes into an agent and where its answer goes. In the project that takes three more components around the
 * agent: a sensor that starts it when somebody writes, a tool that reads the message, and a step that posts the answer.
 * On screen it is `source: { kind: 'slack', … }` and `slack_reply: { … }` in the agent's own settings; `openSlack` makes those from
 * what is saved, and `saveAgentWithSlack` saves them as the components. Whatever else starts an agent (agentTriggers.ts) is saved here too.
 */
import { projectsApi } from '../services/api';
import { addStep, type SavedStep } from './addStep';
import type { BatchInstallItem } from './installViaCli';
import { asksProblem, ASKS_LIBRARY, asksWhere, asking, gateOf, planGate, settleAsks, shownAsks, withoutAsks } from './agentAsks';
import { explicit, INPUT, pointed, stepsOf, type Step } from './agentFlow';
import { extractComponentId } from './componentId';
import { eventFrom, eventOf, eventProblem, EVENTS, fromTeams, RUN_INPUT, runsIn, sensorFor, teamsAnswer, type EventIn } from './agentTriggers';
import { FILES, filesDirOf, isOlder } from './agentLookups';
import { serversOf } from './doneBy';
import { planSends, postedStep, sendPieces, sendsFrom, sendsOf, sendsProblem, type SendPieces } from './agentSends';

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
  /** Also what people write under a message it posted by itself, such as a report. */
  replies?: boolean;
}
export interface SlackReply {
  /** The step whose result is posted. */
  step: string;
  /** Only needed when it isn't started from Slack. */
  connection?: string;
  channel?: string;
  /** What people write under it is answered too (agentReplies.ts). */
  answers?: boolean;
}

/** The step that reads the message. It is drawn as what goes in, not as a step. */
const READER = 'slack_message';
/** Whether a tool only reads the message for an agent that starts from Slack, so there is no choosing it. */
export const readsSlack = (components: Component[], tool: string): boolean => components.some((c) => stepsOf(c.attributes ?? {}).some((s) => s.op === 'mcp_call' && s.mcp_tool_name === 'get_thread' && s.server?.server_resource_key === tool));
const isReader = (s: Step) => s.op === 'mcp_call' && s.mcp_tool_name === 'get_thread' && !!s.server?.server_resource_key;

/** The first library whose Slack pieces all take a saved connection, and the first whose reply can post to a channel. */
export const SLACK_LIBRARY = '0.10.289';
export const SLACK_CHANNEL_LIBRARY = '0.10.293';
/** The first whose sensor can follow what people write under the app's own messages. */
export const REPLIES_LIBRARY = '0.10.333';
/** People answer a report from the night in the morning. */
const REPLY_MINUTES = 24 * 60;

export const fromSlack = (a: Settings) => a.source?.kind === 'slack';
/** Whether these settings say so on screen, or that the answer goes elsewhere (agentSends.ts); `slack_reply: false` is an agent whose reply was taken away. */
export const usesSlack = (a: Settings) => fromSlack(a) || !!a.slack_reply || !!a.sends || ['event', 'asked'].includes(a.source?.kind);

/** The components that connect this agent to Slack. */
interface Pieces { tools?: Component; sensor?: Component; reply?: Component; /** What else starts it. */ trigger?: Component; teamsReply?: Component; /** Where else its answer goes. */ sends?: SendPieces; /** Asks whether the answer may be posted. */ gate?: Component }
export function slackPieces(components: Component[], agent: Settings): Pieces {
  const all = (id: string) => components.filter((c) => extractComponentId(c.component_type) === id);
  const made = new Set(stepsOf(agent).map((s) => `${agent.asset_name_prefix}_${s.id}`));
  const key = stepsOf(agent).find(isReader)?.server.server_resource_key;
  const reply = all('slack_reply').find((c) => made.has([c.attributes?.upstream_asset_key].flat()[0]));
  const started = (c: Component) => [c.attributes?.asset_selection].flat().some((k) => made.has(k));
  // One with a channel of its own posts there, and answers nobody.
  const teamsReply = all('teams_reply').find((c) => made.has([c.attributes?.upstream_asset_key].flat()[0]) && !c.attributes?.channel_id);
  const sends = sendPieces(all, made);
  const own = new Set([...made, reply?.attributes?.asset_name, teamsReply?.attributes?.asset_name, ...Object.values(sends).map((c) => c?.attributes?.asset_name)]);
  const gate = gateOf(components, (c) => extractComponentId(c.component_type), made, new Set([...own].filter((k) => !made.has(k))));
  if (gate) own.add(`${gate.attributes?.asset_name}_posted`);
  // One that starts other things too was set up by hand, and stays that way.
  const trigger = components.find((c) => {
    const id = extractComponentId(c.component_type);
    const runs = [c.attributes?.[runsIn(id)] ?? []].flat();
    return Object.values(EVENTS).some((k) => k.component === id) && runs.length > 0 && runs.every((k) => own.has(k));
  });
  return {
    reply, teamsReply, trigger, sends, gate, sensor: all('slack_agent_request_sensor').find(started),
    tools: key ? [...all('slack_chat_tools'), ...all('teams_chat_tools')].find((c) => c.attributes?.mcp_server_resource_key === key) : undefined,
  };
}

/** The agent's saved settings, with Slack as what goes in and out. */
export function openSlack(components: Component[], agent: Settings): Settings {
  if (usesSlack(agent) || 'slack_reply' in agent || 'sends' in agent) return agent;
  const { sensor, reply, trigger, teamsReply, sends: sent, gate } = slackPieces(components, agent);
  const answered = (channel?: string) => (channel && listenerOf(components, channel)?.attributes?.follow_up_own_messages ? { answers: true } : {});
  const found = sendsFrom(sent ?? {}, agent.asset_name_prefix);
  const sends = found?.teams?.channel ? { ...found, teams: { ...found.teams, ...answered(found.teams.channel) } } : found;
  const reader = stepsOf(agent).find(isReader);
  const event = trigger ? eventFrom(extractComponentId(trigger.component_type), trigger.attributes ?? {}) : null;
  const teams = event?.event === 'teams' && !!reader;
  const waits = agent.source?.kind === 'literal' && String(agent.source.text ?? '').trim() === RUN_INPUT;
  const known = reader && (sensor || teams);
  const steps = known ? stepsOf(agent).filter((s) => s !== reader).map((s) => pointed(s, reader.id, [INPUT])) : agent.steps;
  const s = sensor?.attributes ?? {};
  const r = reply?.attributes ?? {};
  const answers = teamsReply && String([teamsReply.attributes?.upstream_asset_key].flat()[0]).slice(`${agent.asset_name_prefix}_`.length);
  const view: Settings = known || reply || waits || sends ? {
    ...agent, steps,
    ...(waits ? { source: event && !teams ? event : { kind: 'asked' } } : {}),
    ...(teams ? { source: { ...event, ...(answers ? { answer: answers } : {}) } } : known ? { source: { kind: 'slack', connection: s.resource_key, channels: s.slack_channel_ids ?? [s.slack_channel_id].filter(Boolean), listens: s.trigger_mode === 'mention' || !s.trigger_mode ? 'mention' : 'all', ...(s.follow_up_own_messages ? { replies: true } : {}) } } : {}),
    ...(reply ? { slack_reply: { step: String([r.upstream_asset_key].flat()[0]).slice(`${agent.asset_name_prefix}_`.length), connection: r.resource_key, channel: r.channel, ...answered(r.channel) } } : {}),
    ...(sends ? { sends } : {}),
  } : agent;
  return gate && asksWhere(view)?.chat === extractComponentId(gate.component_type) ? shownAsks(view, gate) : view;
}

/** The sensor's settings for it. Without it they are what they were before there was such a choice. */
export const followsOwn = (on: boolean, was: Settings = {}): Settings => (on ? { follow_up_own_messages: true, follow_up_window_minutes: Math.max(was.follow_up_window_minutes ?? 0, REPLY_MINUTES) }
  : was.follow_up_own_messages ? { follow_up_own_messages: undefined, follow_up_window_minutes: undefined } : {});

/** The sensor that listens to a channel already, in Slack or Teams, so what people write there isn't answered twice. */
export const listenerOf = (components: Component[], channel: string): Component | undefined =>
  components.find((c) => (extractComponentId(c.component_type) === 'teams_agent_request_sensor' ? c.attributes?.teams_channel_id === channel
    : extractComponentId(c.component_type) === 'slack_agent_request_sensor' && [c.attributes?.slack_channel_ids ?? c.attributes?.slack_channel_id ?? []].flat().includes(channel)));

const filled = (settings: Settings) => Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined && v !== ''));

interface Plan { gate: Settings | null; agent: Settings; tools: Settings | null; reply: Settings | null; sensor: Settings | null; trigger: Settings | null; teamsReply: Settings | null; sends: ReturnType<typeof planSends>; /** Everything a run of it makes. */ runs: string[] }
/** What to save for it: the agent's own settings, and those of each piece around it, or null for one it doesn't need. */
export function planSlack(components: Component[], shown: Settings, had: Pieces = {}): Plan {
  const { agent: view, step: asks, held } = withoutAsks(shown);
  const { slack_reply, sends: _sends, ...agent } = view as Settings & { slack_reply?: SlackReply | false };
  const reply = slack_reply || undefined;
  const prefix = agent.asset_name_prefix;
  const taken = new Set(components.flatMap((c) => [c.id, c.attributes?.asset_name, c.attributes?.resource_key, c.attributes?.mcp_server_resource_key]).filter(Boolean));
  const free = (base: string) => { let name = base; for (let i = 2; taken.has(name); i++) name = `${base}_${i}`; taken.add(name); return name; };
  const input = fromSlack(view) ? (view.source as SlackIn) : null;
  const event = eventOf(view) ? (view.source as EventIn) : null;
  const teams = fromTeams(view);
  const chat = !!input || teams;
  const sameChat = !!had.tools && extractComponentId(had.tools.component_type) === (teams ? 'teams_chat_tools' : 'slack_chat_tools');
  const hadTools = sameChat ? had.tools : undefined;

  const toolName = hadTools?.id ?? free(`${prefix}_${teams ? 'teams' : 'slack'}`);
  const server = hadTools?.attributes?.mcp_server_resource_key ?? toolName;
  const base = teams ? 'teams_message' : READER;
  let reader = base;
  for (let i = 2; stepsOf(agent).some((s) => s.id === reader); i++) reader = `${base}_${i}`;
  const saved: Settings = !chat ? (event || agent.source?.kind === 'asked' ? { ...agent, source: { kind: 'literal', text: RUN_INPUT } } : agent) : {
    ...agent,
    // The message is read by the first step. This is only what it is handed, which it doesn't use.
    source: { kind: 'literal', text: `A ${teams ? 'Teams' : 'Slack'} message` },
    steps: [
      { id: reader, op: 'mcp_call', description: `Reads the ${teams ? 'Teams' : 'Slack'} message and the conversation it is part of.`, source: INPUT, server: { server_resource_key: server }, mcp_tool_name: 'get_thread' },
      ...stepsOf(agent).map((s) => pointed(explicit(s), INPUT, [reader])),
    ],
  };

  const connection = input?.connection ?? reply?.connection;
  const replyName = had.reply?.id ?? free(`${prefix}_slack_reply`);
  const answered = !!reply && stepsOf(agent).some((s) => s.id === reply.step);
  const lastStep = teamsAnswer(view, stepsOf(agent));
  const teamsReplyName = had.teamsReply?.id ?? free(`${prefix}_teams_reply`);
  const teamsReplyAsset = had.teamsReply?.attributes?.asset_name ?? teamsReplyName;
  if (teams && !(saved.outputs?.assets ?? []).includes(lastStep)) saved.outputs = { ...saved.outputs, assets: [...(saved.outputs?.assets ?? []), lastStep] };
  const wanted = teams ? null : sendsOf(view);
  const sends = planSends(wanted && stepsOf(agent).some((s) => s.id === wanted.step) ? wanted : null, had.sends ?? {}, prefix, agent.group_name || 'agents', free);
  const posts = [...(answered ? [had.reply?.attributes?.asset_name ?? replyName] : []), ...(teams ? [teamsReplyAsset] : []),
    ...[sends.table, sends.teamsPost, sends.email].flatMap((s) => s?.asset_name ?? [])];
  // With an approval, a yes is what posts the answer. A run of the agent only asks.
  const gate = asks && held && posts.length ? planGate(view, asks, held, posts, had.gate && extractComponentId(had.gate.component_type) === asksWhere(view)?.chat ? had.gate : undefined, free) : null;
  const runs = [...(saved.outputs?.assets ?? []).map((id: string) => `${prefix}_${id}`), ...(gate ? [`${gate.asset_name}_posted`] : posts)];
  // The files its steps make go along with the answer. A folder somebody filled in for something else stays.
  const made = filesDirOf(components, serversOf(stepsOf(agent)));
  const makers = components.filter((c) => extractComponentId(c.component_type) === FILES.tool).map((c) => c.attributes?.files_dir);
  const withFiles = (was?: Component) => ({ report_files_dir: made ?? (makers.includes(was?.attributes?.report_files_dir) ? undefined : was?.attributes?.report_files_dir) });
  if (sends.teamsPost && sends.teamsType === 'teams_reply') Object.assign(sends.teamsPost, withFiles(had.sends?.teamsPost));
  const wasTrigger = event && had.trigger && extractComponentId(had.trigger.component_type) === EVENTS[event.event].component ? had.trigger : undefined;
  return {
    runs, sends: { ...sends, table: sends.table && filled(sends.table), teamsPost: sends.teamsPost && filled(sends.teamsPost), email: sends.email && filled(sends.email) },
    agent: saved, gate: gate && filled(gate),
    tools: chat ? filled({ ...hadTools?.attributes, name: toolName, resource_key: hadTools?.attributes?.resource_key ?? `${toolName}_thread`, mcp_server_resource_key: server, connection_resource_key: teams ? event!.settings.resource_key : connection }) : null,
    trigger: event ? filled(sensorFor(event, wasTrigger?.id ?? free(teams ? `${prefix}_teams_messages` : `${prefix}_${event.event}`), runs, wasTrigger?.attributes)) : null,
    teamsReply: teams ? filled({ ...had.teamsReply?.attributes, name: teamsReplyName, asset_name: teamsReplyAsset, upstream_asset_key: `${prefix}_${lastStep}`, ...withFiles(had.teamsReply), resource_key: event!.settings.resource_key, group_name: agent.group_name || 'agents' }) : null,
    reply: answered ? filled({
      ...had.reply?.attributes, name: replyName, asset_name: had.reply?.attributes?.asset_name ?? replyName, upstream_asset_key: `${prefix}_${reply.step}`, ...withFiles(had.reply), resource_key: connection,
      channel: input ? undefined : reply.channel?.trim(), group_name: agent.group_name || 'agents',
    }) : null,
    sensor: input ? filled({
      ...had.sensor?.attributes, name: had.sensor?.id ?? free(`${prefix}_slack_messages`), sensor_name: had.sensor?.attributes?.sensor_name ?? `${prefix}_slack_messages`,
      slack_channel_id: undefined, slack_channel_ids: input.channels, resource_key: connection, trigger_mode: input.listens ?? 'mention',
      ...followsOwn(!!input.replies, had.sensor?.attributes),
      // By name: working it out from the project would load the project again inside each of these.
      asset_selection: runs,
      default_status: had.sensor?.attributes?.default_status ?? 'RUNNING',
    }) : null,
  };
}

/** What still has to be filled in about the message or event that starts it. */
export function listenProblem(a: Settings): string | null {
  const event = eventProblem(a);
  if (event) return event;
  if (fromSlack(a)) {
    const s = a.source as SlackIn;
    if (!s.connection) return 'Pick the Slack connection it listens with.';
    if (!s.channels?.length) return 'Fill in the Slack channel it listens to.';
    const wrong = s.channels.find((c) => !isChannelId(c));
    if (wrong) return `"${wrong}" isn't a channel ID. They look like C0123ABCDEF.`;
  }
  return null;
}

/** What still has to be filled in about where its answer goes. */
export function sendProblem(a: Settings): string | null {
  const reply = (a.slack_reply || undefined) as SlackReply | undefined;
  if (reply && !fromSlack(a)) {
    if (!reply.connection) return 'Pick the Slack connection it posts with.';
    if (!reply.channel?.trim()) return 'Fill in the Slack channel it posts to.';
    // One by name can be posted in, but not listened to.
    if (reply.answers && !isChannelId(reply.channel)) return 'To answer replies, pick the channel from the list.';
  }
  const asks = asksProblem(a);
  if (asks) return asks;
  if (reply && !stepsOf(a).some((s) => s.id === reply.step)) return 'Join a step to the Slack box, so it has something to post.';
  if (!fromTeams(a) && a.sends) {
    if (!stepsOf(a).some((s) => s.id === a.sends.step)) return 'Pick the step whose answer is sent.';
    return sendsProblem(a);
  }
  return null;
}

/** Why it can't be connected to Slack yet; null when it can, or needn't be. */
export const slackProblem = (a: Settings): string | null => listenProblem(a) ?? sendProblem(a);
export const isChannelId = (text: string) => /^[CDG][A-Z0-9]{6,}$/.test(text);
/** People as pasted: member IDs, or links to their profiles. */
export const peopleFrom = (text: string): string[] => [...new Set(text.split(/[,\n]+/).map((t) => t.match(/\/team\/([A-Z0-9]+)/)?.[1] ?? t.trim()).filter(Boolean))];

/** Channel IDs as they're typed or pasted, also as the link Slack copies for a channel. */
export const channelsFrom = (text: string): string[] => [...new Set(text.split(/[\s,]+/).map((t) => t.match(/\/archives\/([A-Z0-9]+)/)?.[1] ?? t.trim()).filter(Boolean))];

/** Posts what this step makes, which then has to be saved in the project too. */
export function replyWith(a: Settings, step: string): Settings {
  const shown: string[] = a.outputs?.assets ?? [];
  return { ...a, ...(a.sends ? { sends: { ...a.sends, step } } : {}), ...(a.slack_reply || !a.sends ? { slack_reply: { ...a.slack_reply, step } } : {}), outputs: { ...a.outputs, assets: shown.includes(step) ? shown : stepsOf(a).map((s) => s.id).filter((id) => id === step || shown.includes(id)) } };
}
export function withoutReply(a: Settings): Settings {
  return { ...a, slack_reply: false };
}
/** It is only kept in the project. */
export const withoutOutputs = (a: Settings): Settings => ({ ...withoutReply(a), sends: false });
/** The settings without what is only on screen, which the component itself doesn't know. */
export const ownSettings = ({ slack_reply: _reply, sends: _sends, ...own }: Settings): Settings => own;

/** After a change to the steps: the reply follows a step that got another name, and is kept saved. When its step is gone, the last one answers. */
export function settleReply(next: Settings, before: Settings): Settings {
  return settleAsks(followReply(next, before), before);
}
function followReply(next: Settings, before: Settings): Settings {
  const posted = postedStep(next);
  if (!posted) return next;
  const [was, now] = [stepsOf(before), stepsOf(next)];
  let step = posted;
  if (!now.some((s) => s.id === step)) {
    const at = was.findIndex((s) => s.id === step);
    const renamed = was.length === now.length && at >= 0 && !was.some((s) => s.id === now[at].id) ? now[at].id : undefined;
    step = renamed ?? now[now.length - 1]?.id ?? '';
  }
  return step === posted && (next.outputs?.assets ?? []).includes(step) ? next : replyWith(next, step);
}

const same = (a: Settings | null | undefined, b: Settings | undefined) => !!a && !!b && Object.keys({ ...a, ...b }).every((k) => k === 'name' || JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));

/** Whether saving it takes more than its own settings: it uses Slack, or did. */
export function touchesSlack(components: Component[], view: Settings, before?: Settings): boolean {
  const had = before ? slackPieces(components, before) : {};
  return usesSlack(view) || !!(had.reply || had.sensor || had.tools || had.trigger || had.teamsReply || had.gate || Object.values(had.sends ?? {}).some(Boolean));
}
/** The library it takes. */
export const slackLibrary = (view: Settings) =>
  [asking(view) ? ASKS_LIBRARY : '0', view.source?.replies || view.source?.settings?.follow_up_own_messages || view.slack_reply?.answers || (!fromTeams(view) && (view.sends?.teams?.app || view.sends?.email?.login)) ? REPLIES_LIBRARY : '0', view.sends ? SLACK_LIBRARY : '0', fromSlack(view) ? SLACK_LIBRARY : '0', view.slack_reply && !fromSlack(view) ? SLACK_CHANNEL_LIBRARY : '0', eventOf(view)?.since ?? '0'].reduce((a, b) => (isOlder(a, b) ? b : a));

interface Part { type?: string; now: Settings | null; was?: { id: string; component_type?: string; attributes?: Settings } }
/** The agent and everything that goes along with it, in the order they are written. */
function partsOf(components: Component[], id: string, view: Settings, had: Pieces = {}, before?: Settings): Part[] {
  const plan = planSlack(components, view, had);
  return [
    { type: fromTeams(view) ? 'teams_chat_tools' : 'slack_chat_tools', now: plan.tools, was: had.tools },
    { type: 'agentic_pipeline', now: { ...plan.agent, name: id }, was: before && { id, attributes: before } },
    { type: 'slack_reply', now: plan.reply, was: had.reply },
    { type: 'agent_result_to_dataframe', now: plan.sends.table, was: had.sends?.table },
    { type: plan.sends.teamsType, now: plan.sends.teamsPost, was: had.sends?.teamsPost },
    { type: 'smtp_send_asset', now: plan.sends.email, was: had.sends?.email },
    { type: 'slack_agent_request_sensor', now: plan.sensor, was: had.sensor },
    { type: 'teams_reply', now: plan.teamsReply, was: had.teamsReply },
    { type: asksWhere(view)?.chat, now: plan.gate, was: had.gate },
    { type: eventOf(view)?.component, now: plan.trigger, was: had.trigger },
  ] as Part[];
}

/** A new agent as steps to add all at once. */
export const agentItems = (components: Component[], id: string, view: Settings): BatchInstallItem[] =>
  partsOf(components, id, view).flatMap(({ type, now }) => {
    if (!now || !type) return [];
    const { name, ...attributes } = now;
    return [{ component_id: type, instance_name: String(name), attributes }];
  });

/**
 * Saves an agent together with what connects it to Slack. `before` is how it is saved now, for one that was there already.
 * They name each other's results, so the project only loads once all of them are written: the last one checks them together.
 * Throws when that fails, after putting everything back.
 */
export async function saveAgentWithSlack(projectId: string, components: Component[], id: string, view: Settings, before?: Settings): Promise<SavedStep> {
  const had = before ? slackPieces(components, before) : {};
  const parts = partsOf(components, id, view, had, before);
  const put = (type: string, settings: Settings, isEditing: boolean, refresh = false) => addStep(projectId, type, settings, isEditing, { refresh });
  const drop = (name: string) => projectsApi.deleteComponentInstance(projectId, name, { refresh: false, cascade: false });
  const undo: (() => Promise<unknown>)[] = [];
  try {
    /** A piece that became another kind is a new one, and the old one goes. */
    const pieces = parts.flatMap(({ type, now, was }): { type: string; now: Settings | null; was?: Part['was'] }[] => {
      const old = was && (was.component_type ? extractComponentId(was.component_type) : type);
      return !was || old === type ? [{ type: type!, now, was }] : [{ type: old!, now: null, was }, ...(now ? [{ type: type!, now, was: undefined }] : [])];
    });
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
