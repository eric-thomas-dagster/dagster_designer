import { useProjectStore } from '@/hooks/useProject';
import { readable } from './agentFlow';
import { resolveSimpleMode } from './simpleMode';

/** What a box on the map is called. A step of an agent carries the agent's name in front ("review_replies_draft_replies"), which got
 *  cut off before the part that matters. The box says which agent it belongs to anyway, so the title is the step in words.
 *  In Simple mode every name is: "Cleaned orders", as the Runs page and Today say it, not "cleaned_orders". */
export function stepTitle(assetKey: string, madeBy?: string | null, simple = resolveSimpleMode()): string {
  const agent = String(madeBy || '').replace(/^community_/, '');
  const last = assetKey.split('/').pop() || assetKey;
  const whole = simple && /^[a-z][a-z0-9_]*$/.test(last) ? readable(last) : assetKey;
  if (!agent || !last.startsWith(`${agent}_`)) return whole;
  const step = last.slice(agent.length + 1).replace(/_+/g, ' ').trim();
  return step ? step[0].toUpperCase() + step.slice(1) : whole;
}

/** What a group is called where people read it. */
export const groupTitle = (name: string, simple = resolveSimpleMode()): string => (simple && /^[a-z][a-z0-9_]*$/.test(name) ? readable(name) : name);

/** The small labels on a box, without the ones that only repeat how a step is built. */
export function shownKinds(kinds: string[] | null | undefined, simple = false): string[] {
  const words: Record<string, string> = { llm: 'AI', approve: 'approval' };
  // In Simple mode also not what a step is written in: "python" on every box says nothing to somebody who doesn't write it.
  const inner = new Set(['llm_call', 'tool_use_loop', 'mcp_call', ...(simple ? ['python', 'pandas', 'polars', 'dataframe'] : [])]);
  return [...new Set((kinds || []).filter((k) => !inner.has(k)).map((k) => words[k] || k.replace(/_/g, ' ')))];
}

/** The same title for a place that only knows the asset's name. */
export function useStepTitle(assetKey: string): string {
  return useProjectStore((s) => {
    const node = s.currentProject?.graph?.nodes?.find((n) => (n.data?.asset_key || n.id) === assetKey);
    return stepTitle(assetKey, node?.data?.source_component as string | undefined);
  });
}
