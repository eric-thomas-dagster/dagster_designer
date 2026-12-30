import { describe, expect, it } from 'vitest';
import { approvalsOf, keysOf, knowsItsKeys, rulesOf, siteOf, withOwnKeys, withRules } from './agentRules';

const agent = { asset_name_prefix: 'note', source: { kind: 'upstream_asset', upstream_asset_key: 'reviews' }, steps: [
  { id: 'answer', op: 'llm_call', source: 'source', api_key_env_var: 'OPENAI_API_KEY' },
  { id: 'approval', op: 'approve', source: 'answer' }, { id: 'send', op: 'llm_call', source: 'approval', api_key_env_var: 'MISTRAL_API_KEY' }] };

describe('what an agent is allowed to do', () => {
  it('writes the limits as the component wants them, and reads them back', () => {
    const rules = { spend: 0.05, asks: 3, minutes: 2, sites: ['api.example.com'], ownKeys: true };
    const policy = withRules(agent, rules);
    expect(policy).toEqual({ budget: { max_cost_usd: 0.05, max_llm_calls: 3, max_seconds: 120 }, network: { allow_hosts: ['api.example.com'] }, env: { allow: ['MISTRAL_API_KEY', 'OPENAI_API_KEY'] } });
    expect(rulesOf({ ...agent, policy })).toEqual(rules);
  });
  it('keeps what it has no field for, and leaves nothing behind when a limit goes', () => {
    const policy = { budget: { max_cost_usd: 1, max_tokens: 500 }, tools: { deny: ['delete_*'] }, on_violation: 'warn' };
    expect(withRules({ ...agent, policy }, {})).toEqual({ budget: { max_tokens: 500 }, tools: { deny: ['delete_*'] } });
    expect(withRules({ ...agent, policy: { budget: { max_cost_usd: 1 } } }, {})).toEqual({});
  });
  it('lets a new model read its key when the agent is changed', () => {
    const policy = { env: { allow: ['OPENAI_API_KEY'] }, budget: { max_seconds: 45 } };
    expect(withOwnKeys({ ...agent, policy })).toEqual({ env: { allow: ['OPENAI_API_KEY', 'MISTRAL_API_KEY'] }, budget: { max_seconds: 45 } });
  });
  it('knows the keys only when the steps say so', () => {
    expect(keysOf({ steps: [{ id: 'a', op: 'tool_use_loop', mcp_servers: [{ headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' } }] }] })).toEqual(['GITHUB_TOKEN']);
    expect(knowsItsKeys(agent)).toBe(true);
    expect(knowsItsKeys({ ...agent, llm_resource_key: 'company_ai' })).toBe(false);
    expect(knowsItsKeys({ ...agent, steps: [...agent.steps, { id: 'c', op: 'claude_code' }] })).toBe(false);
  });
  it('says what waits for a person, and takes a pasted address', () => {
    expect(approvalsOf(agent)).toEqual([{ id: 'approval', name: 'Approval', before: ['Send'] }]);
    expect(siteOf(' https://API.example.com:8080/v1?x=1 ')).toBe('api.example.com');
  });
});
