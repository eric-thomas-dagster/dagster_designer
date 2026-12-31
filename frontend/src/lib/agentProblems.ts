import { inputProblem, modelProblem, stepProblem, stepsOf } from './agentFlow';
import { listenProblem, sendProblem } from './agentSlack';

/** The parts the form of an agent with several steps is in. */
export type AgentPart = 'start' | 'steps' | 'answer';
export interface AgentProblem { part: AgentPart; text: string; /** Which step, counted from 0. */ step?: number }

/** Everything an agent still needs, and where in its form that is. `output`: whether the form asks where the answer goes. */
export function agentProblems(a: Record<string, any>, output = true): AgentProblem[] {
  const steps = stepsOf(a);
  const all: [AgentPart, string | null, number?][] = [
    ['start', inputProblem(a)], ['start', listenProblem(a)],
    ...steps.map((s, i): [AgentPart, string | null, number] => ['steps', stepProblem(s, steps), i]),
    ['answer', steps.length ? modelProblem(a) : null], ['answer', output ? sendProblem(a) : null],
  ];
  return all.flatMap(([part, text, step]) => (text ? [{ part, text, step }] : []));
}

const SHOW = 'designer:show-agent-problem';
/** Opens the part of an agent's form that a message is about. */
export const showAgentProblem = (text: string) => window.dispatchEvent(new CustomEvent(SHOW, { detail: text }));
export function onShowAgentProblem(show: (text: string) => void): () => void {
  const listen = (e: Event) => show((e as CustomEvent<string>).detail);
  window.addEventListener(SHOW, listen);
  return () => window.removeEventListener(SHOW, listen);
}
