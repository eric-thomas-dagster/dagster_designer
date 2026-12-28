/** What an agent's past runs add up to, for the cards and its own page. */
import { readable } from './agentFlow';

export interface AgentStepRun { cost: number | null; seconds: number | null; tokens: number | null; model: string | null; tools: string[] }
/** `at`: seconds. `cost_known`: false when a model without a known price was asked too, so it cost more than this. */
export interface AgentRun { run_id: string; at: number; ok: boolean; cost: number | null; seconds: number | null; tokens: number | null; cost_known: boolean; steps: Record<string, AgentStepRun> }
/** Newest run first. `more`: there are older ones. */
export interface AgentHistory { runs: AgentRun[]; more: boolean }

export const DAYS = [7, 30, 90] as const;
export const money = (n: number) => (n > 0 && n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
export const howLong = (s: number) => (s < 1 ? 'under a second' : s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
export const inThousands = (n: number) => (n < 1000 ? String(Math.round(n)) : n < 1e6 ? `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}K` : `${(n / 1e6).toFixed(1)}M`);

const numbers = (all: Array<number | null>) => all.filter((n): n is number => n !== null);
const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);
/** The middle one, so a single odd run doesn't change what is usual. */
export const usual = (all: Array<number | null>): number | null => {
  const s = numbers(all).sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null;
};

export const within = (h: AgentHistory | undefined, days: number, now = Date.now()): AgentRun[] => (h?.runs ?? []).filter((r) => r.at * 1000 >= now - days * 86_400_000);
/** Whether the oldest run that is known falls in the period, with more before it: the totals are then of the last runs only. */
export const isPartOf = (h: AgentHistory | undefined, days: number, now = Date.now()) => !!h?.more && h.runs.length > 0 && h.runs[h.runs.length - 1].at * 1000 >= now - days * 86_400_000;

export interface AgentTotals { runs: number; failed: number; cost: number | null; costKnown: boolean; tokens: number | null; seconds: number | null; usualCost: number | null }
export function totalsOf(runs: AgentRun[]): AgentTotals {
  const costs = numbers(runs.map((r) => r.cost)), tokens = numbers(runs.map((r) => r.tokens));
  return {
    runs: runs.length, failed: runs.filter((r) => !r.ok).length, cost: costs.length ? sum(costs) : null, costKnown: runs.every((r) => r.cost_known),
    tokens: tokens.length ? sum(tokens) : null, seconds: usual(runs.map((r) => r.seconds)), usualCost: usual(runs.map((r) => r.cost)),
  };
}

export interface StepTotals { id: string; runs: number; tokens: number | null; cost: number | null; usualCost: number | null; seconds: number | null; models: string[]; tools: Array<{ name: string; times: number }> }
/** What each step came to over these runs, the dearest first. */
export function stepsIn(runs: AgentRun[]): StepTotals[] {
  const by = new Map<string, AgentStepRun[]>();
  for (const r of runs) for (const [id, s] of Object.entries(r.steps)) by.set(id, [...(by.get(id) ?? []), s]);
  return [...by].map(([id, all]) => {
    const costs = numbers(all.map((s) => s.cost)), times = new Map<string, number>();
    for (const t of all.flatMap((s) => s.tools)) times.set(t, (times.get(t) ?? 0) + 1);
    return {
      id, runs: all.length, tokens: usual(all.map((s) => s.tokens)), cost: costs.length ? sum(costs) : null, usualCost: usual(all.map((s) => s.cost)), seconds: usual(all.map((s) => s.seconds)),
      models: [...new Set(all.map((s) => s.model).filter((m): m is string => !!m))], tools: [...times].map(([name, n]) => ({ name, times: n })).sort((a, b) => b.times - a.times),
    };
  }).sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1));
}

const LOTS = 20_000;
/** Where money could be saved, dearest first. `reads`: what each step reads; `source` is what goes in. */
export function waysToSpendLess(runs: AgentRun[], reads: (step: string) => string[]): string[] {
  const steps = stepsIn(runs).filter((s) => (s.tokens ?? 0) >= LOTS && s.usualCost !== null);
  const out: string[] = [];
  // Two that read the same long thing: the second can nearly always work from what the first one made of it.
  const pair = steps.flatMap((a, i) => steps.slice(i + 1).map((b) => [a, b] as const)).find(([a, b]) => {
    const [x, y] = [reads(a.id), reads(b.id)];
    return x.length > 0 && x.length === y.length && x.every((r) => y.includes(r)) && Math.min(a.tokens!, b.tokens!) / Math.max(a.tokens!, b.tokens!) > 0.75;
  });
  if (pair) out.push(`${readable(pair[0].id)} and ${readable(pair[1].id)} both read the same thing, about ${inThousands(pair[1].tokens!)} tokens each time. If ${readable(pair[1].id)} read ${readable(pair[0].id)}’s answer instead, a run would cost about ${money(pair[1].usualCost!)} less.`);
  const most = steps[0];
  if (most) out.push(`${readable(most.id)} uses about ${inThousands(most.tokens!)} tokens a run. Its cost goes down with that number: give it only what is new, or only the parts it needs.`);
  const t = totalsOf(runs);
  if (most?.models.length === 1 && (t.usualCost ?? 0) >= 0.05) out.push(`Try a smaller model than ${most.models[0].split('/').pop()} for ${readable(most.id)}, and compare the answers.`);
  return out;
}

/** What is worth knowing about these runs, in a sentence each. */
export function standsOut(runs: AgentRun[]): string[] {
  const out: string[] = [], t = totalsOf(runs), steps = stepsIn(runs), last = runs[0];
  if (last && !last.ok) out.push('The last run failed.');
  else if (t.failed > 0) out.push(`${t.failed} of ${t.runs} runs failed.`);
  if (last?.cost && t.usualCost && runs.length >= 4 && last.cost > 2 * t.usualCost) out.push(`The last run cost ${money(last.cost)}, where ${money(t.usualCost)} is usual.`);
  const all = sum(numbers(steps.map((s) => s.cost)));
  if (steps.length > 1 && all > 0 && steps[0].cost! / all >= 0.5) out.push(`${readable(steps[0].id)} is ${Math.round((steps[0].cost! / all) * 100)}% of the cost.`);
  const slow = [...steps].sort((a, b) => (b.seconds ?? 0) - (a.seconds ?? 0))[0];
  if (steps.length > 1 && slow.seconds && slow.seconds >= 10 && slow.seconds >= 0.5 * sum(numbers(steps.map((s) => s.seconds)))) out.push(`${readable(slow.id)} takes the longest, ${howLong(slow.seconds)}.`);
  if (!t.costKnown) out.push('It also used a model without a known price, so it cost more than shown.');
  return out;
}
