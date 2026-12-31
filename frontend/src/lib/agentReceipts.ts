/** What people thought of an agent's answers, added up. */
import type { AgentRating, ReceiptStep } from '@/services/api';
import type { AgentRun } from './agentHistory';
import { readable } from './agentFlow';

type Ratings = Record<string, AgentRating> | undefined;
export interface Rated { good: number; of: number }
export const ratedIn = (runs: AgentRun[], ratings: Ratings): Rated => {
  const all = runs.flatMap((r) => ratings?.[r.run_id] ?? []).filter((r) => r.good !== null);
  return { good: all.filter((r) => r.good).length, of: all.length };
};

/** Did the last change of its instructions help? Only said when there is something on both sides to compare. */
export function sinceTheChange(runs: AgentRun[], ratings: Ratings): { now: Rated; before: Rated } | null {
  const version = runs.find((r) => r.version)?.version;
  if (!version) return null;
  const first = runs.map((r) => r.version).lastIndexOf(version);
  const now = ratedIn(runs.filter((r) => r.version === version), ratings);
  const before = ratedIn(runs.slice(first + 1).filter((r) => r.version && r.version !== version), ratings);
  return now.of && before.of ? { now, before } : null;
}

export const outOf = (r: Rated) => `${r.good} of ${r.of}`;

/** One line for a tool it used: "Docs search knowledge: refunds". */
export const callName = (tool: string) => readable(tool.replace(/^mcp__/, '').replace(/__/g, ' '));

/** The answer of the run: what its last step that said something wrote. */
export const answerOf = (steps: ReceiptStep[]) => [...steps].reverse().find((s) => s.text && s.op !== 'approve') ?? null;
