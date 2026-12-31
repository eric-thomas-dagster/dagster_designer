import { fitsCleaning } from './knowledgeCleaning';

/** Guided screens show the settings most people need. Saving replaces a step's settings, so what a screen doesn't show has to be
 *  carried over, or opening and saving a step would quietly remove it. */
type Settings = Record<string, any>;

export const without = (settings: Settings, keys: string[]): Settings =>
  Object.fromEntries(Object.entries(settings).filter(([k]) => !keys.includes(k)));

/**
 * The step's saved settings with the screen's on top. `clearable` names the settings the screen shows but leaves out when
 * they're empty: missing from `config`, they were cleared.
 */
export const keepOtherSettings = (saved: Settings, config: Settings, clearable: string[] = []): Settings => ({
  ...without(saved, clearable), ...config,
});

const KNOWLEDGE_BASE_STEPS = ['chunk', 'sensitivity', 'dedupe', 'classify', 'stamp', 'embed', 'write_vector_store'];

/** Whether the knowledge base screen can show every step: each kind it knows, once, in its order. Others need the full form. */
export function fitsKnowledgeBaseForm(attributes?: Settings | null): boolean {
  const steps = attributes?.steps;
  if (steps === undefined || steps === null) return true;
  if (!Array.isArray(steps)) return false;
  const at = steps.map((s) => KNOWLEDGE_BASE_STEPS.indexOf(s?.op));
  // The screen writes them as one line, each reading the one before.
  const inLine = steps.every((s, i) => s?.source === undefined || s.source === steps[i - 1]?.id);
  return inLine && at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1])) 
    && fitsCleaning(steps) && (!steps.some((s) => s?.op === 'stamp') || (attributes?.execution_mode !== 'sql' && (steps.find((s) => s?.op === 'write_vector_store')?.provider ?? 'chromadb') === 'chromadb'));
}
