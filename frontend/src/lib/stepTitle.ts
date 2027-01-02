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

/** What somebody wrote about a dbt model: dagster-dbt puts the model's SQL under it, and "dbt model <name>" where there is nothing. */
export const withoutSql = (text: string): string => text.replace(/\n*#{2,}\s*Raw SQL:?[\s\S]*$/, '').replace(/^dbt (?:model|seed|snapshot) \S+$/, '').trim();

/** What a step is, in a sentence. One nobody described carries the text of the component it's made with ("Multi-step polars LazyFrame
 *  pipeline in a single Dagster asset"), which is about how and not about this step: in Simple mode, say what it is made from. */
export function stepAbout(data: Record<string, any> | null | undefined, simple = resolveSimpleMode()): string {
  const own = data?.component_attributes, deps: string[] = Array.isArray(data?.deps) ? data!.deps : [];
  const isDbt = Array.isArray(data?.kinds) && data!.kinds.includes('dbt'), said = isDbt ? withoutSql(data?.description || '') : '';
  if (isDbt && (said || !deps.length)) return said;
  if (!isDbt && (!simple || !data?.component_type || !own?.asset_name || own.description || !deps.length)) return data?.description || '';
  const from = deps.map((d) => stepTitle(d, null, true));
  return `Made from ${from.length > 3 ? `${from.slice(0, 2).join(', ')} and ${from.length - 2} more` : from.length > 1 ? `${from.slice(0, -1).join(', ')} and ${from[from.length - 1]}` : from[0]}.`;
}

/** What a group is called where people read it. */
export const groupTitle = (name: string, simple = resolveSimpleMode()): string => (simple && /^[a-z][a-z0-9_]*$/.test(name) ? readable(name) : name);

/** The small labels on a box, without the ones that only repeat how a step is built. */
export function shownKinds(kinds: string[] | null | undefined, simple = false): string[] {
  const words: Record<string, string> = { llm: 'AI', approve: 'approval' };
  // In Simple mode also not what a step is written in or made with: "python" on every box says nothing to somebody who doesn't write it.
  const inner = new Set(['llm_call', 'tool_use_loop', 'mcp_call', ...(simple ? ['python', 'pandas', 'polars', 'dataframe', 'dagster_component', 'dagster component', 'dagster-component'] : [])]);
  return [...new Set((kinds || []).filter((k) => !inner.has(k)).map((k) => words[k] || k.replace(/_/g, ' ')))];
}

/** The same title for a place that only knows the asset's name. */
export function useStepTitle(assetKey: string): string {
  return useProjectStore((s) => {
    const node = s.currentProject?.graph?.nodes?.find((n) => (n.data?.asset_key || n.id) === assetKey);
    return stepTitle(assetKey, node?.data?.source_component as string | undefined);
  });
}
