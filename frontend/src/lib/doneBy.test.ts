import { describe, expect, it } from 'vitest';
import type { Step } from './agentFlow';
import { DOERS, canChangeDoer, doerOf, doneBy, withTicked } from './doneBy';

const step = {
  id: 'answer', op: 'claude_code', source: 'source', system_prompt: 'Build it.', when: { step: 'x' }, model: 'opus', use_project_settings: true, allowed_domains: ['pypi.org'],
  allowed_tools: ['WebSearch', 'WebFetch', 'Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash(git *)', 'Bash(uv *)', 'mcp__claude_ai_Google_Drive__search_files', 'mcp__work__*'],
  mcp_servers: [{ server_resource_key: 'work' }], repository: 'acme/demos', github_resource_key: 'github', repository_pull_requests: 'merge', env_vars: ['A_TOKEN'], timeout_seconds: 7200,
} as unknown as Step;

describe('who does it', () => {
  it('hands the work to ChatGPT with its place, keys and tools', () => {
    const { step: next, left } = doneBy(step, 'codex');
    expect(next).toMatchObject({ id: 'answer', op: 'codex', system_prompt: 'Build it.', when: { step: 'x' }, web_search: true, file_access: 'change', repository: 'acme/demos', github_resource_key: 'github', repository_pull_requests: 'merge', env_vars: ['A_TOKEN'], timeout_seconds: 7200, mcp_servers: [{ server_resource_key: 'work' }], allowed_tools: ['work__*'] });
    expect(next).not.toHaveProperty('model');
    expect(next).not.toHaveProperty('use_project_settings');
    expect(left.join()).toContain('Google Drive');
    expect(left.join()).not.toContain('commands');
  });
  it('and to Mistral, and back to Claude', () => {
    const { step: vibe } = doneBy(step, 'vibe');
    expect(vibe).toMatchObject({ op: 'vibe', repository: 'acme/demos', use_project_settings: true });
    expect(vibe.allowed_tools).toEqual(expect.arrayContaining(['web_search', 'read_file', 'write_file', 'edit', 'work__*']));
    const { step: back } = doneBy(vibe, 'claude_code');
    expect(back.allowed_tools).toEqual(expect.arrayContaining(['WebSearch', 'Read', 'Write', 'Bash(git *)', 'mcp__work__*']));
    expect(back).toMatchObject({ repository_pull_requests: 'merge', mcp_servers: [{ server_resource_key: 'work' }] });
  });
  it('Hermes gets a key of its own for the tools and keys, and no files it could only read', () => {
    const { step: next, left } = doneBy(step, 'hermes');
    expect(next).toMatchObject({ op: 'hermes', api_key_env_var: '', repository: 'acme/demos', env_vars: ['A_TOKEN'], mcp_servers: [{ server_resource_key: 'work' }] });
    expect(next.allowed_tools).toEqual(expect.arrayContaining(['web', 'file', 'work__*']));
    expect(next.allowed_tools).not.toContain('terminal');
    expect(left.join()).toContain('commands');
    const reads = doneBy({ ...step, allowed_tools: ['Read', 'Glob', 'Grep'], mcp_servers: undefined, env_vars: undefined, repository_pull_requests: undefined } as Step, 'hermes');
    expect([reads.step.allowed_tools, reads.step.repository, reads.left.join()]).toEqual([[], undefined, expect.stringContaining('reading its files')]);
    expect(doneBy({ ...next, allowed_tools: ['terminal'] } as Step, 'vibe').left).toContain('running commands');
  });
  it('any model gets the tools, and says what it can’t do', () => {
    const { step: next, left } = doneBy(step, 'tool_use_loop');
    expect(next).toMatchObject({ op: 'tool_use_loop', model: '', mcp_servers: [{ server_resource_key: 'work' }], allowed_tools: ['work__*'] });
    expect(Object.keys(next).some((k) => /repository|env_vars|github|folder/.test(k))).toBe(false);
    expect(left.join()).toMatch(/repository.*GitHub/);
    expect(doneBy(next, 'codex').step.allowed_tools).toEqual(['work__*']);
  });
  it('gives no more than it had', () => {
    const small = { id: 'a', op: 'claude_code', system_prompt: 'Say hi.', allowed_tools: [] } as unknown as Step;
    for (const op of Object.keys(DOERS).filter((o) => o !== 'claude_code')) {
      const { step: next } = doneBy(small, op);
      expect(next.web_search ?? false).toBe(false);
      expect(next.allowed_tools ?? []).toEqual([]);
      expect(next.working_directory).toBeUndefined();
    }
  });
});

describe('any AI model without tools', () => {
  const task = { id: 'answer', op: 'claude_code', source: 'source', system_prompt: 'Write the note.', allowed_tools: [] } as any;
  it('asks the model straight away, and can go back to Claude', () => {
    const { step: next } = doneBy(task, 'tool_use_loop');
    expect(next).toMatchObject({ op: 'llm_call', system_prompt: 'Write the note.', source: 'source' });
    expect(next).not.toHaveProperty('mcp_servers');
    expect(next).not.toHaveProperty('max_iterations');
    expect(doerOf(next)).toBe('tool_use_loop');
    expect(doneBy(next, 'claude_code')).toMatchObject({ step: { op: 'claude_code', system_prompt: 'Write the note.', allowed_tools: [] }, left: [] });
  });
  it('looks things up once a tool is ticked, and not after the last one is taken away', () => {
    const on = withTicked(doneBy(task, 'tool_use_loop').step, { mcp_servers: [{ server_resource_key: 'runs' }] });
    expect(on).toMatchObject({ op: 'tool_use_loop', max_iterations: 60, mcp_servers: [{ server_resource_key: 'runs' }] });
    expect(withTicked(on, { mcp_servers: [] }).op).toBe('llm_call');
  });
  it('only a step that is the whole agent can be handed over', () => {
    const writes = { id: 'a', op: 'llm_call' } as any;
    expect([canChangeDoer(writes), canChangeDoer(writes, true)]).toEqual([false, true]);
  });
});
