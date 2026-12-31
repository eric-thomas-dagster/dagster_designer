/** Where an agent's answer goes besides Slack: `sends: { step, teams, email }` on screen, and the library's own steps for it in the project. */
import { readable } from './agentFlow';

type Settings = Record<string, any>;

export interface TeamsOut {
  connection?: string;
  /** Its connection signs in, so it can post in any channel. A webhook posts in its own. */
  app?: boolean;
  team?: string;
  channel?: string;
  /** What people write under it is answered too (agentReplies.ts). */
  answers?: boolean;
}
export interface EmailOut { connection?: string; sender?: string; to?: string; /** Its connection signs in with a username. */ login?: boolean }
export interface Sends { step: string; teams?: TeamsOut; email?: EmailOut }

/** Null for none; one without a place yet is still being filled in. */
export const sendsOf = (a: Settings): Sends | null => (a.sends || null) as Sends | null;
/** The step whose result is sent, to Slack or anywhere else. */
export const postedStep = (a: Settings): string | undefined => (a.slack_reply || a.sends || undefined)?.step;

/** Team and channel from the link Teams copies for a channel ("Get link to channel"). */
export function teamsChannelFrom(link: string): { team: string; channel: string } | null {
  const channel = link.match(/\/channel\/([^/?#\s]+)/)?.[1];
  const team = link.match(/[?&]groupId=([0-9a-f-]{36})/i)?.[1];
  if (!channel || !team) return null;
  try { return { team, channel: decodeURIComponent(channel) }; } catch { return null; }
}
export const teamsLink = (t: TeamsOut): string => (t.team && t.channel ? `https://teams.microsoft.com/l/channel/${encodeURIComponent(t.channel)}/?groupId=${t.team}` : '');

export function sendsProblem(a: Settings): string | null {
  const s = sendsOf(a);
  if (!s) return null;
  if (!s.teams && !s.email) return a.slack_reply ? null : 'Pick where the answer goes.';
  if (s.teams && !s.teams.connection) return 'Pick the Microsoft Teams connection it posts with.';
  if (s.teams?.app && !(s.teams.team && s.teams.channel)) return 'Paste the link of the Teams channel it posts to.';
  if (s.email) {
    if (!s.email.connection) return 'Pick the email connection it sends with.';
    if (!/@/.test(s.email.sender ?? '')) return 'Fill in the address the email comes from.';
    if (!/@/.test(s.email.to ?? '')) return 'Fill in who the email goes to.';
  }
  return null;
}

interface Component { id: string; component_type: string; attributes?: Settings }
export interface SendPieces { table?: Component; teamsPost?: Component; email?: Component }
const reads = (c: Component): string => String([c.attributes?.upstream_asset_key].flat()[0] ?? '');

/** The ones that send what this agent makes. A table that has anything else in it is somebody's own. */
export function sendPieces(all: (id: string) => Component[], made: Set<string>): SendPieces {
  const table = all('agent_result_to_dataframe').find((c) => made.has(reads(c)) && JSON.stringify(c.attributes?.include_columns) === '["text"]');
  const from = (c: Component) => !!table && reads(c) === table.attributes?.asset_name;
  const teamsPost = all('teams_reply').find((c) => made.has(reads(c)) && c.attributes?.channel_id) ?? all('msteams_message_send').find(from);
  const email = all('smtp_send_asset').find(from);
  return { teamsPost, email, table: table && (email || (teamsPost && from(teamsPost))) ? table : undefined };
}

/** What is on screen for them. */
export function sendsFrom(p: SendPieces, prefix: string): Sends | null {
  const first = p.table ?? p.teamsPost;
  if (!first) return null;
  const t = p.teamsPost?.attributes, e = p.email?.attributes;
  return {
    step: reads(first).slice(`${prefix}_`.length),
    ...(t ? { teams: { connection: t.resource_key, ...(t.channel_id ? { app: true, team: t.team_id, channel: t.channel_id } : {}) } } : {}),
    ...(e ? { email: { connection: e.resource_key, sender: e.sender, to: e.to_template } } : {}),
  };
}

export interface SendPlan { table: Settings | null; teamsPost: Settings | null; email: Settings | null; teamsType: string }
export function planSends(s: Sends | null, had: SendPieces, prefix: string, group: string, free: (base: string) => string): SendPlan {
  const teamsType = s?.teams?.app ? 'teams_reply' : 'msteams_message_send';
  const none = { table: null, teamsPost: null, email: null, teamsType };
  if (!s) return none;
  const makes = `${prefix}_${s.step}`;
  const named = (was: Component | undefined, base: string) => { const name = was?.id ?? free(base); return { ...was?.attributes, name, asset_name: was?.attributes?.asset_name ?? name, group_name: group }; };
  const table = s.email || (s.teams && !s.teams.app)
    ? { description: 'What the agent said, ready to send.', ...named(had.table, `${prefix}_message`), upstream_asset_key: makes, include_columns: ['text'], add_run_columns: false } : null;
  const title = readable(prefix);
  const sameTeams = !!had.teamsPost && !!had.teamsPost.attributes?.channel_id === !!s.teams?.app;
  return {
    table, teamsType,
    teamsPost: !s.teams ? null : { ...named(sameTeams ? had.teamsPost : undefined, `${prefix}_teams`), resource_key: s.teams.connection, ...(s.teams.app
      ? { upstream_asset_key: makes, team_id: s.teams.team, channel_id: s.teams.channel }
      : { upstream_asset_key: table!.asset_name, mode: 'per_row', title_template: (sameTeams && had.teamsPost?.attributes?.title_template) || title, message_template: '{text}' }) },
    email: !s.email ? null : { ...named(had.email, `${prefix}_email`), upstream_asset_key: table!.asset_name, resource_key: s.email.connection, sender: s.email.sender?.trim(), to_template: s.email.to?.trim(),
      mode: 'per_row', subject_template: had.email?.attributes?.subject_template || title, body_template: '{text}' },
  };
}

/** "Send to Slack, Teams and email", as short as it goes. */
export function outputName(a: Settings, inThread: boolean): string {
  const s = sendsOf(a);
  const places = [...(a.slack_reply ? ['Slack'] : []), ...(s?.teams ? ['Teams'] : []), ...(s?.email ? ['email'] : [])];
  if (!places.length) return 'Send the answer';
  if (places.length === 1 && places[0] === 'Slack') return inThread ? 'Reply in Slack' : 'Post in Slack';
  if (places.length === 1) return places[0] === 'Teams' ? 'Post in Teams' : 'Send an email';
  return `Send to ${places.slice(0, -1).join(', ')} and ${places[places.length - 1]}`;
}
