import { describe, it, expect } from 'vitest';
import { anyProviderConfigured, availableModels, GEMINI_MODELS, LITELLM_GEMINI, localModelOption, retiredGemini } from './aiModels';
import { ANSWER_PROVIDERS } from './ragQuery';

const OPTIONS = [
  { value: 'claude-sonnet-4-5', label: 'Claude' },
  { value: 'gpt-4o', label: 'GPT-4o' },
];
const none = { openai_available: false, anthropic_available: false };

describe('availableModels', () => {
  it('offers everything while providers are still loading', () => {
    expect(availableModels(OPTIONS, null)).toEqual(OPTIONS);
  });
  it('keeps only hosted models whose provider has a key', () => {
    expect(availableModels(OPTIONS, { ...none, openai_available: true }).map((m) => m.value)).toEqual(['gpt-4o']);
    expect(availableModels(OPTIONS, { ...none, anthropic_available: true }).map((m) => m.value)).toEqual(['claude-sonnet-4-5']);
  });
  it('puts the local model last so a hosted default stays first', () => {
    const got = availableModels(OPTIONS, { openai_available: true, anthropic_available: true, local_available: true, local_model: 'llama3.1' });
    expect(got.map((m) => m.value)).toEqual(['claude-sonnet-4-5', 'gpt-4o', 'local:llama3.1']);
  });
  it('a local-only setup defaults to the local model', () => {
    expect(availableModels(OPTIONS, { ...none, local_available: true, local_model: 'qwen2.5' })).toEqual([{ value: 'local:qwen2.5', label: 'Local: qwen2.5' }]);
  });
  it('is empty when nothing is configured', () => {
    expect(availableModels(OPTIONS, none)).toEqual([]);
  });
});

describe('localModelOption', () => {
  it('is absent without a local server', () => expect(localModelOption(none)).toBeNull());
  it('is called by its own name when it is Gemini, Mistral, NVIDIA or Grok', () => {
    const at = (local_base_url: string) => localModelOption({ ...none, local_available: true, local_model: 'm', local_base_url })?.label;
    expect([at('https://generativelanguage.googleapis.com/v1beta/openai'), at('https://api.mistral.ai/v1'), at('https://integrate.api.nvidia.com/v1'), at('https://api.grok.com/v1'), at('http://localhost:11434/v1')]).toEqual(['Gemini: m', 'Mistral: m', 'NVIDIA: m', 'Grok: m', 'Local: m']);
  });
  it('uses the settings default when no model is named', () => {
    expect(localModelOption({ ...none, local_available: true })).toEqual({ value: 'local:', label: 'Local model (set a default in Settings)' });
  });
});

describe('anyProviderConfigured', () => {
  it('counts a local server', () => {
    expect(anyProviderConfigured(none)).toBe(false);
    expect(anyProviderConfigured({ ...none, local_available: true })).toBe(true);
    expect(anyProviderConfigured(null)).toBe(false);
  });
});

describe('Claude Code sign-in', () => {
  it('goes before a key once it is switched on', () => {
    const both = [{ value: 'claude-sonnet-5-5', label: 'Sonnet' }, { value: 'claude-code', label: 'Claude Code' }];
    const flags = { ...none, anthropic_available: true, claude_code_installed: true, claude_code_signed_in: true };
    expect(availableModels(both, { ...flags, claude_code_enabled: true })[0].value).toBe('claude-code');
    expect(availableModels(both, { ...flags, claude_code_enabled: false }).map((m) => m.value)).toEqual(['claude-sonnet-5-5']);
  });
  const cc = [{ value: 'claude-code', label: 'Claude Code' }];
  const on = { ...none, claude_code_installed: true, claude_code_enabled: true };
  it('is offered when signed in or when the sign-in is unknown', () => {
    expect(availableModels(cc, { ...on, claude_code_signed_in: true })).toEqual(cc);
    expect(availableModels(cc, on)).toEqual(cc);
  });
  it('is not offered when signed out', () => {
    expect(availableModels(cc, { ...on, claude_code_signed_in: false })).toEqual([]);
  });
});

describe('Codex and Vibe', () => {
  const codex = { id: 'codex' as const, name: 'Codex', found: true, get: '', on: true, signed_in: true };
  const values = (p: typeof codex | Record<string, unknown>, options = [...OPTIONS, { value: 'claude-code', label: 'Claude Code' }]) =>
    availableModels(options, { ...none, openai_available: true, other_programs: [{ ...codex, ...p }] }).map((m) => m.value);
  it('goes before a key when chosen and signed in', () => {
    expect(values({})).toEqual(['codex', 'gpt-4o']);
    expect(values({ on: false })).toEqual(['gpt-4o']);
    expect(values({ signed_in: false })).toEqual(['gpt-4o']);
  });
  it('stays out of pickers that take no program', () => expect(values({}, OPTIONS)).toEqual(['gpt-4o']));
});

describe('Gemini names', () => {
  it('names what to use in place of a retired one, written the same way', () => {
    for (const old of ['gemini-1.5-pro', 'gemini-2.0-flash', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-4-argon']) expect(retiredGemini(old)).toBe('gemini-3.8-flash');
    expect(retiredGemini('gemini/gemini-2.5-flash')).toBe('gemini/gemini-3.8-flash');
    expect(retiredGemini(' google/gemini-2.0-flash-001 ')).toBe('google/gemini-3.8-flash');
  });
  it('says nothing about the others', () => {
    for (const m of [...GEMINI_MODELS, LITELLM_GEMINI, 'gemini-2.5-flash-lite', 'gemini-2.5-flash-image', 'gemini-omni-1.2-flash', 'vertex_ai/gemini-2.5-flash', 'gpt-5.5', '', undefined]) expect(retiredGemini(m)).toBeNull();
  });
  it('never starts an answer with a retired one', () => expect(ANSWER_PROVIDERS.gemini.model).toBe(LITELLM_GEMINI));
  it('offers no retired name anywhere in the app', () => {
    const files = import.meta.glob(['../**/*.{ts,tsx,json}', '!../**/*.test.*'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(100);
    const found = Object.entries(files).flatMap(([f, text]) => (text.match(/(?:gemini\/)?gemini-\d[\w.-]*\w/g) ?? []).filter(retiredGemini).map((m) => `${f}: ${m}`));
    expect(found).toEqual([]);
  });
});
