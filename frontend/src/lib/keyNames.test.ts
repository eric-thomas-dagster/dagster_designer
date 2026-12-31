import { expect, it } from 'vitest';
import { keyForModel, modelKeyName, serverKeyName } from './keyNames';
import { usualNames } from './savedKeys';

it('knows the key of a model', () => {
  const of = { 'gpt-5.4-mini': 'OPENAI', '': 'OPENAI', 'claude-haiku-5-5': 'ANTHROPIC', 'anthropic/claude-haiku-5-5': 'ANTHROPIC', 'gemini/gemini-3.8-flash': 'GEMINI', 'nvidia_nim/nvidia/x': 'NVIDIA_NIM', 'groq/x': 'GROQ' };
  for (const [model, name] of Object.entries(of)) expect(modelKeyName(model)).toBe(`${name}_API_KEY`);
});
it('is what the shared field suggests too', () => {
  for (const n of ['NVIDIA_NIM_API_KEY', 'HF_TOKEN', 'DATABASE_URL', 'MLFLOW_TRACKING_URI', 'OLLAMA_API_BASE']) expect(usualNames(n.split('_')[0].toLowerCase(), n.toLowerCase())).toEqual([n]);
});
it('knows what the key of a tool server is saved as', () => {
  expect(serverKeyName('web_server', { resource_key: 'wiki' })).toBe('WIKI_KEY');
  expect(serverKeyName('program_server', { resource_key: 'x', key_name: 'Api_Token' })).toBe('Api_Token');
  expect(serverKeyName('program_server', { resource_key: 'x' })).toBeNull();
});
it('switches the key with the provider, but keeps a name somebody chose', () => {
  expect(keyForModel('ANTHROPIC_API_KEY', 'claude-haiku-5-5', 'gpt-5.4-mini')).toBe('OPENAI_API_KEY');
  expect(keyForModel('GROQ_API_KEY', 'groq/x', 'mistral/y')).toBe('MISTRAL_API_KEY');
  expect(keyForModel('TEAM_KEY', 'claude-haiku-5-5', 'gpt-5.4-mini')).toBe('TEAM_KEY');
  // Left behind by an earlier switch.
  expect(keyForModel('ANTHROPIC_API_KEY', 'gpt-5.4-mini', 'gemini/x')).toBe('GEMINI_API_KEY');
  expect(keyForModel('ANTHROPIC_API_KEY', 'gpt-5.4-mini', 'gpt-5.5')).toBe('ANTHROPIC_API_KEY');
});
