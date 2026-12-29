import { describe, expect, it } from 'vitest';
import type { Step } from './agentFlow';
import { doneBy, DOERS } from './doneBy';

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
