import { describe, expect, it } from 'vitest';
import { firstModel } from './KnowledgeFields';

const ai = (api_key_env_var?: string) => [{ component_type: 'x.LiteLLMResourceComponent', attributes: { resource_key: 'company_ai', api_key_env_var } }];

describe('the model a new agent starts with', () => {
  it("is one the connection's key opens", () => {
    expect(firstModel(ai('ANTHROPIC_API_KEY'))).toMatchObject({ connection: 'company_ai', provider: 'anthropic' });
    expect(firstModel(ai('MISTRAL_API_KEY')).provider).toBe('mistral');
    expect(firstModel(ai('XAI_API_KEY'))).toMatchObject({ provider: 'xai', model: 'xai/grok-4.7' });
    expect(firstModel(ai('NVIDIA_NIM_API_KEY')).provider).toBe('nvidia_nim');
  });
  it("is OpenAI's when the key doesn't say", () => {
    expect(firstModel(ai('TEAM_KEY')).provider).toBe('openai');
    expect(firstModel([]).provider).toBe('openai');
  });
});
