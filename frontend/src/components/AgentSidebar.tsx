import { useMemo } from 'react';
import Editor from '@monaco-editor/react';
import { Bot, Plus, X, Server, Sparkles } from 'lucide-react';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { isAgent } from '@/lib/agentLookups';
import { GEMINI_MODELS, GROK_MODEL, LITELLM_GEMINI } from '@/lib/aiModels';
import { keyForModel, modelKeyName } from '@/lib/keyNames';
import { KeyNameField } from './KeyNameField';
import { AgentLookups } from './AgentLookups';
import { RetiredModelHint } from './RetiredModelHint';

interface AgentSidebarProps {
  attributes: Record<string, any>;
  onChange: (name: string, next: any) => void;
  onOpenAdvanced?: () => void;
  componentType?: string;
  /** The step's own settings, by name. */
  properties?: Record<string, any>;
}

/**
 * Specialized sidebar for MCP-tool-using LLM agents:
 *  * anthropic_agent
 *  * gemini_agent
 *  * (future: openai_agent, groq_agent)
 *
 * Shape is LLM + tool loop: task prompt, system prompt, model, tool
 * budget (max_iterations), and an MCP server list — each entry a
 * {name, url, auth_env_var} triple. The agent picks tools from these
 * MCP servers at each iteration until it decides the task is done.
 */

