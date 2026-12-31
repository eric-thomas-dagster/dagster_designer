/**
 * An approval at the end of an agent that answers in Slack or Teams: on screen `asks: { people }` on its approval step. The agent finishes, so
 * nothing waits and nothing is kept in a file. The question is asked in the conversation it is about, and a yes there posts the answer. In the
 * project that is the library's approval step for that chat, after the agent. Anywhere else an approval is a stop halfway, inside the agent.
 */
import { INPUT, readsFrom, stepsOf, type Step } from './agentFlow';
import { postedStep } from './agentSends';
import { fromTeams, teamsAnswer } from './agentTriggers';
import type { Chat } from './approvalStep';

type Settings = Record<string, any>;
interface Component { id: string; component_type: string; attributes?: Settings }
export interface Asks { /** Slack member IDs, or Microsoft user IDs: who may say yes. */ people: string[] }

/** The first library that asks in the thread in both, and posts what was approved. */
export const ASKS_LIBRARY = '0.10.342';

/** Where it would be asked. One gate asks in one channel, so an agent that listens to several has no such place. */
export function asksWhere(a: Settings): { chat: Chat; at: Settings } | null {
  const s = a.source ?? {};
  if (fromTeams(a)) return { chat: 'teams_approval_gate', at: { resource_key: s.settings?.resource_key, teams_team_id: s.settings?.teams_team_id, teams_channel_id: s.settings?.teams_channel_id } };
  return s.kind === 'slack' && (s.channels ?? []).length <= 1 ? { chat: 'slack_approval_gate', at: { resource_key: s.connection, slack_channel: s.channels?.[0] } } : null;
}

/** Whether nothing in the agent comes after this approval, so it can be asked once the agent is done. */
export function canAsk(a: Settings, step: Step): boolean {
  const steps = stepsOf(a), reads = readsFrom(step);
  return step.op === 'approve' && !step.when && reads.length === 1 && reads[0] !== INPUT && steps.some((s) => s.id === reads[0] && s.op !== 'approve')
    && !steps.some((s) => s !== step && (readsFrom(s).includes(step.id) || s.when?.source === step.id)) && !steps.some((s) => s !== step && s.asks) && !!asksWhere(a);
}
export const asking = (a: Settings): (Step & { asks: Asks }) | undefined => stepsOf(a).find((s) => s.asks) as any;

const answerOf = (a: Settings) => (fromTeams(a) ? teamsAnswer(a, stepsOf(a)) : postedStep(a));
/** Its answer is what this step lets through. */
function answerWith(a: Settings, id: string): Settings {
  const shown: string[] = a.outputs?.assets ?? [];
  const next = { ...a, outputs: { ...a.outputs, assets: shown.includes(id) ? shown : [...shown, id] } };
  if (fromTeams(a)) return { ...next, source: { ...a.source, answer: id } };
  return { ...next, slack_reply: { ...a.slack_reply, step: id }, ...(a.sends ? { sends: { ...a.sends, step: id } } : {}) };
}
export const withAsks = (a: Settings, id: string, asks: Asks | undefined): Settings => {
  const next = { ...a, steps: stepsOf(a).map((s) => { if (s.id !== id) return s; const { asks: _asks, ...rest } = s; return asks ? { ...rest, asks } : rest; }) };
  return asks ? answerWith(next, id) : next;
};

/** After a change: an approval that is new at the end is asked in the conversation, and one that something now comes after stops the agent there instead. */
export function settleAsks(next: Settings, before: Settings): Settings {
  const now = asking(next);
  if (now) {
    const answers = answerOf(next) === now.id;
    if (answers && canAsk(next, now)) return next;
    const stops = withAsks(next, now.id, undefined), last = stepsOf(next)[stepsOf(next).length - 1].id;
    // Something comes after it now, which is the new answer. Or another step was picked to answer with, and it has nothing to hold back.
    return answers && last !== now.id && (fromTeams(next) || next.slack_reply) ? answerWith(stops, last) : stops;
  }
  const added = stepsOf(next).length > stepsOf(before).length && stepsOf(next).find((s) => s.op === 'approve' && !stepsOf(before).some((b) => b.id === s.id));
  return added && canAsk(next, added) && (fromTeams(next) || next.slack_reply) ? withAsks(next, added.id, { people: [] }) : next;
}

export const asksProblem = (a: Settings): string | null => {
  const step = asking(a);
  return step && !step.asks.people.length ? 'Say who may approve the answer.' : null;
};

/** The agent as it is saved, without the approval that comes after it. `held` is the step whose result waits for a yes. */
export function withoutAsks(a: Settings): { agent: Settings; step?: Step & { asks: Asks }; held?: string } {
  const step = asking(a);
  if (!step) return { agent: a };
  const held = readsFrom(step)[0];
  const shown: string[] = (a.outputs?.assets ?? []).filter((id: string) => id !== step.id);
  const settled = (id: string) => (id === step.id ? held : id);
  return {
    step, held,
    agent: {
      ...a, steps: stepsOf(a).filter((s) => s !== step), outputs: { ...a.outputs, assets: shown.includes(held) ? shown : [...shown, held] },
      ...(a.slack_reply ? { slack_reply: { ...a.slack_reply, step: settled(a.slack_reply.step) } } : {}), ...(a.sends ? { sends: { ...a.sends, step: settled(a.sends.step) } } : {}),
      ...(a.source?.answer ? { source: { ...a.source, answer: settled(a.source.answer) } } : {}),
    },
  };
}

/** The approval that holds back this agent's answer: it reads the agent, and a yes to it only runs what posts the answer. */
export const gateOf = (components: Component[], kind: (c: Component) => string, made: Set<string>, posts: Set<string>): Component | undefined =>
  components.find((c) => {
    const a = c.attributes ?? {}, runs = [a.run_request_asset_selection ?? []].flat();
    return ['slack_approval_gate', 'teams_approval_gate'].includes(kind(c)) && a.target === 'run_request' && made.has([a.upstream_asset_key].flat()[0]) && runs.length > 0 && runs.every((r: string) => posts.has(r));
  });

/** That approval back on screen, as the agent's last step. */
export function shownAsks(view: Settings, gate: Component): Settings {
  const g = gate.attributes ?? {}, prefix = `${view.asset_name_prefix}_`;
  const held = String([g.upstream_asset_key].flat()[0]).slice(prefix.length), name = String(g.asset_name);
  let id = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  for (let i = 2; stepsOf(view).some((s) => s.id === id); i++) id = `approval_${i}`;
  const step = { id, op: 'approve', source: held, approval_dir: `data/approvals/${view.asset_name_prefix}_${id}`, mode: 'park', on_reject: 'stop', asks: { people: g.approver_allowlist ?? [] } };
  return answerWith({ ...view, steps: [...stepsOf(view), step] }, id);
}

export function planGate(view: Settings, step: Step & { asks: Asks }, held: string, runs: string[], had: Component | undefined, free: (base: string) => string): Settings {
  const prefix = view.asset_name_prefix, { at } = asksWhere(view)!;
  const name = had?.id ?? free(`${prefix}_${step.id}`);
  return {
    ...had?.attributes, name, asset_name: had?.attributes?.asset_name ?? name, target: 'run_request', run_request_mode: 'asset_selection', run_request_on_reject: false,
    run_request_asset_selection: runs, upstream_asset_key: `${prefix}_${held}`, ...at, approver_allowlist: step.asks.people, group_name: view.group_name || 'agents',
  };
}
