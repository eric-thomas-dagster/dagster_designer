import { describe, expect, it } from 'vitest';
import { flowProblem, modelsIn, withModel } from './agentFlow';
import { giveTool, takeTool } from './agentCanvas';
import { agentFrom } from './claudeTask';
import { byTypeSafe, filesOf, needsNewSteps, searchesWeb, TYPESAFE, toolsOf, withFiles, withSearch, withTools } from './programStep';
import { whenOf } from './quickSchedule';

const task = { name: 'News', prompt: 'Search the web for news.', timezone: 'Europe/Paris', scheduled: true, today: '2026-12-28', daily: true, when: whenOf('0 7 * * *') };
const flow = (steps: any[], more = {}) => ({ source: { kind: 'text', text: 'Today' }, steps, ...more });

describe('a step done by Codex or Vibe', () => {
  it('starts from a pasted task with the web it needs, and nothing that changes files', () => {
    for (const way of ['codex', 'vibe'] as const) {
      const [step] = agentFrom({ ...task, way }).settings.steps;
      expect(step).toMatchObject({ op: way, system_prompt: task.prompt });
      expect([searchesWeb(step), filesOf(step)]).toEqual([true, 'none']);
      expect('model' in step).toBe(false);
    }
  });
  it('keeps web, files and tools apart', () => {
    let s: any = { id: 'a', op: 'vibe', allowed_tools: ['web_search', 'web_fetch'] };
    s = { ...s, ...withFiles(s, 'change') };
    s = { ...s, ...withTools(s, { mcp_servers: [{ server_resource_key: 'shop' }], allowed_tools: ['shop__orders'] }) };
    s = { ...s, ...withSearch(s, false) };
    expect(s.allowed_tools.sort()).toEqual(['edit', 'read_file', 'shop__orders', 'write_file']);
    expect(toolsOf(s)).toEqual({ mcp_servers: [{ server_resource_key: 'shop' }], allowed_tools: ['shop__orders'] });
    s = { ...s, ...withFiles(s, 'none') };
    expect([s.allowed_tools, s.working_directory]).toEqual([['shop__orders'], undefined]);
  });
  it('takes a tool dropped on it, and gives it back', () => {
    for (const op of ['codex', 'vibe']) {
      const given = giveTool(flow([{ id: 'a', op, system_prompt: 'x' }]), 'a', 'shop');
      expect(given.steps[0]).toMatchObject({ op, mcp_servers: [{ server_resource_key: 'shop' }] });
      expect(takeTool(given, 'a', 'shop').steps[0].mcp_servers ?? []).toEqual([]);
    }
  });
  it('says what is still missing', () => {
    const step = { id: 'a', op: 'codex', system_prompt: 'x' };
    expect(flowProblem(flow([step]))).toBeNull();
    expect(flowProblem(flow([{ ...step, api_key_env_var: '' }]))).toContain('API key');
    expect(flowProblem(flow([{ ...step, working_directory: '' }]))).toContain('folder');
    expect(flowProblem(flow([{ ...step, system_prompt: '' }]))).toContain('Say what');
  });
});

describe('starting a task in Claude’s cloud', () => {
  const step = { id: 'a', op: 'claude_cloud_task', task_id: 'trig_01Ab', token_env_var: 'T' };
  it('needs its id and token, and both halves of where the result is', () => {
    expect(flowProblem(flow([step]))).toBeNull();
    expect(flowProblem(flow([{ ...step, task_id: 'https://api.anthropic.com/v1/x/trig_01Ab/fire' }]))).toBeNull();
    expect(flowProblem(flow([{ ...step, task_id: 'mine' }]))).toContain('trig_');
    expect(flowProblem(flow([{ ...step, token_env_var: '' }]))).toContain('token');
    expect(flowProblem(flow([{ ...step, result_repo: 'me/briefs' }]))).toContain('file');
    expect(flowProblem(flow([{ ...step, result_repo: 'briefs', result_path: '*.md' }]))).toContain('owner/name');
  });
});

describe('TypeSafe', () => {
  const steps = [{ id: 'w', op: 'llm_call', model: 'gpt-5.5', api_key_env_var: 'K', system_prompt: 'x' }, { id: 'c', op: 'classify', model: TYPESAFE, api_key_env_var: 'TYPESAFE_API_KEY', labels: ['a', 'b'] }];
  it('stays the choice of its step when the agent gets another model', () => {
    expect(modelsIn(flow(steps))).toEqual(['gpt-5.5']);
    const next = withModel(flow(steps), { connection: '', provider: 'anthropic', model: 'claude-opus-5-6', apiKeyEnvVar: 'A' });
    expect(next.steps[1]).toEqual(steps[1]);
    expect(next.steps[0].model).toContain('claude-opus-5-6');
    expect([byTypeSafe(steps[1]), needsNewSteps(steps), needsNewSteps([steps[0]])]).toEqual([true, true, false]);
  });
});
