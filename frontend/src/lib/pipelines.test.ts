import { describe, expect, it } from 'vitest';
import { draftPieces } from './livePipeline';
import { asSentence, jobsOfSchedules, changedSettings, checksIn, pipelineOf, drawPipeline, inPlace, otherStarts, placesOf, sayAutomation, settledFields, pieceOf, pipelineItems, pipelineName, runnableSteps, sayStart, startersOf, startItems, startsOf, startOf, whatIsWrong, whatItDoes, type Project, type Start } from './pipelines';

const T = 'dagster_community_components.';
const node = (key: string, group = 'shop', more = {}) => ({ id: key.replace(/\//g, '_'), data: { asset_key: key, group_name: group, ...more } });
const daily: Start = { kind: 'time', when: { cadence: 'daily', time: '08:00', weekday: 1, cron: '' }, timezone: 'America/New_York' };
const files: Start = { kind: 'files', folder: 'C:\\Drop\\', files: '.*' };
const after: Start = { kind: 'after', steps: ['raw/orders'] };
const project = (components: Project['components'] = []): Project => ({
  components,
  graph: { nodes: [node('raw/orders'), node('clean'), node('report'), node('watched', 'db', { is_executable: false })],
    edges: [{ source: 'raw_orders', target: 'clean' }, { source: 'clean', target: 'report' }, { source: 'watched', target: 'clean' }] },
});
const added = (items: ReturnType<typeof pipelineItems>, types: Record<string, string>) => items.map((i) => ({ id: i.instance_name, component_type: T + types[i.component_id], attributes: i.attributes }));
const TYPES = { asset_job: 'AssetJobComponent', cron_schedule: 'CronScheduleComponent', filesystem_monitor: 'FilesystemMonitorSensorComponent', asset_to_job_trigger_sensor: 'AssetToJobTriggerSensorComponent' };

describe('a pipeline', () => {
  it('keeps every way it starts, each pointing at its job', () => {
    const items = pipelineItems('shop', 'For the shop', ['clean', 'report'], [daily, { ...daily }, files, after], new Set());
    expect(items.map((i) => i.instance_name)).toEqual(['shop', 'shop_schedule', 'shop_schedule_2', 'shop_new_files', 'shop_after']);
    expect(items[1].attributes).toMatchObject({ existing_job_name: 'shop', cron_expression: '0 8 * * *', execution_timezone: 'America/New_York' });
    expect(items[1].attributes).not.toHaveProperty('asset_keys');
    expect(items[3].attributes).toMatchObject({ job_name: 'shop', directory_path: 'C:/Drop' });
    expect(items[4].attributes).toMatchObject({ job_name: 'shop', monitored_selection: ['raw/orders'] });
    expect(startItems('shop', [daily], new Set(['shop_schedule']))[0].instance_name).toBe('shop_schedule_2');
  });
  it('reads them back from the project', () => {
    const p = project(added(pipelineItems('shop', '', ['clean'], [daily, files, after], new Set()), TYPES));
    expect(startersOf(p, 'shop').map((c) => startOf(c)?.kind)).toEqual(['time', 'files', 'after']);
    expect(whatItDoes(p, 'job', { name: 'shop' })).toMatchObject({ keys: ['clean'], after: ['raw/orders'], starts: [{ title: 'Every day at 8:00 AM' }, { title: 'When a file arrives', detail: 'in Drop' }, { title: 'After another step' }] });
    expect(startsOf(p, 'shop').map((s) => [s.kind, s.name])).toEqual([['schedule', 'shop_schedule'], ['sensor', 'shop_new_files'], ['sensor', 'shop_after']]);
    expect(whatItDoes(p, 'sensor', { name: 'shop_new_files' })).toMatchObject({ keys: ['clean'], starts: [{ title: 'When a file arrives' }] });
  });
  it('knows a schedule with steps, or checks, of its own', () => {
    const p = project([{ id: 'news', component_type: T + 'CronScheduleComponent', attributes: { schedule_name: 'news', cron_expression: '0 7 * * *', asset_check_keys: ['watched:rows', 'watched:late'] } }]);
    expect(whatItDoes(p, 'schedule', { name: 'news' })).toMatchObject({ keys: ['watched'], checksOnly: true });
    expect(whatItDoes(p, 'job', { name: 'news_job' })?.keys).toEqual(['watched']);
    expect(pieceOf(p, 'job', 'news_job')?.id).toBe('news');
    expect(startsOf(p, 'news_job')).toMatchObject([{ kind: 'schedule', name: 'news' }]);
    expect(pipelineName('news_schedule_0_7_x_x_x_job')).toBe('News schedule');
    expect(whatItDoes(p, 'job', { name: 'made_in_python' })).toBeNull();
  });
  it("won't wait for one of its own steps, which would start it forever", () => {
    expect(whatIsWrong(after, ['raw/orders'])).toContain("It can't wait for");
    expect(whatIsWrong(after, ['clean'])).toBeNull();
    expect(whatIsWrong({ ...files, folder: '' } as Start, [])).toContain('folder');
  });
  it('offers only what can run', () => expect(runnableSteps(project()).map((a) => a.key)).toEqual(['clean', 'raw/orders', 'report']));
});

describe('a schedule with steps of its own', () => {
  it('makes a job that is known from the files, under the name Dagster gives it', () => {
    const cron = (id: string, attributes: Record<string, unknown>) => ({ id, component_type: 'dagster_community_components.CronScheduleComponent', attributes });
    const project = { components: [cron('a', { schedule_name: 'morning', asset_keys: ['x'] }), cron('b', { schedule_name: 'night', job_name: 'tidy', asset_keys: ['x'] }),
      cron('c', { schedule_name: 'noon', existing_job_name: 'shop' })] } as unknown as Project;
    expect(jobsOfSchedules(project)).toEqual(['morning_job', 'tidy']);
    expect(pieceOf(project, 'job', 'morning_job')?.id).toBe('a');
    expect(pipelineOf(project, 'schedule', 'morning')).toBe('morning_job');
  });
});

describe('its picture', () => {
  it('starts at the first steps, and shows what is right next to them', () => {
    const { boxes, lines } = drawPipeline(project(), { keys: ['clean', 'report'], starts: [sayStart(daily)] }, true);
    expect(boxes.filter((b) => b.kind === 'near').map((b) => b.key)).toEqual(['raw/orders']);
    expect(lines.filter((l) => l.source === 'start:0').map((l) => l.target)).toEqual(['step:clean']);
    const x = (id: string) => boxes.find((b) => b.id === id)!.x;
    expect(x('start:0')).toBeLessThan(x('step:clean'));
    expect(x('step:clean')).toBeLessThan(x('step:report'));
  });
  it('is only its own steps when there is nothing to pick', () => expect(drawPipeline(project(), { keys: ['clean'], starts: [] }).boxes).toHaveLength(1));
});

describe('any other trigger', () => {
  const entry = (id: string, name: string, type: string, more = {}) => ({ id, name, category: 'sensor', component_type: T + type, description: '', path: '', example_url: '', component_url: '', ...more });
  const catalog = [entry('kafka_monitor', 'When a Kafka Message Arrives', 'KafkaMonitorSensorComponent', { vendor: 'Apache Kafka' }), entry('s3_monitor', 'When an Amazon S3 File Arrives', 'S3MonitorSensorComponent'),
    entry('matillion_job_sensor', 'When a Matillion Job Finishes', 'MatillionJobSensorComponent'), entry('stripe_event_sensor', 'When a Stripe Event Happens', 'StripeEventSensorComponent'),
    entry('webhook_inbox_sensor', 'When a Webhook Arrives', 'WebhookInboxSensorComponent'), entry('filesystem_monitor', 'When a Local File Arrives', 'FilesystemMonitorSensorComponent'), entry('failed_run_agent_sensor', 'When a Run Fails, Start an Agent', 'FailedRunAgentSensorComponent'),
    entry('slack_agent_request_sensor', 'When Someone Messages the Slack Agent', 'SlackAgentRequestSensorComponent'), entry('asset_check_alert_sensor', 'Alert When a Check Fails', 'AssetCheckAlertSensorComponent')];
  const kafka: Start = { kind: 'other', component_id: 'kafka_monitor', title: 'When a Kafka message arrives', attributes: { topic: 'orders', group_id: 'g', job_name: 'not this', default_status: 'stopped' } };

  it('is offered by what it waits for, without alerts, agents, the ones with a button, and webhooks nothing receives', () => {
    expect(otherStarts(catalog).map((o) => [o.group, o.title])).toEqual([['Messages and email', 'When a Kafka message arrives'], ['Files online', 'When an Amazon S3 file arrives'],
      ['When another tool is done', 'When a Matillion job finishes'], ['Apps and websites', 'When a Stripe event happens']]);
  });
  it('starts the pipeline, whatever its setting for the job is called', () => {
    const [k, m] = startItems('shop', [kafka, { kind: 'other', component_id: 'matillion_job_sensor', title: '', attributes: { job_name: 'theirs', project: 'p' } }], new Set());
    expect(k).toMatchObject({ instance_name: 'shop_trigger', attributes: { sensor_name: 'shop_trigger', job_name: 'shop', topic: 'orders', default_status: 'running' } });
    expect(m).toMatchObject({ instance_name: 'shop_trigger_2', attributes: { job_name: 'theirs', job_name_dagster: 'shop' } });
    expect(settledFields('matillion_job_sensor')).not.toContain('job_name');
  });
  it('is read back in words', () => {
    const p = project([...added(pipelineItems('shop', '', ['clean'], [], new Set()), TYPES), { id: 'k', component_type: T + 'KafkaMonitorSensorComponent', attributes: { sensor_name: 'k', job_name: 'shop', topic: 'orders' } }]);
    expect(startsOf(p, 'shop', { catalog })).toEqual([{ kind: 'sensor', name: 'k', title: 'When a Kafka message arrives', detail: 'orders' }]);
    expect(whatItDoes(p, 'sensor', { name: 'k' }, { catalog })).toMatchObject({ keys: ['clean'], starts: [{ title: 'When a Kafka message arrives' }] });
  });
  it('is described by what Dagster knows when the project has no settings for it', () => {
    const live = (more: object) => ({ name: 'x', kind: 'sensor' as const, on: true, code_location: 'a', repository: 'r', ...more });
    expect(sayAutomation(live({ type: 'ASSET', watches: ['raw/orders'] }))).toMatchObject({ title: 'After another step' });
    expect(sayAutomation(live({ type: 'STANDARD', looks_every_seconds: 300 }))).toEqual({ title: 'When something it watches changes', detail: 'looks every 5 minutes' });
    const automations = [live({ type: 'RUN_STATUS', jobs: ['daily'] }), live({ name: 'y', jobs: ['daily'], code_location: 'b' })];
    expect(startsOf(project(), 'daily', { automations, location: 'a' }).map((s) => [s.name, s.title])).toEqual([['x', 'When a run ends or changes']]);
    expect(whatItDoes(project(), 'sensor', { name: 'x' }, { automations: [live({ type: 'STANDARD', steps: ['clean'] })] })).toMatchObject({ keys: ['clean'] });
  });
  it('is a sentence', () => expect(asSentence('When an Azure Service Bus Message Arrives')).toBe('When an Azure Service Bus message arrives'));
  it('keeps the names of products', () => expect(asSentence('When an Azure Event Hubs Event Arrives')).toBe('When an Azure Event Hubs event arrives'));
});

describe('changing one that is there', () => {
  const solo = { id: 'news', component_type: T + 'CronScheduleComponent', attributes: { schedule_name: 'news', cron_expression: '0 7 * * *', execution_timezone: 'America/New_York', asset_keys: ['clean'], tags: { a: 'b' } } };
  it('finds the pipeline behind every row, also of a schedule with its own steps', () => {
    const p = project([solo, ...added(pipelineItems('shop', '', ['clean'], [daily, files], new Set()), TYPES)]);
    expect([['job', 'news_job'], ['schedule', 'news'], ['job', 'shop'], ['schedule', 'shop_schedule'], ['sensor', 'shop_new_files'], ['job', 'python_one']].map(([c, n]) => pipelineOf(p, c, n))).toEqual(['news_job', 'news_job', 'shop', 'shop', 'shop', null]);
  });
  it('only touches what changed', () => {
    const s = startOf(solo)!;
    expect(changedSettings(solo, s)).toEqual({ attributes: {}, remove: [] });
    expect(changedSettings(solo, { ...s, when: { cadence: 'daily', time: '09:30', weekday: 1, cron: '' } } as Start)).toEqual({ attributes: { cron_expression: '30 9 * * *' }, remove: [] });
  });
  it('takes out a setting that was cleared, never its name or its job', () => {
    const rss = { id: 'r', component_type: T + 'RssFeedSensorComponent', attributes: { sensor_name: 'r', job_name: 'shop', default_status: 'running', feed_url: 'a', max_entries_per_tick: 5 } };
    expect(changedSettings(rss, { kind: 'other', component_id: 'rss_feed_sensor', title: 'x', attributes: { feed_url: 'b' } })).toEqual({ attributes: { feed_url: 'b' }, remove: ['max_entries_per_tick'] });
  });
  it('shows a second way to start a schedule with its own steps', () => {
    const [extra] = startItems('news_job', [files], new Set());
    const p = project([solo, { id: extra.instance_name, component_type: T + 'FilesystemMonitorSensorComponent', attributes: extra.attributes as any }]);
    expect(startsOf(p, 'news_job').map((s) => s.kind)).toEqual(['schedule', 'sensor']);
  });
  it('lists the named checks', () => expect(checksIn(project([{ id: 'c', component_type: T + 'EnhancedDataQualityChecks', attributes: { assets: { 'db/orders': { table_name: 'x', null_check: [{ name: 'nothing_blank' }], row_count_check: [{ min_rows: 1 }] } } } }]))).toEqual(['db/orders:nothing_blank']));
});

describe('on Dagster+', () => {
  const node = (key: string, code_location: string, more = {}) => ({ id: `${code_location}/${key}`, data: { asset_key: key, code_location, ...more } });
  const live: Project = { components: [], graph: { nodes: [node('orders', 'shop'), node('sales', 'shop'), node('orders', 'lab'), node('raw', 'elsewhere', { is_external: true })], edges: [{ source: 'shop/orders', target: 'shop/sales' }, { source: 'shop/orders', target: 'lab/orders' }] } };
  it('offers the code locations that can run something', () => expect(placesOf(live)).toEqual(['lab', 'shop']));
  it('sees one code location at a time', () => {
    const shop = inPlace(live, 'shop');
    expect(runnableSteps(shop).map((s) => s.key)).toEqual(['orders', 'sales']);
    expect(shop.graph!.edges).toHaveLength(1);
    expect(runnableSteps(inPlace(live, '__sandbox__', ['mine'])).map((s) => s.key)).toEqual(['mine']);
  });
  it('leaves what starts it off when asked', () => {
    const items = pipelineItems('shop', '', ['orders'], [files, { kind: 'time', when: { cadence: 'daily', time: '08:00', weekday: 1, cron: '' }, timezone: 'UTC' }], new Set());
    expect(draftPieces(items, false).map((p) => p.attributes.default_status)).toEqual([undefined, 'stopped', 'STOPPED']);
    expect(draftPieces(items, true).map((p) => p.attributes.default_status)).toEqual([undefined, 'running', 'RUNNING']);
  });
});

it('says and changes the time zone a schedule with a result for each week really runs in', () => {
  const weekly = { id: 'w', component_type: 'dagster_community_components.CronScheduleComponent', attributes: { cron_expression: '0 8 * * 1', partition_type: 'weekly', partition_timezone: 'Europe/Paris' } } as any;
  const s = startOf(weekly) as any;
  expect(s.timezone).toBe('Europe/Paris');
  expect(changedSettings(weekly, s).attributes).toEqual({});
  expect(changedSettings(weekly, { ...s, timezone: 'Europe/Rome' }).attributes).toEqual({ partition_timezone: 'Europe/Rome' });
});
