/** What an agent's past runs add up to, for the cards and its own page. */
import { readable } from './agentFlow';

export interface AgentStepRun { cost: number | null; seconds: number | null; tokens: number | null; model: string | null; tools: string[]; /** Times it asked the model. */ calls?: number | null; /** About how many tokens its answer was, when the run kept all of it. */ wrote?: number | null }
/** `at`: seconds. `cost_known`: false when a model without a known price was asked too, so it cost more than this. */
export interface AgentRun { run_id: string; at: number; ok: boolean; cost: number | null; seconds: number | null; tokens: number | null; cost_known: boolean; steps: Record<string, AgentStepRun>; /** Which wording of its instructions it went by. */ version?: string | null }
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
/** Other words in one field of a step. No `find`: added at the end. */
export interface WordEdit { field: string; find: string; replace: string }
/** One step made to read an earlier step, to ask another model, or with other words in its instructions. */
export interface AgentChange { step: string; reads?: string; model?: string; edits?: WordEdit[] }
/** `change`: when Designer can make it. `does` and `why` then say it as something to do. */
export interface Way { text: string; change?: AgentChange; does?: string; why?: string }
/** A smaller model of the same company, so the same key works. */
export function smaller(model: string): string | null {
  const [, before, name] = /^(.*\/)?([^/]+)$/.exec(model) ?? [];
  const to = /^claude-(sonnet|opus|fable)/.test(name ?? '') ? 'claude-haiku-5-5' : /^gpt-5(\.\d+)?$/.test(name ?? '') ? 'gpt-5.4-mini' : null;
  return to && (before ?? '') + to;
}
/** Where money could be saved, dearest first. `reads`: what each step reads. `order`: its steps, first to last, or none when that isn't known. */
export function waysToSpendLess(runs: AgentRun[], reads: (step: string) => string[], order: string[], made: (step: string) => StepMade | undefined = () => undefined): Way[] {
  const steps = stepsIn(runs).filter((s) => (s.tokens ?? 0) >= LOTS && !!s.usualCost); // on a plan of the person's own, a run costs nothing extra
  const out: Way[] = [], dearest = stepsIn(runs).filter((s) => !!s.cost && (usual(runs.map((r) => r.steps[s.id]?.calls ?? null)) ?? 0) >= 4)[0];
  // Two that read the same long thing: the later one can nearly always work from what the first one made of it.
  const found = steps.flatMap((a, i) => steps.slice(i + 1).map((b) => [a, b] as const)).find(([a, b]) => {
    const [x, y] = [reads(a.id), reads(b.id)];
    return x.length > 0 && x.length === y.length && x.every((r) => y.includes(r)) && Math.min(a.tokens!, b.tokens!) / Math.max(a.tokens!, b.tokens!) > 0.75;
  });
  if (found) {
    const [first, later] = [...found].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const known = order.includes(first.id) && order.includes(later.id);
    const saved = known ? later.usualCost! : Math.min(first.usualCost!, later.usualCost!);
    const [one, two, less] = [readable(first.id), readable(later.id), money(saved)];
    out.push({
      text: `${one} and ${two} both read the same thing, about ${inThousands(later.tokens!)} tokens each time. ${known ? `If ${two} read ${one}’s answer instead` : 'If the second read what the first one wrote instead'}, a run would cost about ${less} less.`,
      change: { step: later.id, reads: first.id }, does: known ? `${two} reads ${one}’s answer` : `The second of ${one} and ${two} reads what the first one wrote`, why: `About ${less} less a run. It then only knows what the first one wrote down, so compare the answers.`,
    });
  }
  const most = steps[0];
  if (most) out.push({ text: `${readable(most.id)} uses about ${inThousands(most.tokens!)} tokens a run. Its cost goes down with that number: give it only what is new, or only the parts it needs.` });
  const asks = most && Math.round(usual(runs.map((r) => r.steps[most.id]?.calls ?? null)) ?? 0);
  if (most && asks && asks >= 4 && most.tools.length && !made(most.id)?.per_item) out.push({ text: `${readable(most.id)} asks the AI ${asks} times a run to use its tools. Tell it in its instructions where to look first, or give it fewer tools: half as many questions would save roughly ${money(most.usualCost! / 2)} a run.` });
  const many = dearest && (made(dearest.id)?.op === 'map' || made(dearest.id)?.per_item), rounds = dearest && ['critique_loop', 'best_of_n'].includes(made(dearest.id)?.op ?? '');
  if (dearest && many) out.push({ text: `${readable(dearest.id)} asks the AI about every item on its own. Put a step before it that leaves out the items nobody needs an answer on, or only give it the new ones.` });
  if (dearest && rounds) out.push({ text: `${readable(dearest.id)} asks the AI several times for one answer. If the first one is nearly always good, let it stop sooner.` });
  if (most?.models.length === 1 && (totalsOf(runs).usualCost ?? 0) >= 0.05) {
    const now = most.models[0], name = (m: string) => m.split('/').pop(), to = smaller(now);
    if (to) out.push({ text: `Try ${name(to)} instead of ${name(now)} for ${readable(most.id)}, and compare the answers.`, change: { step: most.id, model: to }, does: `${readable(most.id)} uses ${name(to)}`, why: `A smaller, cheaper model than ${name(now)}. It may miss more, so compare the answers.` });
    else if (!/haiku|mini|small|nano|flash|lite/i.test(now)) out.push({ text: `Try a smaller model than ${name(now)} for ${readable(most.id)}, and compare the answers.` });
  }
  return out;
}

