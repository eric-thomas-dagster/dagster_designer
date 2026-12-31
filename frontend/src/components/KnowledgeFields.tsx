import { useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { connectionsApi } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { useClaudeHere } from '@/hooks/useClaudeHere';
import { CLAUDE_CODE, claudeCodeModel } from '@/lib/claudeCodeModel';
import { CLAUDES, claudeName } from '@/lib/claudeModels';
import { ANSWER_PROVIDERS } from '@/lib/ragQuery';
import { keyForModel } from '@/lib/keyNames';
import { AI_MODELS, choicesIn, defaultChoice, modelName, typesOf, type Choice } from '@/lib/knowledgeStores';
import { ConnectionField } from './ConnectionField';
import { RetiredModelHint } from './RetiredModelHint';
import { SavedKeyField } from './SavedKeyField';

const INPUT = 'w-full mt-1 px-2.5 py-1.5 text-sm font-normal border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500';

/** Where a knowledge base or graph is kept: this project's folder, or a database that's connected once and reused. */
export function StoreField({ label, value, onChange, choices, kinds, local, other, help, disabled }: {
  label: string;
  /** A connection's name, '' for the project folder, or 'other'. */
  value: string;
  onChange: (value: string) => void;
  choices: Choice[];
  kinds: Parameters<typeof typesOf>[0];
  local: string;
  /** A last option for a database that's filled in on the step itself. */
  other?: string;
  help?: string;
  disabled?: boolean;
}) {
  const missing = value && value !== 'other' && !choices.some((c) => c.key === value);
  return (
    <div className="space-y-1">
      <label className="block text-xs font-medium text-gray-700">{label}
        <select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={INPUT}>
          {choices.map((c) => <option key={c.key} value={c.key}>{c.label}: {c.key}</option>)}
          {missing && <option value={value}>{value}</option>}
          <option value="">{local}</option>
          {other && <option value="other">{other}</option>}
        </select>
      </label>
      {help && <p className="text-[11px] text-gray-500">{help}</p>}
      {!disabled && <ConnectionField value="" onChange={onChange} wanted={typesOf(kinds)} hideSelect />}
    </div>
  );
}

export interface ModelChoice { connection: string; provider: string; model: string; apiKeyEnvVar: string; /** Nobody chose it: another one whose key is saved is as good. */ guess?: true }

const withProvider = (provider: string, connection = ''): ModelChoice => ({ connection, provider, ...pick(provider) });
const pick = (provider: string) => ({ model: ANSWER_PROVIDERS[provider].model, apiKeyEnvVar: ANSWER_PROVIDERS[provider].apiKeyEnvVar });

/** The same choice with another model. The key goes along, unless its name is somebody's own. */
const changed = (was: ModelChoice, now: ModelChoice): ModelChoice => ({ ...now, apiKeyEnvVar: keyForModel(was.apiKeyEnvVar, modelName(was.provider, was.model), modelName(now.provider, now.model)) || now.apiKeyEnvVar });

/** Whose models a connection opens. One that takes any provider still has a key of one of them: ANTHROPIC_API_KEY is Claude's. */
export function providerOf(components: Parameters<typeof choicesIn>[0], c: Choice | undefined): string | undefined {
  if (!c || c.provider) return c?.provider;
  const key = String(components.find((x) => x.attributes?.resource_key === c.key)?.attributes?.api_key_env_var ?? '');
  return Object.keys(ANSWER_PROVIDERS).find((p) => ANSWER_PROVIDERS[p].apiKeyEnvVar === key);
}

/** The project's AI connection when it has one, so nothing needs filling in. `claude`: Claude Code is signed in here, and can do it. */
export function firstModel(components: Parameters<typeof choicesIn>[0], claude = false): ModelChoice {
  const c = defaultChoice(choicesIn(components, AI_MODELS));
  if (!c && claude) return claudeCodeModel();
  return c ? withProvider(providerOf(components, c) || 'openai', c.key) : { ...withProvider('openai'), guess: true };
}

/** `firstModel`, told what is saved in the project, for a form that keeps the model in the agent's own settings. */
export function useFirstModel(components: Parameters<typeof choicesIn>[0], claude = false): ModelChoice {
  const projectId = useProjectStore((s) => s.currentProject?.id) ?? '';
  const first = firstModel(components, claude);
  const { data: keys } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId && !!first.guess });
  return (keys && savedInstead(first, keys.keys.filter((k) => k.filled_in).map((k) => k.name))) || first;
}

