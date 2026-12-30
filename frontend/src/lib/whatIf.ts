/** Doing one step of an earlier run again with other instructions or another model, to see what it would have said. */
import type { AgentLastRun } from '@/services/api';
import { INPUT, readable, readsFrom, stepsOf, type Step } from './agentFlow';
import type { Way } from './agentHistory';
import { followsInstructions } from './changeAnswer';
import { CLAUDES, claudeName } from './claudeModels';

type Settings = Record<string, any>;
export interface Other { instructions: string; model: string }

export const asItIs = (s: Step): Other => ({ instructions: String(s.system_prompt ?? ''), model: String(s.model ?? '') });

/** Why this step can't be done again by itself, or null. */
export function whyNot(a: Settings, step: string, last: AgentLastRun | null): string | null {
  const s = stepsOf(a).find((x) => x.id === step);
  if (!s || !followsInstructions(s.op)) return 'Only a step that writes its answer by instructions can be done differently.';
  if (last?.steps[step]?.state !== 'done') return 'It has no answer to compare with yet. Run it first.';
  const lost = readsFrom(s).find((r) => r !== INPUT && (!last.steps[r] || (last.steps[r].state === 'done' && !last.steps[r].text) || last.steps[r].cut));
  return lost ? 'What it read in that run isn’t all there any more.' : null;
}

/** The agent with that step done the other way. */
export const withOtherWay = (a: Settings, step: string, o: Other): Settings => ({
  ...a, steps: stepsOf(a).map((s) => (s.id !== step ? s : { ...s, system_prompt: o.instructions, ...(o.model.trim() ? { model: o.model.trim() } : {}) })) });

/** For the try: the step always runs, also when it was only for some cases. */
export const alwaysRun = (a: Settings, step: string): Settings => ({ ...a, steps: stepsOf(a).map((s) => { if (s.id !== step) return s; const { when: _when, ...rest } = s; return rest as Step; }) });

export const givenIn = (last: AgentLastRun): Record<string, { text?: string; picked?: string | null }> =>
  Object.fromEntries(Object.entries(last.steps).filter(([, s]) => s.state === 'done').map(([id, s]) => [id, { text: s.text, picked: s.picked }]));

/** Other models that use the same key or plan. Only Claude's are known by name here; any other can be typed. */
export function modelsLike(model: string): { id: string; label: string }[] {
  const at = model.lastIndexOf('/') + 1, prefix = model.slice(0, at), bare = model.slice(at);
  if (!/^(claude|opus|sonnet|haiku)/.test(bare) || (prefix && prefix !== 'anthropic/')) return [];
  return [...(CLAUDES.some(([id]) => id === bare) ? [] : [{ id: model, label: `${claudeName(bare)} (now)` }]), ...CLAUDES.map(([id, label]) => ({ id: prefix + id, label: id === bare ? `${label} (now)` : label }))];
}

/** The same change for an agent that lives in a repository: which words become which. Null when nothing is different. */
export function wayTo(s: Step, o: Other): Way | null {
  const was = asItIs(s), model = o.model.trim(), words = o.instructions !== was.instructions && !!was.instructions && !!o.instructions.trim(), other = !!model && model !== was.model;
  if (!words && !other) return null;
  const name = readable(s.id);
  return {
    text: name, does: words && other ? `${name} gets other instructions and another model` : words ? `${name} gets other instructions` : `${name} uses ${model}`, why: 'Your own change. Compare the answers before you merge it.',
    change: { step: s.id, ...(other ? { model } : {}), ...(words ? { edits: [{ field: 'system_prompt', find: was.instructions, replace: o.instructions }] } : {}) },
  };
}

/** Which steps answered in either run, and which of those said something else. */
export function differing(ids: string[], live: AgentLastRun | null, copy: AgentLastRun | null): { all: string[]; changed: string[] } {
  const says = (r: AgentLastRun | null, id: string) => (r?.steps[id]?.text ?? '').trim();
  const all = ids.filter((id) => says(live, id) || says(copy, id));
  return { all, changed: all.filter((id) => says(live, id) !== says(copy, id)) };
}
