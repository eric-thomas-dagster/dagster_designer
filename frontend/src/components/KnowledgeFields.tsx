import { useMemo } from 'react';
import { useProjectStore } from '@/hooks/useProject';
import { ANSWER_PROVIDERS } from '@/lib/ragQuery';
import { AI_MODELS, choicesIn, defaultChoice, typesOf, type Choice } from '@/lib/knowledgeStores';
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

export interface ModelChoice { connection: string; provider: string; model: string; apiKeyEnvVar: string }

const withProvider = (provider: string, connection = ''): ModelChoice => ({ connection, provider, ...pick(provider) });
const pick = (provider: string) => ({ model: ANSWER_PROVIDERS[provider].model, apiKeyEnvVar: ANSWER_PROVIDERS[provider].apiKeyEnvVar });

/** Whose models a connection opens. One that takes any provider still has a key of one of them: ANTHROPIC_API_KEY is Claude's. */
export function providerOf(components: Parameters<typeof choicesIn>[0], c: Choice | undefined): string | undefined {
  if (!c || c.provider) return c?.provider;
  const key = String(components.find((x) => x.attributes?.resource_key === c.key)?.attributes?.api_key_env_var ?? '');
  return Object.keys(ANSWER_PROVIDERS).find((p) => ANSWER_PROVIDERS[p].apiKeyEnvVar === key);
}

/** The project's AI connection when it has one, so nothing needs filling in. */
export function firstModel(components: Parameters<typeof choicesIn>[0]): ModelChoice {
  const c = defaultChoice(choicesIn(components, AI_MODELS));
  return withProvider(providerOf(components, c) || 'openai', c?.key);
}

export const modelIsReady = (m: ModelChoice) => !!m.model.trim() && (!!m.connection || !!m.apiKeyEnvVar.trim());

/** Which AI model does the work: through a saved connection, or with a key from the environment. */
export function ModelFields({ value, onChange }: { value: ModelChoice; onChange: (value: ModelChoice) => void }) {
  const components = useProjectStore((s) => s.currentProject?.components);
  const projectId = useProjectStore((s) => s.currentProject?.id) ?? '';
  const choices = useMemo(() => choicesIn(components || [], AI_MODELS), [components]);
  const chosen = choices.find((c) => c.key === value.connection);
  const pickConnection = (key: string) => {
    const now = useProjectStore.getState().currentProject?.components || [];
    const provider = providerOf(now, choicesIn(now, AI_MODELS).find((x) => x.key === key));
    onChange(!provider || provider === value.provider ? { ...value, connection: key } : withProvider(provider, key));
  };
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <label className="block text-xs font-medium text-gray-700">AI account
          <select value={value.connection} onChange={(e) => pickConnection(e.target.value)} className={INPUT}>
            {choices.map((c) => <option key={c.key} value={c.key}>{c.label}: {c.key}</option>)}
            <option value="">Use an API key</option>
          </select>
        </label>
        {!chosen?.provider && (
          <label className="block text-xs font-medium text-gray-700">AI provider
            <select value={value.provider} onChange={(e) => onChange(withProvider(e.target.value, value.connection))} className={INPUT}>
              {Object.entries(ANSWER_PROVIDERS).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
            </select>
          </label>
        )}
        <label className="block text-xs font-medium text-gray-700">Model
          <input value={value.model} onChange={(e) => onChange({ ...value, model: e.target.value })} className={`${INPUT} font-mono`} />
          <RetiredModelHint model={value.model} />
        </label>
        {!value.connection && (
          <div role="group" aria-label="API key" className="text-xs font-medium text-gray-700">API key
            <div className="mt-1 font-normal"><SavedKeyField projectId={projectId} componentType={value.provider} field="api_key_env_var" value={value.apiKeyEnvVar} onChange={(name) => onChange({ ...value, apiKeyEnvVar: name })} /></div>
          </div>
        )}
      </div>
      <ConnectionField value="" onChange={pickConnection} wanted={typesOf(AI_MODELS)} hideSelect />
    </div>
  );
}
