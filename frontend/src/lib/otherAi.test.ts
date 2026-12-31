import { describe, expect, it } from 'vitest';
import { outcomeOfTry } from './agentCompare';
import { changingTools, onlyLooking } from './agentTries';
import { nameOfOther, onlyReading, othersFor, serversOf, withOther } from './otherAi';

const claude = { id: 'answer', op: 'claude_code', source: 'source', system_prompt: 'Write the brief.', allowed_tools: ['WebSearch', 'WebFetch', 'mcp__cal__*'], mcp_servers: [{ server_resource_key: 'cal' }] };
const agent = { asset_name_prefix: 'brief', source: { kind: 'literal', text: 'go' }, steps: [claude] };
const tool = (name: string, read_only: boolean | null) => ({ name, description: '', read_only });
const mistral = { connection: '', provider: 'mistral', model: 'mistral-large-latest', apiKeyEnvVar: 'MISTRAL_API_KEY' };

describe('the same agent with another AI', () => {
  it('offers who else could do it', () => {
    expect(othersFor(agent).map((o) => o.id)).toEqual(['claude_code:claude-opus-5-6', 'claude_code:claude-sonnet-5-6', 'claude_code:claude-haiku-5-5', 'codex', 'vibe', 'hermes', 'model']);
    expect(othersFor({ steps: [{ ...claude, model: 'claude-haiku-5-5' }] }).map((o) => o.id)).not.toContain('claude_code:claude-haiku-5-5');
    expect(othersFor({ steps: [{ id: 'x', op: 'llm_call' }, { id: 'y', op: 'llm_call' }] }).map((o) => o.id)).toEqual(['model']);
    expect(othersFor({ steps: [{ id: 'x', op: 'llm_call' }] }).map((o) => o.id)).toContain('claude_code:claude-opus-5-6');
    expect(othersFor({ steps: [] })).toEqual([]);
    expect([nameOfOther('claude_code:claude-haiku-5-5'), nameOfOther('codex'), nameOfOther('model', mistral)]).toEqual(['Claude Haiku 5.5', 'ChatGPT', 'mistral-large-latest']);
  });

  it('keeps the instructions and tools, and leaves the one on screen as it was', () => {
    const was = JSON.stringify(agent);
    expect(withOther(agent, 'claude_code:claude-haiku-5-5').attributes.steps[0]).toEqual({ ...claude, model: 'claude-haiku-5-5' });
    const { attributes, left } = withOther(agent, 'model', mistral);
    expect(attributes.steps[0]).toMatchObject({ id: 'answer', op: 'tool_use_loop', system_prompt: 'Write the brief.', model: 'mistral/mistral-large-latest', api_key_env_var: 'MISTRAL_API_KEY', mcp_servers: claude.mcp_servers });
    expect(left.join()).toMatch(/searching the web/);
    expect(withOther(agent, 'codex').attributes.steps[0]).toMatchObject({ op: 'codex', web_search: true, system_prompt: 'Write the brief.' });
    expect(JSON.stringify(agent)).toBe(was);
  });
});

describe('trying it several times', () => {
  it('leaves out this project’s tools that change something, for every AI', () => {
    const offered = { cal: [tool('list_events', true), tool('create_event', false), tool('delete_event', null)] };
    expect(serversOf(agent)).toEqual(['cal']);
    const { attributes, without } = onlyReading(agent, [], offered);
    expect(without).toEqual(['create_event', 'delete_event']);
    expect(attributes.steps[0].allowed_tools).toEqual(['WebSearch', 'WebFetch', 'mcp__cal__list_events']);
    expect(attributes.steps[0].system_prompt).toContain('This is a try.');
    expect(withOther(attributes, 'model', mistral).attributes.steps[0].allowed_tools).toEqual(['cal__list_events']);
  });
  it('takes the server away when nothing on it only looks, and changes nothing when all of it does', () => {
    const gone = onlyReading(agent, [], { cal: [tool('create_event', false)] }).attributes.steps[0];
    expect(gone.mcp_servers ?? []).toEqual([]);
    expect(gone.allowed_tools).toEqual(['WebSearch', 'WebFetch']);
    expect(onlyReading(agent, [], { cal: [tool('list_events', true)] }).attributes).toBe(agent);
  });
  it('lets it change files in its copy of a repository, and nowhere else', () => {
    const files = ['Read', 'Write', 'Edit', 'Bash(git *)', 'Bash(dagster-cloud *)'];
    expect(changingTools({ steps: [{ id: 'x', op: 'claude_code', source: 'source', repository: 'me/briefs', allowed_tools: files }] })).toEqual(['Bash(dagster-cloud *)']);
    expect(changingTools({ steps: [{ id: 'x', op: 'claude_code', source: 'source', working_directory: 'C:/x', allowed_tools: files }] })).toHaveLength(4);
    const codex = { steps: [{ id: 'x', op: 'codex', source: 'source', working_directory: 'C:/x', file_access: 'change' }] };
    expect(onlyLooking(codex).steps[0].file_access).toBeUndefined();
    expect(onlyLooking({ steps: [{ id: 'x', op: 'vibe', source: 'source', working_directory: 'C:/x', allowed_tools: ['read_file', 'edit'] }] }).steps[0].allowed_tools).toEqual(['read_file']);
  });
});

it('says what a plan would have cost with a key, but only when all of it is known', () => {
  const ran = (more: object): any => ({ id: 'x', state: 'done', error: null, steps: { answer: { state: 'done', text: 'hi', seconds: 2, tokens: 1200, tools: ['WebSearch'], ...more } } });
  expect(outcomeOfTry(ran({ cost: 0, plan: true, price: 0.12 }), agent)).toMatchObject({ plan: true, price: 0.12, tokens: 1200, tools: ['WebSearch'], cost: undefined });
  expect(outcomeOfTry(ran({ plan: true }), agent).price).toBeUndefined();
  expect(outcomeOfTry(ran({ cost: 0.02 }), agent)).toMatchObject({ cost: 0.02, price: 0.02 });
});
