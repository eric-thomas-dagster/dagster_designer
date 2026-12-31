import { describe, expect, it } from 'vitest';
import { forProject, makeTemplate, planOf, stepsOf } from './ownTemplates';
import { assetsOf, buildPipeline, firstAnswers, resultOf, whatIsMissing } from './pipelineTemplates';

const P = 'dagster_community_components.';
const c = (id: string, type: string, attributes: any) => ({ id, label: id, component_type: `${P}${type}Component`, attributes });
const node = (key: string, component_id: string, group_name = 'shop') => ({ id: key.replace(/\//g, '_'), node_kind: 'asset', data: { node_kind: 'asset', asset_key: key, component_id, group_name } });
const project: any = {
  components: [
    c('orders', 'FileIngestion', { asset_name: 'orders', file_path: 'data/orders.csv' }),
    c('by_status', 'Summarize', { asset_name: 'by_status', upstream_asset_key: 'orders', group_by: ['status'], label_column: 'orders', group_name: 'shop' }),
    c('report', 'DataframeToCsv', { asset_name: 'report', upstream_asset_key: 'by_status', file_path: 'out/report.csv' }),
    c('helper', 'AgenticPipeline', { asset_name_prefix: 'helper', source: { kind: 'upstream', upstream_asset_key: 'by_status' }, steps: [
      { id: 'report', op: 'tool_use_loop', source: 'source', system_prompt: 'Say what is in orders', mcp_servers: [{ server_resource_key: 'shop_data' }] }, { id: 'note', op: 'llm_call', source: 'report' }], outputs: { assets: ['report', 'note'] } }),
    c('post', 'SlackMessageSend', { asset_name: 'post', upstream_asset_key: 'helper_note', resource_key: 'team_slack', channel_template: '#shop', password: 'hunter2' }),
    c('shop_data', 'ContextSqlToolServer', { resource_key: 'shop_data_reader', mcp_server_resource_key: 'shop_data', sql_resource_key: 'shop_db', tables: [{ table: 'orders' }] }),
    c('shop_db', 'DuckDBResource', { resource_key: 'shop_db', database: 'shop.duckdb' }),
    c('team_slack', 'SlackResource', { resource_key: 'team_slack', token_env_var: 'SLACK_BOT_TOKEN' }),
    c('starts', 'SlackAgentRequestSensor', { sensor_name: 'starts', resource_key: 'team_slack', asset_selection: ['helper_note', 'post'], slack_channel_ids: ['C1'] }),
    c('morning', 'CronSchedule', { schedule_name: 'morning', asset_keys: ['helper_note'] }),
    { id: 'mine', label: 'mine', component_type: 'my_project.Thing', attributes: { asset_name: 'mine' } },
    c('silent', 'Summarize', { group_by: ['x'] }),
  ],
  graph: {
    nodes: [node('orders', 'orders'), node('by_status', 'by_status'), node('report', 'report'), node('helper_report', 'helper'), node('helper_note', 'helper'), node('post', 'post'), node('mine', 'mine'), node('silent_one', 'silent')],
    edges: [['orders', 'by_status'], ['by_status', 'report'], ['by_status', 'helper_report'], ['helper_report', 'helper_note'], ['helper_note', 'post']].map(([source, target]) => ({ id: `${source}-${target}`, source, target })),
  },
};
const model: any = { provider: 'anthropic', model: 'claude-opus-5-6' };
const build = (picked: string[], name: string, answers = {}, ask: string[] = []) => {
  const t = forProject({ ...makeTemplate(project, picked, 'Shop numbers', '', new Set(ask), '0.10.343'), id: 'x' }, project);
  return { t, items: buildPipeline(t, { ...firstAnswers(t, name), ...answers }, name, model, project.components) };
};

describe('templates of your own', () => {
  it('lists the steps in the order they run, and says which can’t be copied', () => {
    const steps = stepsOf(project);
    expect(steps.filter((s) => !s.cannot).map((s) => s.id)).toEqual(['orders', 'by_status', 'report', 'helper', 'post']);
    expect(steps.find((s) => s.id === 'mine')?.cannot).toMatch(/code of this project/);
    expect(steps.find((s) => s.id === 'silent')?.cannot).toMatch(/same name/);
  });

  it('takes along what the steps use and what only starts them, and never a schedule', () => {
    const plan = planOf(project, ['helper', 'post']);
    expect(plan.along.map((a) => a.id)).toEqual(['shop_data', 'starts']);
    expect(plan.connections.sort()).toEqual(['shop_db', 'team_slack']);
    expect(plan.tables).toEqual(['by_status']); // not "orders", which the tool reads in its database
    expect(planOf(project, ['post']).along).toEqual([]); // it starts the agent too, which isn't in there
    expect(plan.questions.filter((q) => q.suggested).map((q) => `${q.step}.${q.setting}`)).toEqual(['post.channel_template', 'starts.slack_channel_ids']);
  });

  it('gives a copy names of its own everywhere they are meant, and leaves columns, sentences and an agent’s step ids alone', () => {
    const { t, items } = build(['by_status', 'report', 'helper'], 'north', { table_0: 'sales' });
    const of = (id: string) => items.find((i) => i.instance_name === id)!;
    expect(of('north_by_status').attributes).toMatchObject({ asset_name: 'north_by_status', upstream_asset_key: 'sales', label_column: 'orders', group_by: ['status'], group_name: 'north' });
    expect(of('north_report').attributes).toMatchObject({ upstream_asset_key: 'north_by_status', file_path: 'out/north_report.csv' });
    const helper = of('north_helper');
    expect(helper.attributes).toMatchObject({ asset_name_prefix: 'north_helper', source: { upstream_asset_key: 'north_by_status' }, outputs: { assets: ['report', 'note'] } });
    expect(helper.attributes.steps[1].source).toBe('report');
    expect(helper.attributes.steps[0]).toMatchObject({ system_prompt: 'Say what is in orders', mcp_servers: [{ server_resource_key: 'shop_data' }] });
    expect(assetsOf(helper)).toEqual(['north_helper_report', 'north_helper_note']);
    expect(resultOf(items, 'north')).toMatch(/^north_|^sales$/);
    // The tool is in this project already, so there is no second one.
    expect(items.map((i) => i.component_id)).not.toContain('context_sql_tool_server');
    expect(t.steps.every((s) => t.library?.[s.component] === '0.10.343')).toBe(true);
  });

  it('asks another project for its own tables and connections, and brings the tool', () => {
    const t = forProject({ ...makeTemplate(project, ['helper', 'post'], 'Ask', '', new Set(['post.channel_template'])), id: 'x' }, { components: [], graph: { nodes: [], edges: [] } });
    const answers = firstAnswers(t, 'south');
    expect(whatIsMissing(t, answers)).toMatch(/Still to fill in/);
    const fields = t.form.flatMap((p) => p.fields);
    const id = (r: string) => fields.find((f) => f.replaces === r)!.id;
    const channel = fields.find((f) => f.setting === 'post.channel_template')!;
    expect(answers[channel.id]).toBe('#shop');
    const items = buildPipeline(t, { ...answers, [id('team_slack')]: 'our_slack', [id('shop_db')]: 'our_db', [id('by_status')]: 'numbers', [channel.id]: '#south' }, 'south', model, []);
    const text = JSON.stringify(items);
    expect(text).not.toMatch(/team_slack|"shop_db"|"by_status"/);
    expect(items.find((i) => i.instance_name === 'south_post')!.attributes).toMatchObject({ resource_key: 'our_slack', channel_template: '#south', upstream_asset_key: 'south_helper_note' });
    expect(items.find((i) => i.instance_name === 'south_shop_data')!.attributes).toMatchObject({ mcp_server_resource_key: 'south_shop_data', sql_resource_key: 'our_db' });
    expect(items.find((i) => i.instance_name === 'south_helper')!.attributes.steps[0].mcp_servers).toEqual([{ server_resource_key: 'south_shop_data' }]);
    expect(items.find((i) => i.instance_name === 'south_starts')!.attributes.asset_selection).toEqual(['south_helper_note', 'south_post']);
  });

  it('changes a name in a query only where the step reads that step', () => {
    const p: any = { components: [c('orders', 'DuckdbQueryReader', { asset_name: 'orders', query: 'SELECT * FROM orders' }),
      c('big', 'SqlTransform', { asset_name: 'big', upstream_asset_key: 'orders', query: 'SELECT * FROM orders WHERE amount > 100' })],
    graph: { nodes: [node('orders', 'orders'), node('big', 'big')], edges: [{ id: 'e', source: 'orders', target: 'big' }] } };
    const t = makeTemplate(p, ['orders', 'big'], 'Big orders', '', new Set(['orders.query', 'big.query']));
    const [first, second] = buildPipeline(t, firstAnswers(t, 'east'), 'east', model, []);
    expect(first.attributes.query).toBe('SELECT * FROM orders');
    expect(second.attributes).toMatchObject({ upstream_asset_key: 'east_orders', query: 'SELECT * FROM east_orders WHERE amount > 100' });
    const asked = t.form.flatMap((f) => f.fields).find((f) => f.setting === 'big.query')!;
    expect(buildPipeline(t, { ...firstAnswers(t, 'east'), [asked.id]: 'SELECT 1' }, 'east', model, [])[1].attributes.query).toBe('SELECT 1');
  });

  it('copies a step whose table is called after it, such as an approval', () => {
    const p: any = { components: [c('ok', 'SlackApprovalGate', { asset_name: 'ok', upstream_asset_key: 'note', resource_key: 'team_slack' })], graph: { nodes: [node('ok_posted', 'ok'), node('note', 'x')], edges: [{ id: 'e', source: 'note', target: 'ok_posted' }] } };
    expect(stepsOf(p)[0].cannot).toBeUndefined();
    const t = makeTemplate(p, ['ok'], 'Ask first', '', new Set());
    const [one] = buildPipeline(t, firstAnswers(t, 'west'), 'west', model, []);
    expect(one).toMatchObject({ makes: ['west_posted'], attributes: { asset_name: 'west' } });
  });

  it('drops the words all names share', () => {
    const { items } = build(['orders'], 'west');
    expect(items[0]).toMatchObject({ instance_name: 'west', attributes: { asset_name: 'west', file_path: 'data/orders.csv' } });
  });
});
