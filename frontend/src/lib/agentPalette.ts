import type { Lookup } from './agentLookups';
import { STEP_GROUPS, STEP_KINDS } from './agentFlow';
import { EVENTS } from './agentTriggers';

/** Something that can be put on the canvas. */
export type Piece = { kind: 'step'; op: string } | { kind: 'event'; event: string; name: string } | { kind: 'slack'; way: 'in' | 'out'; name: string } | { kind: 'lookup'; lookup: Lookup } | { kind: 'tool'; name: string };
export const pieceName = (p: Piece) => (p.kind === 'step' ? STEP_KINDS[p.op].label : p.kind === 'lookup' ? p.lookup.assetName : p.name);

export function pieceHelp(p: Piece): string {
  if (p.kind === 'step') return STEP_KINDS[p.op].help;
  if (p.kind === 'event') return `Runs by itself when there is ${EVENTS[p.event].label.replace(/^An? /, (a) => a.toLowerCase())}${/^An? /.test(EVENTS[p.event].label) ? '' : ' message waiting'}.`;
  if (p.kind === 'slack') return p.way === 'in' ? 'Runs by itself when somebody writes in a channel, and answers there.' : 'Sends the last answer to a channel.';
  return 'Drop it onto a step that may use it. In the open, it becomes a step of its own.';
}

/** Words people look for that aren't in the name. */
const ALSO: Record<string, string> = {
  llm_call: 'ai model prompt chat llm text generate', tool_use_loop: 'agent research search tools loop', claude_code: 'claude code gmail calendar drive connectors plan subscription', claude_cloud_task: 'claude scheduled task routine cloud trigger start', codex: 'chatgpt openai codex gpt scheduled task plan subscription', vibe: 'mistral vibe le chat scheduled task plan subscription', hermes: 'hermes agent nous research server', plan: 'tasks agent loop', extract: 'fields parse json structured', synthesize: 'merge join together',
  route: 'switch if router branch', delegate: 'other agents card call handoff multi team', classify: 'switch if label branch triage typesafe jev', decide: 'if else condition branch switch typesafe jev', approve: 'human review pause ok',
  critique_loop: 'review loop repeat until good rewrite', verify: 'evidence hallucination grounding test typesafe jev', best_of_n: 'retry score vote loop', debate: 'pros cons judge',
  map: 'loop for each repeat iterate', reduce: 'summarize summary loop', filter: 'if where condition', group: 'by category',
  handoff: 'code script function langgraph crewai custom', invoke_component: 'custom block', mcp_call: 'api http action mcp',
  teams: 'microsoft chat', github: 'git code review', jira: 'ticket', zendesk: 'ticket support',
};
const GROUP_OF = Object.fromEntries(STEP_GROUPS.flatMap((g) => g.ops.map((op) => [op, g.title])));

/** The pieces with every word that was typed, best first: those whose name says it, then the others. */
export function findPieces(pieces: Piece[], typed: string): Piece[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return pieces;
  const inName = (p: Piece) => words.every((w) => pieceName(p).toLowerCase().includes(w));
  const said = (p: Piece) => {
    const id = p.kind === 'step' ? p.op : p.kind === 'event' ? p.event : '';
    return [pieceName(p), pieceHelp(p), ALSO[id], GROUP_OF[id]].join(' ').toLowerCase();
  };
  const hits = pieces.filter((p) => { const text = said(p); return words.every((w) => text.includes(w)); });
  return [...hits.filter(inName), ...hits.filter((p) => !inName(p))];
}