const times = (n: number) => (n === 2 ? 'twice' : `${n} times`);
const short = (m: string) => m.split('/').pop()!;
type StepMade = { op?: string; per_item?: unknown; n?: unknown };
/** Why it asks more than once, from how the step is made. */
function whySoOften(step: StepMade | undefined, calls: number): string | null {
  if (step?.op === 'route' && step.per_item && calls % 2 === 0) return `It takes its items one at a time, ${calls / 2} a run, and asks the AI twice for each: who should answer, and then for the answer.`;
  if (step?.op === 'map' || step?.per_item) return `It takes its items one at a time, and asks the AI ${times(calls)} a run.`;
  if (step?.op === 'critique_loop') return `It writes, has that checked and improves it: the AI is asked ${times(calls)} a run.`;
  if (step?.op === 'best_of_n') return `It writes several versions to pick the best one: the AI is asked ${times(calls)} a run.`;
  return null;
}
/** Why a step costs what it does, in a sentence each, from what its runs recorded. Only for the steps that make up a real part of the cost. */
export function whyItCosts(runs: AgentRun[], made: (step: string) => StepMade | undefined = () => undefined): Record<string, string[]> {
  const steps = stepsIn(runs), whole = sum(numbers(steps.map((s) => s.cost)));
  const out: Record<string, string[]> = {};
  for (const s of steps) {
    if (!whole || !s.cost || s.cost / whole < 0.2 || !s.tokens) continue;
    const mine = runs.map((r) => r.steps[s.id]).filter(Boolean); // newest first
    const said: string[] = [], calls = Math.round(usual(mine.map((x) => x.calls ?? null)) ?? 0), used = usual(mine.map((x) => x.tools.length)) ?? 0, wrote = usual(mine.map((x) => x.wrote ?? null));
    const often = calls > 1 ? whySoOften(made(s.id), calls) : null;
    if (often) said.push(often, `That is about ${inThousands(s.tokens)} tokens together.`);
    else if (calls > 1) said.push(`It asks the AI ${times(calls)} a run${used >= 1 ? ', mostly to use its tools, and everything before is sent again each time' : ''}: about ${inThousands(s.tokens)} tokens together.`);
    else if (calls === 1 && wrote && s.tokens > 10 * wrote) said.push(`Nearly all of it is what it reads and thinks: about ${inThousands(s.tokens - wrote)} tokens, for an answer of about ${inThousands(wrote)}.`);
    else if (calls === 1 && wrote && wrote < s.tokens) said.push(`It uses about ${inThousands(s.tokens)} tokens, ${inThousands(wrote)} of them its answer. Written words cost several times what read ones do.`);
    else if (s.tokens >= 5000) said.push(`It handles about ${inThousands(s.tokens)} tokens a run.`);
    // The same tokens cost several times more on one model than on another.
    const rate = s.cost / sum(numbers(mine.map((x) => x.tokens)));
    const other = steps.filter((o) => o.id !== s.id && o.cost && o.tokens && o.models.length === 1 && s.models.length === 1 && o.models[0] !== s.models[0])
      .map((o) => ({ name: o.models[0], rate: o.cost! / sum(numbers(runs.map((r) => r.steps[o.id]?.tokens ?? null))) })).sort((a, b) => a.rate - b.rate)[0];
    if (other && rate >= 2 * other.rate) said.push(`Its model, ${short(s.models[0])}, cost about ${Math.round(rate / other.rate)} times as much per token as ${short(other.name)}, which another step uses.`);
    if (mine.length >= 6) {
      const third = Math.floor(mine.length / 3), now = usual(mine.slice(0, third).map((x) => x.tokens)), then = usual(mine.slice(-third).map((x) => x.tokens));
      if (now && then && now >= 1.5 * then) said.push(`It has grown: about ${inThousands(then)} tokens a run at first, ${inThousands(now)} now.`);
    }
    if (said.length) out[s.id] = said;
  }
  return out;
}

export const LAST_FAILED = 'The last run didn’t finish.';

/** What is worth knowing about these runs, in a sentence each. */
export function standsOut(runs: AgentRun[]): string[] {
  const out: string[] = [], t = totalsOf(runs), steps = stepsIn(runs), last = runs[0];
  if (last && !last.ok) out.push(LAST_FAILED);
  else if (t.failed > 0) out.push(`${t.failed} of ${t.runs} runs failed.`);
  if (last?.cost && t.usualCost && runs.length >= 4 && last.cost > 2 * t.usualCost) out.push(`The last run cost ${money(last.cost)}, where ${money(t.usualCost)} is usual.`);
  const all = sum(numbers(steps.map((s) => s.cost)));
  if (steps.length > 1 && all > 0 && steps[0].cost! / all >= 0.5 && steps[0].cost! < all) out.push(`${readable(steps[0].id)} is ${Math.round((steps[0].cost! / all) * 100)}% of the cost.`);
  const slow = [...steps].sort((a, b) => (b.seconds ?? 0) - (a.seconds ?? 0))[0];
  if (steps.length > 1 && slow.seconds && slow.seconds >= 10 && slow.seconds >= 0.5 * sum(numbers(steps.map((s) => s.seconds)))) out.push(`${readable(slow.id)} takes the longest, ${howLong(slow.seconds)}.`);
  if (!t.costKnown) out.push('It also used a model without a known price, so it cost more than shown.');
  return out;
}
