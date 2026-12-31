import { describe, expect, it } from 'vitest';
import { firstModel, modelIsReady } from '../components/KnowledgeFields';
import { flowProblem, modelOf, modelProblem, stepsOf, withDoer, withModel } from './agentFlow';
import { AGENT_TEMPLATES, EMPTY_AGENT, startFrom } from './agentStarters';
import { asksClaudeCode, CLAUDE_MODEL_SINCE, claudeCodeModel, needsTools } from './claudeCodeModel';
import { doneBy, doerOf, withTicked } from './doneBy';
import { buildPipeline, claudeCan, firstAnswers, PIPELINE_TEMPLATES, usesAi } from './pipelineTemplates';
import { buildShorts, needsOf, TEMPLATES } from './templates';

const claude = claudeCodeModel();
const openai = { connection: '', provider: 'openai', model: 'gpt-5.4-mini', apiKeyEnvVar: 'OPENAI_API_KEY' };
const MODEL = 'claude-code/claude-opus-5-6';

describe('Claude Code as the AI of a template', () => {
  it('is what a template starts with where it is signed in, unless the project has an AI connection', () => {
    expect(firstModel([], true)).toEqual(claude);
    expect(modelIsReady(claude)).toBe(true);
    const ai = [{ id: 'a', component_type: 'x.LiteLLMResourceComponent', attributes: { resource_key: 'company_ai', api_key_env_var: 'MISTRAL_API_KEY' } }];
    expect(firstModel(ai as any, true).connection).toBe('company_ai');
    expect(firstModel([]).provider).toBe('openai');
  });
  it('does every AI step of nearly all templates, without a key', () => {
    const withAi = PIPELINE_TEMPLATES.filter(usesAi), can = withAi.filter(claudeCan);
    expect(withAi.filter((t) => !claudeCan(t)).map((t) => t.id)).toEqual(['all_inboxes']);
    for (const t of can) {
      const made = buildPipeline(t, { ...firstAnswers(t, 'mine') }, 'mine', claude, []);
      const asking = made.filter((s) => asksClaudeCode(s.attributes));
      expect(asking.length, t.id).toBeGreaterThan(0);
      for (const s of asking) {
        expect(s.needs_version, t.id).toBe(CLAUDE_MODEL_SINCE);
        for (const part of [s.attributes, ...stepsOf(s.attributes)]) if (part.model) expect(part, t.id).toMatchObject({ model: MODEL });
        for (const part of [s.attributes, ...stepsOf(s.attributes)]) if (part.model) expect(part.api_key_env_var, t.id).toBeUndefined();
      }
    }
  });
  it('picks the moments of shorts', () => {
    const form = { from: 'file', path: 'a.mp4', type: 'mp4', lookingFor: '', count: 3, length: 1, shape: '9:16', fit: 'fill', captions: true, title: false, outputDir: 'shorts', model: claude, listener: 'local', speechKey: '' } as any;
    expect(buildShorts(form, 's', []).find((s) => s.component_id === 'video_moment_picker')).toMatchObject({ needs_version: CLAUDE_MODEL_SINCE, attributes: { model: MODEL } });
    expect(buildShorts({ ...form, model: openai }, 's', []).some((s) => s.needs_version)).toBe(false);
  });
  it('says on the card that no AI key is needed', () => {
    const of = (id: string) => TEMPLATES.find((t) => t.id === id)!;
    expect([needsOf(of('shorts'), true), needsOf(of('shorts'), false)]).toEqual(['Nothing else: Claude Code does it', 'An AI key, from any provider']);
    expect(needsOf({ ...of('shorts'), needs: 'An AI key and your helpdesk' }, true)).toBe('Your helpdesk');
    expect(needsOf(of('all_inboxes'), true)).toBe(of('all_inboxes').needs);
  });
});

describe('Claude Code in an agent', () => {
  it.each(AGENT_TEMPLATES.map((s) => [s.id, s] as const))('%s: starts with it, and a step that uses tools is one of its own kind', (_, s) => {
    const start = startFrom(s, claude);
    expect(modelProblem(start)).toBeNull();
    expect(needsTools(start)).toBe(false);
    expect(JSON.stringify(start)).not.toContain('api_key_env_var');
    for (const step of stepsOf(start)) if (step.op === 'claude_code') expect(step.allowed_tools).not.toContain('WebSearch');
  });
  it('stays the model of steps that are added to it', () => {
    const start = startFrom(EMPTY_AGENT, claude);
    expect(stepsOf(start)[0]).toMatchObject({ op: 'llm_call', model: MODEL });
    expect(modelOf(start)).toEqual(claude);
    expect(modelOf(withModel(start, openai))).toEqual(openai);
  });
  it('becomes a step of its own when it gets tools', () => {
    const step = { id: 'a', op: 'llm_call', model: MODEL, source: 'source', system_prompt: 'Answer.' } as any;
    expect(doerOf(step)).toBe('claude_code');
    const next = withTicked(step, { mcp_servers: [{ server_resource_key: 'docs' }] });
    expect(next).toMatchObject({ op: 'claude_code', model: 'claude-opus-5-6', system_prompt: 'Answer.', mcp_servers: [{ server_resource_key: 'docs' }] });
    expect(next.allowed_tools).toEqual([]);
  });
  it('hands over to a model with a key', () => {
    const step = { id: 'a', op: 'llm_call', model: MODEL, source: 'source', system_prompt: 'Answer.' } as any;
    const changed = withDoer({ steps: [step] }, doneBy(step, 'tool_use_loop').step, openai);
    expect(stepsOf(changed)[0]).toMatchObject({ op: 'llm_call', model: 'gpt-5.4-mini', api_key_env_var: 'OPENAI_API_KEY' });
  });
  it('says so when a step with tools has it as its model', () => {
    const step = { id: 'look', op: 'tool_use_loop', model: MODEL, source: 'source', system_prompt: 'Look.', mcp_servers: [{ server_resource_key: 'x' }] };
    expect(flowProblem({ source: { kind: 'literal', text: 'Hi' }, steps: [step] })).toMatch(/Claude Code/);
  });
});
