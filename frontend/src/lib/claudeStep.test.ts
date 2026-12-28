import { describe, expect, it } from 'vitest';
import { addFlowStep, flowProblem, modelsIn } from './agentFlow';
import { giveTool, takeTool } from './agentCanvas';
import { asLooker, chosenOf, claudeStepSince, goneFrom, inFolder, usesWeb, withChosen, withFolder, withWeb } from './claudeStep';

const gmail = { id: 'mcp__claude_ai_Gmail', name: 'Gmail', state: 'ready' as const, tools: ['get_thread', 'send_message'] };

describe('a step done by the person’s own Claude', () => {
  it('needs instructions, but no model or key', () => {
    const a = addFlowStep({ source: { kind: 'literal', text: 'Hi' }, steps: [], outputs: {} }, 'claude_code');
    expect(modelsIn(a)).toEqual([]);
    expect(flowProblem(a)).toContain('instructions');
    const told = { ...a, steps: [{ ...a.steps[0], system_prompt: 'Go', model: 'opus' }] };
    expect(flowProblem(told)).toBeNull();
    expect(flowProblem({ ...told, steps: [{ ...told.steps[0], ...withFolder(told.steps[0], 'look') }] })).toContain('folder');
  });
  it('changes one kind of rule and leaves the others', () => {
    let s: Record<string, any> = {};
    expect(usesWeb(s)).toBe(true); // what the library does when nothing is said
    s = { ...s, ...withFolder(s, 'git') };
    s = { ...s, ...withChosen(s, gmail, ['get_thread']) };
    s = { ...s, ...withWeb(s, false) };
    expect(s.allowed_tools).toEqual(['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash(git *)', 'mcp__claude_ai_Gmail__get_thread']);
    expect([inFolder(s), chosenOf(s, gmail), goneFrom(s, [])]).toEqual(['git', ['get_thread'], ['Gmail']]);
    expect(chosenOf({ allowed_tools: ['mcp__claude_ai_Gmail'] }, gmail)).toEqual(gmail.tools);
    expect({ ...s, ...withFolder({ ...s, working_directory: 'x' }, 'none') }).toMatchObject({ working_directory: undefined, allowed_tools: ['mcp__claude_ai_Gmail__get_thread'] });
  });
  it('takes the project’s own tools and stays what it is', () => {
    const a = { steps: [{ id: 'c', op: 'claude_code', source: 'source', allowed_tools: ['WebSearch', 'mcp__claude_ai_Gmail__get_thread', 'mcp__crm__find'], mcp_servers: [{ server_resource_key: 'crm' }] }] };
    const [step] = giveTool(a, 'c', 'shop').steps;
    expect(step).toMatchObject({ op: 'claude_code', mcp_servers: [{ server_resource_key: 'crm' }, { server_resource_key: 'shop' }] });
    expect(step.allowed_tools).toEqual(['WebSearch', 'mcp__claude_ai_Gmail__get_thread', 'mcp__crm__find', 'mcp__shop__*']);
    expect(asLooker(takeTool({ steps: [step] }, 'c', 'crm').steps[0]).mcp_servers).toEqual([{ server_resource_key: 'shop' }]);
  });

  it('needs a newer library for another account only', () => {
    expect([claudeStepSince(), claudeStepSince(''), claudeStepSince('~/x')]).toEqual(['0.10.307', '0.10.307', '0.10.308']);
  });
});