interface Provider {
  id: string;
  label: string;
  models: string[];
  match: (t: string) => boolean;
  hasThinkingBudget?: boolean;
}
const PROVIDERS: Provider[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'],
    match: (t) => /anthropic|claude/i.test(t),
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    models: GEMINI_MODELS,
    match: (t) => /gemini|google/i.test(t),
    hasThinkingBudget: true,
  },
  { id: 'litellm', label: 'LiteLLM', models: ['openai/gpt-5.4-mini', 'anthropic/claude-haiku-5-5', LITELLM_GEMINI, 'mistral/mistral-large-latest', 'mistral/mistral-small-latest', 'nvidia_nim/nvidia/nemotron-3.5-super-vl-120b-a12b', 'nvidia_nim/openai/gpt-oss-20b', `xai/${GROK_MODEL}`], match: (t) => /litellm/i.test(t) },
  { id: 'openai', label: 'OpenAI', models: ['gpt-5.4-mini', 'gpt-5.5'], match: (t) => /openai/i.test(t) },
];
const KEY_VARIABLES: Record<string, string> = { anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY' };
function detectProvider(t: string): Provider {
  return PROVIDERS.find((p) => p.match(t)) ?? PROVIDERS[0];
}

interface McpServer {
  name?: string;
  url?: string;
  type?: string;
  command?: string[];
  headers?: Record<string, string>;
  server_resource_key?: string;
}

// The key is written as "Bearer ${NAME}": the agent fills it in when it runs, so it's never in the file.
const keyVariable = (s: McpServer) => /^Bearer \$\{(.*)\}$/.exec(s.headers?.Authorization ?? '')?.[1] ?? '';
const withKey = (name: string, headers: Record<string, string> = {}) => {
  const { Authorization: _old, ...others } = headers;
  return name ? { ...others, Authorization: `Bearer \${${name}}` } : Object.keys(others).length ? others : undefined;
};

// This form used to write `transport` and `auth_env_var`, which no agent accepts; read those as what they meant.
export function normalizeServers(v: any): McpServer[] {
  if (!Array.isArray(v)) return [];
  return v.map((s) => {
    if (!s || typeof s !== 'object') return {};
    const { transport, auth_env_var: key, ...rest } = s;
    const type = transport || rest.type || (/^https?:/.test(rest.url ?? '') ? 'http' : undefined);
    return { ...rest, ...(type ? { type } : {}), ...(key ? { headers: withKey(key, rest.headers) } : {}) };
  });
}

// Well-known MCP servers users commonly wire up. Presets speed up demos.
const PRESETS: { label: string; server: McpServer }[] = [
  { label: 'GitHub', server: { name: 'github', type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: withKey('GITHUB_TOKEN') } },
  { label: 'Files in this project', server: { name: 'files', type: 'stdio', command: ['npx', '-y', '@modelcontextprotocol/server-filesystem', '.'] } },
];

export function AgentSidebar({ attributes, onChange, onOpenAdvanced, componentType, properties }: AgentSidebarProps) {
  const isDark = useIsDarkMode();
  const provider = useMemo(() => detectProvider(componentType || ''), [componentType]);

  const model = (attributes.model as string) ?? '';
  const prompt = (attributes.prompt as string) ?? '';
  const systemPrompt = (attributes.system_prompt as string) ?? '';
  const apiKeyEnvVar = (attributes.api_key_env_var as string) ?? '';
  // The key the step uses when it names none. A connection brings its own.
  const ownKey = attributes.resource_key ? '' : (properties?.api_key_env_var?.default as string) ?? '';
  // Only this one runs models of any provider.
  const anyModel = provider.id === 'litellm';
  const usualKey = anyModel ? modelKeyName(model) : (properties?.api_key_env_var?.default as string) || (KEY_VARIABLES[provider.id] ?? modelKeyName(model));
  const setModel = (next: string) => {
    onChange('model', next);
    const key = apiKeyEnvVar || ownKey, now = keyForModel(key, model, next);
    if (anyModel && !attributes.resource_key && key && now !== key) onChange('api_key_env_var', now);
  };
  const temperature = numeric(attributes.temperature, 1.0);
  const maxTokens = numeric(attributes.max_tokens ?? attributes.max_output_tokens, 4096);
  const maxIterations = numeric(attributes.max_iterations, 10);
  const thinkingBudget = numeric(attributes.thinking_budget, 0);
  const servers = normalizeServers(attributes.mcp_servers);

  const setServers = (next: McpServer[]) => onChange('mcp_servers', next);
  const addServer = (preset?: McpServer) =>
    setServers([...servers, preset ?? { name: '', type: 'http', url: '' }]);
  const removeServer = (i: number) => setServers(servers.filter((_, idx) => idx !== i));
  const updateServer = (i: number, patch: Partial<McpServer>) =>
    setServers(servers.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));

  const keyBox = (s: McpServer, i: number) => {
    const onTheWeb = s.type === 'http' || s.type === 'sse';
    const setKey = (name: string) => updateServer(i, { headers: withKey(name.trim(), s.headers) });
    const box = (
      <input
        value={keyVariable(s)}
        onChange={(e) => setKey(e.target.value)}
        disabled={!onTheWeb}
        placeholder={onTheWeb ? 'name of its key' : 'no key'}
        className="w-full px-2 py-1 text-xs font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
      />
    );
    if (!onTheWeb) return box;
    const usual = `${(s.name || 'mcp_server').replace(/\W+/g, '_')}_TOKEN`.toUpperCase();
    return (
      <div className="col-span-2">
        <span className="text-[10px] text-gray-500">Key, if it needs one</span>
        <KeyNameField label={`Key of ${s.name || 'this server'}`} usual={usual} value={keyVariable(s)} onChange={setKey}>{box}</KeyNameField>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
          <Bot className="w-4 h-4 text-primary" />
          {provider.label} agent
        </h3>
        <p className="text-[11px] text-gray-500 mt-0.5">
          Give it a task. It decides what to look up and which tools to use, then answers.
        </p>
      </div>

      {/* Model + credentials */}
      <section className="space-y-2">
        <div>
          <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Model</label>
          <input
            list={`agent-models-${provider.id}`}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={provider.models[0]}
            className="w-full px-2 py-1.5 text-xs font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <datalist id={`agent-models-${provider.id}`}>
            {provider.models.map((m) => <option key={m} value={m} />)}
          </datalist>
          <RetiredModelHint model={model} />
        </div>
        <div>
          <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">API key</label>
          <KeyNameField label="API key" usual={usualKey} value={(attributes.api_key_env_var as string) ?? ownKey} onChange={(name) => onChange('api_key_env_var', name)} optional={!attributes.resource_key && !ownKey}>
            <input
              value={apiKeyEnvVar}
              onChange={(e) => onChange('api_key_env_var', e.target.value)}
              placeholder={usualKey}
              className="w-full px-2 py-1.5 text-xs font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </KeyNameField>
        </div>
      </section>

      {/* System prompt */}
      <section>
        <label className="text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1 block">
          System prompt
        </label>
        <div className="border border-gray-200 rounded overflow-hidden">
          <Editor
            height="80px"
            defaultLanguage="markdown"
            value={systemPrompt}
            onChange={(v) => onChange('system_prompt', v ?? '')}
            theme={isDark ? 'vs-dark' : 'vs-light'}
            options={{
              minimap: { enabled: false },
              lineNumbers: 'off',
              fontSize: 12,
              scrollBeyondLastLine: false,
              wordWrap: 'on',
              padding: { top: 6, bottom: 6 },
            }}
          />
        </div>
      </section>

      {/* Task / user prompt */}
      <section>
        <label className="text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1 block">
          Task
        </label>
        <div className="border border-gray-200 rounded overflow-hidden">
          <Editor
            height="120px"
            defaultLanguage="markdown"
            value={prompt}
            onChange={(v) => onChange('prompt', v ?? '')}
            theme={isDark ? 'vs-dark' : 'vs-light'}
            options={{
              minimap: { enabled: false },
              lineNumbers: 'off',
              fontSize: 12,
              scrollBeyondLastLine: false,
              wordWrap: 'on',
              padding: { top: 6, bottom: 6 },
            }}
          />
        </div>
        <p className="text-[10px] text-gray-500 mt-1">
          What the agent should accomplish. It may look things up and use tools up to <strong>{maxIterations}</strong> times before settling on a final answer.
        </p>
      </section>

      {isAgent(componentType) && <AgentLookups attributes={attributes} onChange={(changed) => Object.entries(changed).forEach(([k, v]) => onChange(k, v))} />}

      {/* Servers written into this agent alone. New ones are registered above, where every agent can use them. */}
      {(!isAgent(componentType) || servers.some((s) => !s.server_resource_key)) && <section>
        <div className="flex items-center justify-between mb-2">
          <label className="text-xs font-semibold text-gray-700 uppercase tracking-wider">
            Other tools (MCP servers)
          </label>
          <span className="text-[10px] text-gray-400">{servers.filter((s) => !s.server_resource_key).length} attached</span>
        </div>

        {/* Preset chips */}
        <div className="flex flex-wrap gap-1 mb-2">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => addServer(p.server)}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded border border-gray-200 text-gray-700 hover:border-primary/40 hover:bg-primary/5"
            >
              <Sparkles className="w-3 h-3 text-primary/60" />
              + {p.label}
            </button>
          ))}
        </div>

        <div className="space-y-2">
          {servers.every((s) => s.server_resource_key) && (
            <div className="p-3 rounded border border-dashed border-gray-300 text-[11px] text-gray-500 text-center">
              None yet — pick a preset above or add a custom one below.<br />
              Without any, it only uses what you ticked above.
            </div>
          )}
          {servers.map((s, i) => !s.server_resource_key && (
            <div key={i} className="p-2 rounded border border-gray-200 bg-gray-50 space-y-1.5">
              <div className="flex items-center gap-2">
                <Server className="w-3.5 h-3.5 text-gray-500" />
                <input
                  value={s.name ?? ''}
                  onChange={(e) => updateServer(i, { name: e.target.value })}
                  placeholder="server name"
                  className="flex-1 min-w-0 px-2 py-1 text-xs font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                <button
                  type="button"
                  onClick={() => removeServer(i)}
                  className="p-1 text-gray-400 hover:text-gray-700"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <input
                value={s.type === 'http' || s.type === 'sse' ? s.url ?? '' : (s.command ?? []).join(' ')}
                onChange={(e) => updateServer(i, s.type === 'http' || s.type === 'sse' ? { url: e.target.value } : { command: e.target.value.split(' ') })}
                placeholder={s.type === 'http' || s.type === 'sse' ? 'https://...' : 'npx -y package-name'}
                className="w-full px-2 py-1 text-xs font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <div className="grid grid-cols-2 gap-2">
                {keyBox(s, i)}
                <select
                  value={s.type ?? 'stdio'}
                  onChange={(e) => updateServer(i, e.target.value === 'stdio' ? { type: 'stdio', url: undefined, headers: undefined } : { type: e.target.value, command: undefined })}
                  className="w-full px-2 py-1 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                >
                  <option value="http">http</option>
                  <option value="sse">sse</option>
                  <option value="stdio">stdio</option>
                </select>
              </div>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => addServer()}
          className="mt-2 inline-flex items-center gap-1 px-2 py-1 text-xs text-primary hover:bg-primary/5 rounded"
        >
          <Plus className="w-3 h-3" /> Add another MCP server
        </button>
      </section>}

      {/* Iteration + sampling knobs */}
      <section className="space-y-2">
        <SliderRow
          label="Tool-use iteration budget"
          value={maxIterations}
          min={1}
          max={30}
          step={1}
          hint="How many tool → response loops the agent gets before it must answer."
          onChange={(v) => onChange('max_iterations', v)}
        />
        <SliderRow
          label="Temperature"
          value={temperature}
          min={0}
          max={2}
          step={0.05}
          hint="0 = deterministic decisions; higher = more exploratory."
          onChange={(v) => onChange('temperature', v)}
        />
        <div className="flex items-center justify-between text-[11px] text-gray-700">
          <span>Max output tokens</span>
          <input
            type="number"
            min={1}
            value={maxTokens}
            onChange={(e) => {
              const n = Number(e.target.value);
              // Gemini uses max_output_tokens, Anthropic uses max_tokens
              onChange(provider.id === 'gemini' ? 'max_output_tokens' : 'max_tokens', n);
            }}
            className="w-20 px-1.5 py-0.5 text-xs font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
        {provider.hasThinkingBudget && (
          <SliderRow
            label="Thinking budget"
            value={thinkingBudget}
            min={0}
            max={65536}
            step={1024}
            hint="How many tokens the model may think with before it answers. They count towards the max tokens. At 0, Gemini 2.5 doesn’t think; newer models still think a little."
            onChange={(v) => onChange('thinking_budget', v)}
          />
        )}
      </section>

      {onOpenAdvanced && (
        <button
          type="button"
          onClick={onOpenAdvanced}
          className="w-full text-left text-xs px-3 py-2 border border-dashed border-gray-300 rounded-md text-gray-600 hover:bg-gray-50"
        >
          Advanced fields → (base_url, deps, tags, freshness, …)
        </button>
      )}
    </div>
  );
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  hint,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  hint?: string;
  onChange: (v: number) => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between text-[11px] text-gray-700">
        <span>{label}</span>
        <input
          type="number"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="w-20 px-1.5 py-0.5 text-xs font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-primary"
      />
      {hint && <p className="text-[10px] text-gray-400 mt-0.5">{hint}</p>}
    </div>
  );
}

function numeric(v: any, fallback: number): number {
  const n = Number(v);
  return isFinite(n) ? n : fallback;
}
