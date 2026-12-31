/** Another AI for when the usual one can't answer: no credits left, a refused key, its limit reached, or it can't be reached. */
import type { BatchInstallItem } from './installViaCli';
import { isOlder } from './agentLookups';
import { CLAUDE_CODE, claudeCodeModel } from './claudeCodeModel';
import { claudeName } from './claudeModels';
import { modelName } from './knowledgeStores';
import { ANSWER_PROVIDERS } from './ragQuery';

/** The first library that can. */
export const BACKUP_SINCE = '0.10.339';
const HAVE_IT = ['agentic_pipeline', 'data_enricher', 'image_captioner', 'image_llm_extractor'];

export const providerIn = (model: string): string =>
  (model.includes('/') ? model.split('/')[0] : /^claude/.test(model) ? 'anthropic' : /^gemini/.test(model) ? 'gemini' : 'openai');

export const nameOf = (model: string): string => {
  const provider = providerIn(model), own = model.split('/').pop()!;
  const name = /^claude/.test(own) ? claudeName(own) : own;
  return provider === CLAUDE_CODE ? `Claude Code on this computer (${name})` : `${ANSWER_PROVIDERS[provider]?.label ?? provider} (${name})`;
};

/** The AIs of other providers whose key is there, under the name a backup looks for. `claude`: Claude Code is signed in here, and can do it. */
export function backupsFor(model: string, keys: { name: string; filled_in: boolean }[], claude = false): string[] {
  const there = new Set(keys.filter((k) => k.filled_in).map((k) => k.name));
  const others = Object.entries(ANSWER_PROVIDERS).filter(([id, p]) => id !== providerIn(model) && there.has(p.apiKeyEnvVar)).map(([id, p]) => modelName(id, p.model));
  return claude && providerIn(model) !== CLAUDE_CODE ? [...others, claudeCodeModel().model] : others;
}

export const hasAiStep = (items: BatchInstallItem[]) => items.some((i) => HAVE_IT.includes(i.component_id) && asksAModel(i));
const asksAModel = (i: BatchInstallItem) => i.component_id !== 'agentic_pipeline' || JSON.stringify(i.attributes.steps ?? []).includes('"model"');

/** A template's steps with this backup on each that asks an AI. */
export function withBackup(items: BatchInstallItem[], backup: string): BatchInstallItem[] {
  if (!backup) return items;
  return items.map((i) => (!HAVE_IT.includes(i.component_id) || !asksAModel(i) ? i : {
    ...i, needs_version: i.needs_version && !isOlder(i.needs_version, BACKUP_SINCE) ? i.needs_version : BACKUP_SINCE,
    attributes: { ...i.attributes, fallback_models: [backup] },
  }));
}
