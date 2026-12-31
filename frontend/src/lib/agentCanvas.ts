/** What can be done to an agent on its canvas: adding, joining and parting steps. The settings are the ones the form edits. */
import { isProgram, toolsOf, withTools } from './programStep';
import { asLooker, fromLooker } from './claudeStep';
import { addFlowStep, branchesOf, explicit, INPUT, linesOf, modelOf, pointed, reading, readsFrom, refsOf, settleBranches, STEP_KINDS, stepsOf, usesAgentModel, type FlowLine, type Step, readable } from './agentFlow';
import { lookupsIn, RUNS, toolSettings, withLookup } from './agentLookups';
import { connectionsIn } from './connectionChoices';
import { connectionsUsed, usedThrough } from './mapUses';
import type { ComponentInstance } from '@/types';

type Settings = Record<string, any>;

/** The steps in an order they can run in: each after what it needs, and otherwise as they were. Results are listed in that order too, as the last one counts as the agent's answer. */
export function inOrder(a: Settings): Settings {
  const waiting = [...stepsOf(a)];
  const known = new Set(waiting.map((s) => s.id));
  const done: Step[] = [];
  while (waiting.length) {
    const ready = waiting.findIndex((s) => refsOf(s).every((id) => !known.has(id) || done.some((d) => d.id === id)));
    done.push(...waiting.splice(Math.max(0, ready), 1));
  }
  const saved: string[] = a.outputs?.assets ?? [];
  return { ...a, steps: done, ...(a.outputs ? { outputs: { ...a.outputs, assets: done.map((s) => s.id).filter((id) => saved.includes(id)) } } : {}) };
}

/** Whether `id` needs `other`, directly or through other steps. */
function needs(steps: Step[], id: string, other: string, seen = new Set<string>()): boolean {
  if (id === other) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  const step = steps.find((s) => s.id === id);
  return !!step && refsOf(step).some((r) => needs(steps, r, other, seen));
}

const settled = (before: Settings, a: Settings) => settleBranches(a, before);
const readsMany = (s: Step) => s.op === 'synthesize' || Array.isArray(s.sources);
const change = (a: Settings, id: string, to: (s: Step) => Step): Settings => ({ ...a, steps: stepsOf(a).map((s) => (s.id === id ? to(s) : s)) });

/** `to` reads `from` (or only runs when that picked `branch`), on top of what it reads already if it can read several. Or why that can't be. */
export function joinSteps(a: Settings, from: string, to: string, branch?: string): Settings | string {
  const steps = stepsOf(a);
  const step = steps.find((s) => s.id === to);
  if (!step) return 'Nothing can go before what goes in.';
  if (needs(steps, from, to)) return 'That would go round in a circle: the first step would wait for the second, and the second for the first.';
  if (step.inputs) return 'What this step reads is set by name. Change it under "Everything about this step".';
  if (readsMany(step) && branch !== undefined) return 'A step that combines runs whatever was picked. Put a step on this output first, and join that one to it.';
  const { source: _one, ...rest } = step;
  return settled(a, inOrder(change(a, to, () => (readsMany(step) ? { ...rest, sources: [...new Set([...readsFrom(step), from])] } as Step : reading(step, from, branch, steps)))));
}

/** Without that line: the step reads the others it has, or else what goes into the agent. Null when there's nothing to change. */
export function partSteps(a: Settings, from: string, to: string): Settings | null {
  const step = stepsOf(a).find((s) => s.id === to);
  if (!step || step.inputs) return null;
  const others = readsFrom(step).filter((id) => id !== from);
  if (from === INPUT && !others.length) return null;
  return settled(a, change(a, to, (s) => (readsMany(s) && others.length && !s.when ? { ...s, sources: others } : reading(s, INPUT, undefined, []))));
}

/** A new step that reads `from`, on one of its ways on when it has several. With `before`, it goes in between: that step reads the new one instead. */
export function insertStep(a: Settings, op: string, from: string, before?: string, way?: string): { settings: Settings; id: string } {
  // A specialist that handles its share of a list is no way on: what comes after gets every answer.
  const branch = way !== undefined && branchesOf(stepsOf(a).find((s) => s.id === from)).includes(way) ? way : undefined;
  const next = addFlowStep(a, op);
  const steps = stepsOf(next);
  const id = steps[steps.length - 1].id;
  let settings = change(next, id, (s) => reading(s, from, branch, steps));
  // The shape says what it's for: someone to choose between.
  if (op === 'route') settings = addSpecialist(addSpecialist(settings, id), id);
  if (before) settings = change(settings, before, (s) => (branch === undefined ? pointed(explicit(s), from, [id], true) : reading(s, id, undefined, steps)));
  return { settings: settled(a, inOrder(settings)), id };
}

export function addSpecialist(a: Settings, id: string): Settings {
  const m = modelOf(a);
  return change(a, id, (s) => {
    const list: Settings[] = s.specialists ?? [];
    let n = list.length + 1;
    while (list.some((x) => x.name === `specialist_${n}`)) n++;
    return { ...s, specialists: [...list, { name: `specialist_${n}`, description: '', model: m.model, ...(!m.connection && m.apiKeyEnvVar ? { api_key_env_var: m.apiKeyEnvVar } : {}), system_prompt: '' }] };
  });
}

/** The steps from top to bottom: each after what leads to it, in the order of the ways on. */
export function topToBottom(steps: Step[], ways: (s: Step) => string[]): string[] {
  const lines = linesOf(steps);
  const place = (l: FlowLine) => (l.branch === undefined ? -1 : ways(steps.find((s) => s.id === l.from)!).indexOf(l.branch));
  const order: string[] = [];
  const visit = (id: string) => {
    if (order.includes(id)) return;
    order.push(id);
    lines.filter((l) => l.from === id).sort((x, y) => place(x) - place(y)).forEach((l) => visit(l.to));
  };
  visit(INPUT);
  steps.forEach((s) => visit(s.id));
  return order;
}

