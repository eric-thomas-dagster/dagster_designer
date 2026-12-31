import type { Project } from '@/types';
import { extractComponentId } from './componentId';

const CHATS = ['slack_approval_gate', 'teams_approval_gate'] as const;
export type Chat = (typeof CHATS)[number];
export const CHAT_NAMES: Record<Chat, string> = { slack_approval_gate: 'Slack', teams_approval_gate: 'Microsoft Teams' };
const isChat = (id: string): id is Chat => (CHATS as readonly string[]).includes(id);

/** What an approval's form is called, and how people answer: the library's own words are for people who write code. */
export function approvalWords(type: string, attributes: Record<string, any> = {}): { title: string; about: string } | undefined {
  const changed = (...fields: string[]) => fields.some((f) => attributes[f]);
  switch (extractComponentId(type)) {
    case 'slack_approval_gate':
      return { title: 'Ask in Slack', about: `Posts the question in a Slack channel. The people you name answer by clicking ${changed('approve_emoji', 'reject_emoji') ? 'the emoji for yes or no' : '✅ for yes or ❌ for no'} under it.` };
    case 'teams_approval_gate':
      return { title: 'Ask in Microsoft Teams', about: 'Posts the question in a Teams channel. The people you name answer with a reaction, or by writing a word under it.' };
    case 'email_approval_gate':
      return { title: 'Ask by email', about: 'Sends the question by email. The people you name answer by replying.' };
  }
}

const RUN_REQUEST = ['run_request_mode', 'run_request_job_name', 'run_request_run_config', 'run_request_tag_prefix', 'run_request_on_reject', 'run_request_forward_tags', 'approval_key_tag'];
/** Settings that follow from where an approval is asked for, so its form doesn't ask them. */
export const settledFor = (attributes: Record<string, any> | undefined): string[] =>
  attributes?.target === 'agentic_pipeline' ? ['target', 'approval_dir', 'upstream_asset_key', 'correlation_mode', 'history_lookback_hours', 'run_request_asset_selection', ...RUN_REQUEST, ...(String(attributes.approval_dir ?? '').includes('://') ? [] : ['bucket_resource_key'])]
    : attributes?.target === 'run_request' ? ['target', 'approval_dir', 'bucket_resource_key', 'correlation_mode', ...RUN_REQUEST] : [];

/** What such an approval can't do without, though its component only says so when the project loads. */
export const neededFor = (type: string, attributes: Record<string, any>): string[] =>
  isChat(extractComponentId(type)) && attributes.target === 'run_request' && (attributes.run_request_mode ?? 'asset_selection') === 'asset_selection' ? ['run_request_asset_selection'] : [];

/** What reads an asset, in the project's picture. */
export function readersOf(asset: string, project: Pick<Project, 'graph'> | null): string[] {
  const keys = new Map((project?.graph.nodes ?? []).map((n) => [n.id, String((n.data as any)?.asset_key ?? n.id)]));
  return [...new Set((project?.graph.edges ?? []).filter((e) => keys.get(e.source) === asset).map((e) => keys.get(e.target)).filter((k): k is string => !!k && k !== asset))];
}

/** How an approval of `source` starts out. In Slack and Teams a yes runs what comes next and a no runs nothing: that needs no folder for answers, so it also works on Dagster+. */
export function approvalStep(id: string, source: string, project: Pick<Project, 'graph'> | null): Record<string, any> {
  const asset_name = `${source.split('/').pop()}_approved`;
  if (!isChat(id)) return { asset_name, approval_dir: 'approvals' };
  const next = readersOf(source, project);
  // Without a tag every run shares one message in Slack, so a new report would be approved under the old one. No run has this tag, and then its own id counts.
  const each = id === 'slack_approval_gate' ? { approval_key_tag: 'approval/key' } : {};
  return { asset_name, target: 'run_request', run_request_mode: 'asset_selection', run_request_on_reject: false, ...each, ...(next.length && { run_request_asset_selection: next }) };
}

/** Where else an agent's approval is asked: the steps that watch the folder it keeps its questions in. */
export function askedIn(components: Project['components'], folder: string | undefined): Array<{ id: string; chat: Chat; channel: string; connection?: string }> {
  if (!folder) return [];
  return components.flatMap((c) => {
    const chat = extractComponentId(c.component_type);
    const a = c.attributes ?? {};
    return isChat(chat) && a.target === 'agentic_pipeline' && (a.approval_dir_display ?? a.approval_dir) === folder ? [{ id: c.id, chat, channel: String(a.slack_channel ?? ''), ...(a.resource_key ? { connection: String(a.resource_key) } : {}) }] : [];
  });
}
