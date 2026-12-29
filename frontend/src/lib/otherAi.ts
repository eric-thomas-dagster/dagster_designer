/** The same agent with another AI, to try both on the same work. */
import type { ModelChoice } from '@/components/KnowledgeFields';
import type { ServerTools } from '@/services/api';
import { modelOf, stepsOf, withModel, type Step } from './agentFlow';
import { limitOf, prefixOf, withLimit, withLookup } from './agentLookups';
import { A_TRY } from './agentTries';
import { looks } from './claudeStep';
import { canChangeDoer, doneBy, DOERS, lookerOf, withLooker } from './doneBy';

type Settings = Record<string, any>;
export const OTHER_MODEL = 'model';
const CLAUDES: [string, string][] = [['opus', 'Claude Opus'], ['sonnet', 'Claude Sonnet'], ['haiku', 'Claude Haiku']];
const byAPerson = (s: Settings) => canChangeDoer(s as Step) && s.op !== 'tool_use_loop';
/** Whether its AI can be changed: a step that only writes counts when it's the whole agent. */
const can = (a: Settings, s: Step) => canChangeDoer(s, stepsOf(a).length === 1);

/** Who else could do it. An agent whose steps all ask a model can only get another model. */
export function othersFor(a: Settings): { id: string; label: string }[] {
  const doers = stepsOf(a).filter((s) => can(a, s));
  if (!doers.length) return stepsOf(a).length ? [{ id: OTHER_MODEL, label: 'Another AI model, with a key' }] : [];
  const claude = doers.every((s) => s.op === 'claude_code') ? doers[0].model : null;
  return [
    ...CLAUDES.filter(([id]) => id !== claude).map(([id, label]) => ({ id: `claude_code:${id}`, label: `${label}, through Claude Code` })),
    ...['codex', 'vibe'].filter((op) => !doers.every((s) => s.op === op)).map((op) => ({ id: op, label: DOERS[op].label })),
    { id: OTHER_MODEL, label: 'Another AI model, with a key' },
  ];
}

/** In a few words, for above its answers. */
export const nameOfOther = (id: string, model?: ModelChoice) => (id === OTHER_MODEL ? model?.model.trim() || 'Another model' : id.startsWith('claude_code:') ? CLAUDES.find(([c]) => id.endsWith(c))![1] : id === 'codex' ? 'ChatGPT' : 'Mistral Vibe');

/** The agent as the other one does it, and what couldn't come along. */
export function withOther(a: Settings, id: string, model?: ModelChoice): { attributes: Settings; left: string[] } {
  const [op, claude] = id === OTHER_MODEL ? ['tool_use_loop'] : id.split(':');
  const left = new Set<string>();
  const steps = stepsOf(a).map((s) => {
    if (id === OTHER_MODEL ? !byAPerson(s) : !can(a, s)) return s;
    const next = doneBy(s, op);
    next.left.filter((l) => l !== 'the model that was chosen').forEach((l) => left.add(l)); // choosing another one is the point
    return claude ? { ...next.step, model: claude } : next.step;
  });
  const changed = { ...a, steps };
  return { attributes: id === OTHER_MODEL ? withModel(changed, model ?? modelOf(changed)) : changed, left: [...left] };
}

/** The servers of this project its steps may use, by name. */
export const serversOf = (a: Settings): string[] => [...new Set(stepsOf(a).filter((s) => canChangeDoer(s)).flatMap((s) => (lookerOf(s).mcp_servers ?? []).map((m: Settings) => m.server_resource_key).filter(Boolean)))] as string[];

type Tool = NonNullable<ServerTools['tools']>[number];
/** What the server says of itself, or else what the name says. */
const onlyLooks = (t: Tool) => t.read_only ?? looks(t.name);

/** The same agent without this project's tools that change something, and which those are. Trying it several times would do each of them several times. */
export function onlyReading(a: Settings, components: Parameters<typeof prefixOf>[0], offered: Record<string, Tool[]>): { attributes: Settings; without: string[] } {
  const without = new Set<string>();
  const steps = stepsOf(a).map((s) => {
    if (!canChangeDoer(s)) return s;
    let looker = lookerOf(s), changed = false;
    for (const m of looker.mcp_servers ?? []) {
      const key: string = m.server_resource_key ?? '';
      const tools: Tool[] | undefined = offered[key];
      if (!tools) continue;
      const prefix = prefixOf(components, m), had = limitOf(looker, prefix) ?? tools.map((t) => t.name);
      const gone = tools.filter((t) => had.includes(t.name) && !onlyLooks(t)).map((t) => t.name);
      if (!gone.length) continue;
      changed = true;
      gone.forEach((t) => without.add(t));
      const kept = had.filter((t) => !gone.includes(t));
      looker = { ...looker, ...(kept.length ? withLimit(components, looker, prefix, kept) : withLookup(looker, key, false, prefix)) };
    }
    return changed ? { ...s, ...withLooker(s, looker), system_prompt: `${s.system_prompt ?? ''}\n\n${A_TRY}`.trim() } as Step : s;
  });
  return { attributes: without.size ? { ...a, steps } : a, without: [...without] };
}
