import { describe, expect, it } from 'vitest';
import { agentNeeds, liveAgentItems } from './liveAgentItems';
import { RUNS, toolSettings, withLookup } from './agentLookups';

const project = { id: 'p', graph: { nodes: [], edges: [] }, components: [] } as any;
const model = { connection: '', provider: 'anthropic', model: 'claude-haiku-4-5', apiKeyEnvVar: 'ANTHROPIC_API_KEY' } as any;
const settings = { steps: [{ id: 'answer', op: 'tool_use_loop', input: 'question', provider: 'anthropic', model: 'claude-haiku-4-5', mcp_servers: [] }], source: { kind: 'text', text: 'hello' } } as any;
const runs = toolSettings([], RUNS).mcp_server_resource_key;
const make = (more: object = {}) => liveAgentItems({ project, id: 'helper', settings, model, there: [], ...more });

describe('liveAgentItems', () => {
  it('is only the agent when nothing goes with it', () => {
    const items = make();
    expect(items.map((i) => [i.component_id, i.instance_name])).toEqual([['agentic_pipeline', 'helper']]);
    expect(items[0].attributes).toMatchObject({ asset_name_prefix: 'helper' });
    expect(items[0].attributes).not.toHaveProperty('name');
  });
  it('brings the tool it looks runs up with, unless the project has it', () => {
    const looks = { ...settings, steps: [{ ...settings.steps[0], ...withLookup(settings.steps[0], runs, true) }] };
    expect(make({ settings: looks }).map((i) => i.component_id)).toEqual(['dagster_instance_tools', 'agentic_pipeline']);
    expect(make({ settings: looks, there: [runs] }).map((i) => i.component_id)).toEqual(['agentic_pipeline']);
  });
  it('brings what starts it in Slack, its schedule and where the answer goes', () => {
    const slack = make({ settings: { ...settings, source: { kind: 'slack', connection: 'slack', channels: ['C1'], listens: 'mention' }, slack_reply: { step: 'answer', connection: 'slack' } } });
    expect(slack.map((i) => i.component_id)).toEqual(expect.arrayContaining(['slack_chat_tools', 'agentic_pipeline', 'slack_reply', 'slack_agent_request_sensor']));
    expect(slack.find((i) => i.component_id === 'agentic_pipeline')!.needs_version).toBe(agentNeeds({ ...settings, source: { kind: 'slack' } }));
    expect(new Set(slack.map((i) => i.instance_name)).size).toBe(slack.length);
    const timed = make({ schedule: { cron_schedule: '0 7 * * *' } });
    expect(timed[1]).toMatchObject({ component_id: 'cron_schedule', instance_name: 'helper_schedule', attributes: { schedule_name: 'helper_schedule', asset_keys: ['helper_answer'] } });
  });
});
