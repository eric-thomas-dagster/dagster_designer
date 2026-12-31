/** Talking to an agent in Designer. Each answer is a try (or, on Dagster+, a run) on the whole conversation so far. */
import { agentsApi, type AgentTry, type TryFile } from '@/services/api';
import { readable, stepsOf } from './agentFlow';
import { isAsked } from './agentTriggers';
import { changingTools, costOf, onlyLooking } from './agentTries';

type Settings = Record<string, any>;
export interface Said {
  who: 'you' | 'agent';
  text: string;
  /** The try or the run an answer came from. */
  id?: string;
  /** Not there yet. */
  waiting?: boolean;
  /** Why there is no answer. */
  problem?: string;
  cut?: boolean;
  /** What it did for it, in a few words. */
  did?: string;
  files?: TryFile[];
}

const MOST = 40;
const LETTERS = 24_000;
const place = (projectId: string, agent: string) => `dd-chat:${projectId}:${agent || 'new'}`;

export function earlierChat(projectId: string, agent: string): Said[] {
  try {
    const kept = JSON.parse(localStorage.getItem(place(projectId, agent)) ?? '[]');
    return Array.isArray(kept) ? kept.filter((m) => m && typeof m.text === 'string') : [];
  } catch { return []; }
}
export function rememberChat(projectId: string, agent: string, all: Said[]) {
  try {
    if (all.length) localStorage.setItem(place(projectId, agent), JSON.stringify(all.slice(-MOST)));
    else localStorage.removeItem(place(projectId, agent));
  } catch { /* no room: it is only forgotten when the window closes */ }
}

/** What the agent is given: the question, after what was said before. The oldest go first when it gets long. */
export function withBefore(before: Said[], question: string): string {
  const lines: string[] = [];
  let left = LETTERS;
  for (const m of [...before].reverse()) {
    if (m.waiting || m.problem) continue;
    const line = `${m.who === 'you' ? 'Person' : 'You'}: ${m.text}`;
    if ((left -= line.length) < 0) break;
    lines.unshift(line);
  }
  return lines.length ? `The conversation so far:\n\n${lines.join('\n\n')}\n\nThe person now says:\n\n${question}` : question;
}

/** Why it can't be talked to; null when it can. */
export function cantChat(attributes: Settings, onDagsterPlus = false): string | null {
  if (stepsOf(attributes).some((s) => s.op === 'claude_cloud_task')) return 'It starts a task somewhere else, so there is nobody to talk to.';
  return onDagsterPlus && !isAsked(attributes) ? 'It works on something else than what a person types.' : null;
}

/** Whether people talk to it anyway: somebody types to it, or writes to it in Slack or Teams. */
export const isTalker = (a: Settings) => isAsked(a) || a.source?.kind === 'slack' || (a.source?.kind === 'event' && a.source.event === 'teams');

/** What Claude Code calls its own tools says little to anybody else. */
const PLAIN: Record<string, string> = { Read: 'files', Glob: 'files', Grep: 'files', Write: 'files', Edit: 'files', Bash: 'commands', WebSearch: 'the web', WebFetch: 'the web', ToolSearch: '' };
const price = (cost?: number | null) => (cost ? `$${cost.toFixed(cost < 0.01 ? 4 : 2)}` : '');
/** What it says, out of what its steps did: the last one that wrote something. */
export function answerFrom(attributes: Settings, steps: AgentTry['steps']): Pick<Said, 'text' | 'cut' | 'did'> {
  const last = stepsOf(attributes).map((s) => steps[s.id]).filter((s) => s?.state === 'done' && s.text?.trim()).pop();
  const tools = [...new Set(Object.values(steps).flatMap((s) => s.tools ?? []))].map((t) => PLAIN[t] ?? readable(t.split('__').pop()!)).filter((t, i, all) => t && all.indexOf(t) === i);
  const used = tools.length ? `Used ${tools.slice(0, 4).join(', ')}${tools.length > 4 ? ` and ${tools.length - 4} more` : ''}` : '';
  return { text: last?.text ?? '', cut: last?.cut || undefined, did: [used, price(costOf(steps))].filter(Boolean).join(' · ') || undefined };
}

/** Where the answers come from. */
export interface Talk {
  ask: (text: string) => Promise<string>;
  /** The answer, or what it is doing while there is none. */
  look: (id: string) => Promise<{ answer?: Omit<Said, 'who'>; doing?: string }>;
  stop?: (id: string) => Promise<void>;
  /** How often to look, in milliseconds. */
  every: number;
}

const NOTHING = 'It said nothing. Ask it again, or change its instructions.';

/** The agent as it is on screen, on this computer. Nothing is saved or sent. */
export const tried = (projectId: string, attributes: Settings): Talk => ({
  every: 700,
  ask: (text) => agentsApi.tryStart(projectId, changingTools(attributes).length ? onlyLooking(attributes) : attributes, text),
  stop: (id) => agentsApi.tryStop(id),
  look: async (id) => {
    const now = await agentsApi.tryStatus(id);
    if (now.state === 'preparing') return { doing: 'Getting ready…' };
    const at = Object.keys(now.steps).filter((s) => now.steps[s].state === 'running').pop();
    if (now.state === 'running') return { doing: at && stepsOf(attributes).length > 1 ? `Working on ${readable(at)}…` : 'Thinking…' };
    const answer = answerFrom(attributes, now.steps);
    const files = now.files?.length ? now.files : undefined;
    if (now.state === 'done') return { answer: { ...answer, files, id, problem: answer.text || files ? undefined : NOTHING } };
    return { answer: { id, text: '', problem: now.state === 'stopped' ? 'Stopped.' : now.error ?? 'It stopped before the end.' } };
  },
});

/** One that is live on Dagster+: every answer is a real run there. */
export const live = (projectId: string, agent: { name: string; code_location: string; assets: string[] }, inputTag?: string): Talk => ({
  every: 4_000,
  ask: (text) => agentsApi.runDeployed(projectId, { code_location: agent.code_location, agent: agent.name, input: text, ...(inputTag ? { input_tag: inputTag } : {}) }),
  look: async (id) => {
    const { receipt } = await agentsApi.receipt(projectId, id, agent.assets, inputTag);
    if (!receipt || !['SUCCESS', 'FAILURE', 'CANCELED'].includes(receipt.status)) return { doing: receipt?.status === 'STARTED' ? 'Working on Dagster+…' : 'Starting on Dagster+…' };
    const said = receipt.steps.filter((s) => s.text?.trim()).pop();
    if (receipt.status === 'SUCCESS') return { answer: { id, text: said?.text ?? '', cut: said?.cut || undefined, did: price(receipt.cost) || undefined, problem: said ? undefined : NOTHING } };
    return { answer: { id, text: '', problem: receipt.status === 'CANCELED' ? 'Its run was stopped.' : 'Its run didn’t finish.' } };
  },
});