/** Those lines for the layout, which puts what comes first at the bottom. */
export const drawnLast = (lines: FlowLine[], order: string[]) =>
  [...lines].sort((x, y) => order.indexOf(y.to) - order.indexOf(x.to)).map((l) => ({ source: l.from, target: l.to }));

/** Whether a step's result becomes a table or file of the project. One always has to. */
export const isSaved = (a: Settings, id: string) => (a.outputs?.assets ?? []).includes(id);
export function saveResult(a: Settings, id: string, on: boolean): Settings {
  const others = (a.outputs?.assets ?? []).filter((x: string) => x !== id);
  if (!on && !others.length) return a;
  return inOrder({ ...a, outputs: { ...a.outputs, assets: on ? [...others, id] : others } });
}

// ── What a step can use ───────────────────────────────────────────

/** Steps that can use tools as they are. One that only writes becomes one that looks things up first: it has the same settings. */
export const canUseTools = (s: Step) => ['tool_use_loop', 'llm_call', 'claude_code', 'codex', 'vibe', 'hermes', 'plan', 'mcp_call'].includes(s.op);

/** One specialist of a step can use it. */
export const giveSpecialist = (a: Settings, id: string, name: string, tool: string, prefix = tool): Settings =>
  change(a, id, (s) => ({ ...s, specialists: (s.specialists ?? []).map((x: Settings) => (x.name === name ? { ...x, ...withLookup(x, tool, true, prefix) } : x)) }));

export function giveTool(a: Settings, id: string, tool: string, prefix = tool): Settings {
  return change(a, id, (s) => (s.op === 'plan' ? { ...s, executor: { ...s.executor, ...withLookup(s.executor ?? {}, tool, true, prefix) } } : s.op === 'mcp_call' ? withServer(s, tool) : s.op === 'claude_code' ? { ...s, ...fromLooker(s, withLookup(asLooker(s), tool, true, prefix)) } : isProgram(s.op) ? { ...s, ...withTools(s, withLookup(toolsOf(s), tool, true, prefix)) } : {
    ...s, ...withLookup(s, tool, true, prefix), op: 'tool_use_loop',
    ...(s.description === STEP_KINDS.llm_call.help ? { description: STEP_KINDS.tool_use_loop.help } : {}),
  }));
}
export const takeTool = (a: Settings, id: string, tool: string, prefix = tool): Settings => change(a, id, (s) => (
  s.op === 'plan' ? { ...s, executor: { ...s.executor, ...withLookup(s.executor ?? {}, tool, false, prefix) } } : s.op === 'mcp_call' ? withServer(s, null) : s.op === 'claude_code' ? { ...s, ...fromLooker(s, withLookup(asLooker(s), tool, false, prefix)) } : isProgram(s.op) ? { ...s, ...withTools(s, withLookup(toolsOf(s), tool, false, prefix)) } : { ...s, ...withLookup(s, tool, false, prefix) }));
/** The service a "use one tool" step calls. Another service has other tools. */
export const withServer = (s: Step, tool: string | null): Step =>
  (s.server?.server_resource_key === tool ? s : { ...s, server: tool ? { server_resource_key: tool } : {}, mcp_tool_name: '', tool_args: {} });

export interface StepTool {
  name: string;
  /** What to take away to remove it. Missing when it belongs to one of the step's specialists or is written out in full. */
  tool?: string;
  /** Something it signs in with, rather than a tool it may call. */
  connection?: true;
}

/** What a step can use, by the names people know. */
export function toolsOn(components: ComponentInstance[], s: Step): StepTool[] {
  const made = new Map([...lookupsIn(components), RUNS].map((l) => [toolSettings(components, l).mcp_server_resource_key, l.assetName]));
  const mine: unknown = s.op === 'plan' ? s.executor?.mcp_servers : s.op === 'mcp_call' ? [s.server] : s.mcp_servers;
  const own: Settings[] = Array.isArray(mine) ? mine : [];
  const theirs: Settings[] = (Array.isArray(s.specialists) ? s.specialists : []).flatMap((x: Settings) => (Array.isArray(x?.mcp_servers) ? x.mcp_servers : []));
  const found = new Map<string, StepTool>();
  for (const [list, itsOwn] of [[own, true], [theirs, false]] as const) {
    for (const server of list) {
      const key = server?.server_resource_key;
      const name = String(made.get(key) ?? key ?? server?.name ?? server?.command ?? server?.url ?? '');
      if (name && !found.has(name)) found.set(name, { name, ...(itsOwn && key ? { tool: key } : {}) });
    }
  }
  return [...found.values()];
}

/** What a step uses, as a person would write it. An address or a command stays as it is. */
export const plainName = (name: string) => name.split(' › ').map((n) => (/^\w+$/.test(n) ? readable(n) : n)).join(' › ');
/** All a step uses besides what it reads: its tools, then the connections it signs in with. What those use in turn is part of the name. */
export function usesOn(components: ComponentInstance[], a: Settings, s: Step): StepTool[] {
  const known = new Set(connectionsIn(components).map((c) => c.key));
  const signsIn = new Set([...(a.llm_resource_key && usesAgentModel(s) ? [String(a.llm_resource_key)] : []), ...connectionsUsed(s, known)]);
  const all: StepTool[] = [...toolsOn(components, s), ...[...signsIn].map((name): StepTool => ({ name, connection: true }))];
  return all.map((t) => ({ ...t, name: [t.name, ...usedThrough(components, t.name, known)].join(' › ') }));
}
