/** Checks of a knowledge base: the component library's knowledge_base_eval, which asks it questions through the same search agents use. */
import type { GoldenQuestion, KnowledgeAsks, KnowledgeCheckResult } from '@/services/api';
import { addStep } from './addStep';
import { lookupsIn, saveTool, toolFor } from './agentLookups';
import { extractComponentId } from './componentId';

type Step = { id?: string; component_type: string; attributes?: Record<string, any> };

/** A question as it is typed. */
export interface Row { question: string; words: string; pages: string }
export const EMPTY: Row = { question: '', words: '', pages: '' };
export const PASS = 0.6;
export const LOOK_IN = 5;

const list = (text: string) => [...new Set(text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean))];
export const toRow = (q: GoldenQuestion): Row => ({ question: q.question ?? '', words: (q.expected_terms ?? []).join(', '), pages: (q.expected_sources ?? []).join(', ') });
const used = (rows: Row[]) => rows.filter((r) => r.question.trim() || r.words.trim() || r.pages.trim());

/** What is missing before they can be saved, or null. Words are needed: how well it does is counted in those, and without any a question always passes. */
export function problemOf(rows: Row[]): string | null {
  const some = used(rows);
  if (!some.length) return 'Add at least one question.';
  if (some.some((r) => !r.question.trim())) return 'One of them has no question yet.';
  const none = some.find((r) => !list(r.words).length);
  return none ? `“${none.question.trim()}” needs a word that has to be in what it finds.` : null;
}

/** `before`: the questions as they were, so what else somebody set on one stays. */
export const toGolden = (rows: Row[], before: GoldenQuestion[] = []): GoldenQuestion[] => used(rows).map((r) => {
  const { expected_terms: _t, expected_sources: _s, ...rest } = before.find((q) => q.question === r.question.trim()) ?? { question: '' };
  const pages = list(r.pages);
  return { ...rest, question: r.question.trim(), expected_terms: list(r.words), ...(pages.length ? { expected_sources: pages } : {}) };
});

export const allFound = (r: KnowledgeCheckResult) => !r.missing.length && r.hit !== false;

/** The step that checks this knowledge base. */
export const checksIn = (components: Step[], asset: string) => components.find((c) => extractComponentId(c.component_type) === 'knowledge_base_eval' && [c.attributes?.knowledge_base, c.attributes?.upstream_asset_key].includes(asset));

const nameFor = (asset: string) => `${asset.replace(/\//g, '_')}_eval`;
/** The same as for a deployed one (`settings` in knowledge_checks.py). */
export const checkSettings = (asset: string, search: string, asks: KnowledgeAsks) => ({
  asset_name: nameFor(asset), description: `Asks ${asset} questions, and checks that it finds the right things.`, group_name: 'knowledge', knowledge_base: asset,
  search_resource_key: search, upstream_asset_key: asset, expected_sources_match_mode: 'contains', ...asks,
});

/** Saves the questions in the project, along with the search tool they go through when it has none. */
export async function saveChecks(projectId: string, components: Step[], asset: string, asks: KnowledgeAsks): Promise<void> {
  const had = checksIn(components, asset);
  let settings: Record<string, any> = { ...had?.attributes, ...asks, name: had?.id };
  if (!had) {
    const lookup = lookupsIn(components).find((l) => l.assetName === asset);
    if (!lookup) throw new Error("This kind of knowledge base can't be searched from here yet.");
    const search = toolFor(components, lookup)?.resource_key ?? `${await saveTool(projectId, components, lookup)}_search`;
    let name = nameFor(asset);
    for (let i = 2; components.some((c) => c.id === name); i++) name = `${nameFor(asset)}_${i}`;
    settings = { name, ...checkSettings(asset, search, asks) };
  }
  const saved = await addStep(projectId, 'knowledge_base_eval', settings, !!had);
  if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
}