/** For a guess whose key isn't saved: the first AI whose key is. */
export function savedInstead(value: ModelChoice, saved: string[]): ModelChoice | null {
  const usual = pick(value.provider in ANSWER_PROVIDERS ? value.provider : 'openai');
  if (!value.guess || value.connection || value.model !== usual.model || value.apiKeyEnvVar !== usual.apiKeyEnvVar || saved.includes(value.apiKeyEnvVar)) return null;
  const other = Object.keys(ANSWER_PROVIDERS).find((p) => saved.includes(ANSWER_PROVIDERS[p].apiKeyEnvVar));
  return other ? withProvider(other) : null;
}

export const modelIsReady = (m: ModelChoice) => !!m.model.trim() && (!!m.connection || m.provider === CLAUDE_CODE || !!m.apiKeyEnvVar.trim());

/** Which AI model does the work: through a saved connection, with a key from the environment, or, where the step can (`claude`), by the Claude Code on this computer. */
export function ModelFields({ value, onChange, claude = false }: { value: ModelChoice; onChange: (value: ModelChoice) => void; claude?: boolean }) {
  const here = useClaudeHere();
  const byClaude = value.provider === CLAUDE_CODE && !value.connection;
  const components = useProjectStore((s) => s.currentProject?.components);
  const projectId = useProjectStore((s) => s.currentProject?.id) ?? '';
  const { data: keys } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId && !!value.guess });
  useEffect(() => {
    const better = keys && savedInstead(value, keys.keys.filter((k) => k.filled_in).map((k) => k.name));
    if (better) onChange(better);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the keys are known
  }, [keys]);
  const choices = useMemo(() => choicesIn(components || [], AI_MODELS), [components]);
  const chosen = choices.find((c) => c.key === value.connection);
  const pickConnection = (key: string) => {
    if (key === CLAUDE_CODE) { onChange(claudeCodeModel()); return; }
    const now = useProjectStore.getState().currentProject?.components || [];
    const provider = providerOf(now, choicesIn(now, AI_MODELS).find((x) => x.key === key));
    onChange(byClaude && !provider ? withProvider('openai', key) : !provider || provider === value.provider ? { ...value, connection: key } : withProvider(provider, key));
  };
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <label className="block text-xs font-medium text-gray-700">AI account
          <select value={byClaude ? CLAUDE_CODE : value.connection} onChange={(e) => pickConnection(e.target.value)} className={INPUT}>
            {(byClaude || (claude && here.found)) && <option value={CLAUDE_CODE}>Claude Code on this computer, no key</option>}
            {choices.map((c) => <option key={c.key} value={c.key}>{c.label}: {c.key}</option>)}
            <option value="">Use an API key</option>
          </select>
        </label>
        {!chosen?.provider && !byClaude && (
          <label className="block text-xs font-medium text-gray-700">AI provider
            <select value={value.provider} onChange={(e) => onChange(changed(value, withProvider(e.target.value, value.connection)))} className={INPUT}>
              {Object.entries(ANSWER_PROVIDERS).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
            </select>
          </label>
        )}
        <label className="block text-xs font-medium text-gray-700">Model
          {byClaude ? (
            <select value={value.model} onChange={(e) => onChange({ ...value, model: e.target.value })} className={INPUT}>
              {[...new Set([...CLAUDES.map(([id]) => `${CLAUDE_CODE}/${id}`), value.model])].map((m) => <option key={m} value={m}>{claudeName(m.slice(CLAUDE_CODE.length + 1))}</option>)}
            </select>
          ) : <input value={value.model} onChange={(e) => onChange(changed(value, { ...value, model: e.target.value }))} className={`${INPUT} font-mono`} />}
          <RetiredModelHint model={value.model} />
        </label>
        {!value.connection && !byClaude && (
          <div role="group" aria-label="API key" className="text-xs font-medium text-gray-700">API key
            <div className="mt-1 font-normal"><SavedKeyField projectId={projectId} componentType={value.provider} field="api_key_env_var" value={value.apiKeyEnvVar} onChange={(name) => onChange({ ...value, apiKeyEnvVar: name })} /></div>
          </div>
        )}
      </div>
      {byClaude && (
        <p className="text-xs text-gray-600">
          {here.found && !here.ready && 'Sign in to Claude Code first, under Settings. '}It uses your Claude plan, and works on this computer. Each answer takes a few seconds, so for thousands of rows, or on Dagster+, use a key.
        </p>
      )}
      <ConnectionField value="" onChange={pickConnection} wanted={typesOf(AI_MODELS)} hideSelect />
    </div>
  );
}
