import { describe, expect, it } from 'vitest';
import {
  askedAbout, assetsOf, buildPipeline, buildSchedule, buildWatch, fillIn, firstAnswers, isShown, PIPELINE_TEMPLATES, readPipelineTemplates, resultOf, shapeOf, watchedPlace, waysOf, whatIsMissing, withLayout,
  type PipelineTemplate, type TemplateField,
} from './pipelineTemplates';

const openai = { connection: '', provider: 'openai', model: 'gpt-5.4-mini', apiKeyEnvVar: 'OPENAI_API_KEY' };
const get = (id: string) => PIPELINE_TEMPLATES.find((t) => t.id === id)!;
const fields = (t: PipelineTemplate) => t.form.flatMap((p) => p.fields);
const given = (t: PipelineTemplate, more: Record<string, unknown> = {}) => ({
  ...firstAnswers(t, 'mine'),
  ...Object.fromEntries(fields(t).filter((f) => f.required && f.default === undefined || f.default === '').map((f) => [f.id, f.example ?? 'something'])),
  ...more,
});
const build = (t: PipelineTemplate, more = {}) => buildPipeline(t, given(t, more), 'mine', openai, []);

describe('pipeline templates', () => {
  it('writes for Slack and email only when it goes there, and the library can lay it out', () => {
    const t = get('news_digest');
    const told = (items: ReturnType<typeof build>) => JSON.stringify(items.find((i) => i.component_id === 'agentic_pipeline')!.attributes);
    const slack = build(t, { send_to: 'slack' });
    const laidOut = withLayout(slack, t, '0.10.339');
    const step = laidOut.find((i) => i.component_id === 'slack_message_send')!;
    expect(step).toMatchObject({ needs_version: '0.10.339', attributes: { title_template: '{title}', text_format: 'markdown', footer_template: 'From mine', upstream_asset_key: 'mine_message' } });
    expect(told(laidOut)).toContain('light Markdown');
    expect(told(laidOut)).not.toContain('without Markdown');
    expect(withLayout(slack, t, '0.10.338')).toBe(slack);
    const email = build(t, { send_to: 'email' });
    expect(withLayout(email, t, '0.10.339')).toBe(email);
    expect(told(email)).toContain('without Markdown');
    const designed = withLayout(email, t, '0.10.340');
    expect(designed.find((i) => i.component_id === 'smtp_send_asset')).toMatchObject({ needs_version: '0.10.340', attributes: { text_format: 'markdown', footer_template: 'From mine', body_template: '{body}' } });
    expect(told(designed)).toContain('light Markdown');
    const teams = build(t, { send_to: 'teams' });
    expect(withLayout(teams, t, '0.10.340')).toBe(teams);
  });
  it('fills in answers', () => {
    const known = { name: 'x', topic: 'electric buses', repos: ['a/b', 'C d'], none: '', dir: 'C:\\in\\' };
    expect(fillIn('{{repos}}', known)).toEqual(['a/b', 'C d']);
    expect(fillIn('About {{topic}}: {{repos}}, {{none|nothing}}', known)).toBe('About electric buses: a/b, C d, nothing');
    expect(fillIn('{{topic:url}} {{topic:id}} {{dir:folder}}/*.pdf', known)).toBe('electric%20buses electric_buses C:/in/*.pdf');
    expect(fillIn(['id', { $each: '{{repos}}', make: '{{item:id}}' }], known)).toEqual(['id', 'a_b', 'c_d']);
    expect(fillIn({ $each: '{{repos}}', key: '{{item:id}}', make: '{{item}}!' }, known)).toEqual({ a_b: 'a/b!', c_d: 'C d!' });
    expect([fillIn({ $join: '{{repos}}' }, known), fillIn({ $count: '{{repos}}' }, known)]).toEqual(['a/b,C d', 2]);
  });
  it.each(PIPELINE_TEMPLATES.map((t) => [t.id, t] as const))('%s: gives steps that only read what is there', (_, t) => {
    const ending = fields(t).find((f) => f.id === 'send_to' || f.id === 'save_to');
    for (const o of ending?.options ?? [{ value: undefined }]) {
      const answers = given(t, ending ? { [ending.id]: o.value } : {});
      expect(whatIsMissing(t, answers)).toBeNull();
      const steps = build(t, answers);
      const made = steps.flatMap(assetsOf);
      const reads = steps.flatMap((s) => [s.attributes.upstream_asset_key, s.attributes.source?.upstream_asset_key]).filter(Boolean);
      expect(reads.filter((r) => !made.includes(r))).toEqual([]);
      expect(JSON.stringify(steps)).not.toContain('{{');
      expect(made).toContain(resultOf(steps, 'mine'));
    }
  });
  it.each(PIPELINE_TEMPLATES.filter((t) => fields(t).some((f) => f.id === 'app')).map((t) => [t.id, t] as const))('%s: works with every app it offers', (_, t) => {
    const apps = fields(t).find((f) => f.id === 'app')!.options!;
    expect(apps.length).toBeGreaterThan(1);
    for (const { value } of apps) {
      const answers = given(t, { app: value });
      expect(whatIsMissing(t, answers)).toBeNull();
      const steps = build(t, answers);
      const made = steps.flatMap(assetsOf);
      const reads = steps.flatMap((s) => [s.attributes.upstream_asset_key, s.attributes.source?.upstream_asset_key]).filter(Boolean);
      expect(reads.filter((r) => !made.includes(r))).toEqual([]);
      expect(made[0]).toBe(`mine_${value}`);
      expect(JSON.stringify(steps)).not.toContain('{{');
      // Only the picked app is looked up, not all of them.
      expect(askedAbout(t, answers).filter((c) => c.endsWith('_ingestion'))).toEqual([...new Set(steps.map((s) => s.component_id))].filter((c) => c.endsWith('_ingestion')));
    }
  });
  it('says what is still missing, and only for questions that are shown', () => {
    const t = get('news_digest');
    const first = firstAnswers(t, 'news');
    expect(whatIsMissing(t, first)).toBeNull();
    expect(whatIsMissing(t, { ...first, feeds: ['', ' '] })).toBe('Still to fill in: Sites and channels.');
    expect(whatIsMissing(t, { ...first, send_to: 'slack' })).toBe('Still to fill in: Slack connection.');
  });
  it('takes the ID out of a pasted link', () => {
    const page = build(get('news_digest'), { send_to: 'notion', page: ' https://www.notion.so/Team-notes-0123456789abcdef0123456789abcdef?pvs=4 ' }).find((s) => s.component_id === 'notion_brief_page')!;
    expect(page.attributes.parent_page_id).toBe('0123456789abcdef0123456789abcdef');
    const sheet = build(get('invoices'), { save_to: 'sheet', sheet: 'https://docs.google.com/spreadsheets/d/1a2B3c4D5e6F7g8H9i0JkLmNoPqRsTuVwXyZ/edit#gid=0' }).find((s) => s.component_id === 'google_sheets_row_upsert')!;
    expect(sheet.attributes).toMatchObject({ spreadsheet_id: '1a2B3c4D5e6F7g8H9i0JkLmNoPqRsTuVwXyZ', key_column: 'filename', fields_map: { supplier: 'supplier' } });
  });
  it('says which library version its settings need', () => {
    const [t] = readPipelineTemplates({ library: { feed_ingestion: '9.9.9' }, templates: [get('news_digest')] });
    expect(build(t).map((s) => s.needs_version)).toEqual(['9.9.9', undefined, undefined]);
  });
  it('runs everything it made on the schedule', () => {
    const steps = build(get('newsletter'));
    const s = buildSchedule('mine', { cadence: 'weekdays', time: '08:30', weekday: 1, cron: '' }, 'Europe/Oslo', steps);
    expect(s.attributes).toMatchObject({ cron_expression: '30 8 * * 1-5', execution_timezone: 'Europe/Oslo', asset_keys: ['mine_items', 'mine_draft', 'mine_digest', 'mine_message'] });
  });
  it('gives every new recording a run of its own', () => {
    const t = get('podcast_notes');
    const answers = given(t, { folder: 'C:\\Shows\\new\\' });
    const steps = buildPipeline(t, answers, 'mine', openai, []);
    expect(steps.every((s) => s.attributes.partition_type === 'dynamic' && s.attributes.dynamic_partition_name === 'mine_files')).toBe(true);
    expect(steps[0].attributes.path).toBe('C:/Shows/new/{partition_key}');
    const [job, sensor] = buildWatch(t, answers, 'mine', steps);
    expect(job.attributes).toEqual({ job_name: 'mine_job', asset_keys: steps.flatMap(assetsOf) });
    expect(sensor.attributes).toMatchObject({ directory_path: 'C:/Shows/new', job_name: 'mine_job', partition_mode: 'dynamic_partition', dynamic_partitions_name: 'mine_files', track_each_file: true });
    expect([job, sensor].flatMap(assetsOf)).toEqual([]);
    const moved = buildPipeline(t, { ...answers, when_done: 'move' }, 'mine', openai, []).slice(-1)[0];
    expect(moved.attributes).toMatchObject({ source_url: 'C:/Shows/new/{partition_key}', dest_url: 'C:/Shows/new/done/{partition_key}', after_transfer: 'delete', deps: steps.flatMap(assetsOf), partition_type: 'dynamic' });
    const one = given(t, { listen_to: 'file', file: 'C:/a.mp3' });
    expect(buildWatch(t, one, 'mine', [])).toEqual([]);
    expect(buildPipeline(t, one, 'mine', openai, [])[0].attributes).toMatchObject({ path: 'C:/a.mp3' });
    expect(whatIsMissing(t, { ...answers, folder: 's3://b/x' })).toBeNull();
    expect(buildWatch(t, { ...answers, folder: 's3://b/x/' }, 'mine', [])[1].attributes).toMatchObject({ directory_path: 's3://b/x', partition_mode: 'dynamic_partition' });
    expect(whatIsMissing(t, { ...answers, folder: 'https://b/x' })).toBe('Choose a folder on this computer or in cloud storage.');
  });
  it('watches a whole folder, or one file', () => {
    const sensor = buildWatch(get('invoices'), given(get('invoices'), { folder: '/in' }), 'mine', [])[1];
    expect(sensor.attributes).toMatchObject({ directory_path: '/in', batch_into_one_run: true });
    expect(sensor.attributes).not.toHaveProperty('partition_mode');
    const place = (file: string) => watchedPlace(get('reviews'), given(get('reviews'), { file }));
    expect(place('C:\\in\\my (1).csv')).toEqual({ folder: 'C:/in', files: '^my \\(1\\)\\.csv$' });
    expect(place('a.csv')).toEqual({ folder: '.', files: '^a\\.csv$' });
    expect(place('https://x.org/a.csv')).toBeNull();
  });
  it('shows a question the way its setting says', () => {
    const t = { ...get('news_digest'), steps: [{ id: 's', component: 'c', settings: {} }] };
    const schemas = { c: { resource_key: { 'x-dagster-resource-type': ['SlackResource'] }, many: { type: 'array', description: 'Which ones. And more.' }, n: { type: 'integer' }, kind: { enum: ['a', 'b'] }, on: { type: 'boolean' }, file_path: { type: 'string' }, api_key_env_var: { type: 'string' } } };
    const type = (setting: string, more: Partial<TemplateField> = {}) => shapeOf({ id: 'x', label: 'x', setting: `s.${setting}`, ...more }, t, schemas).type;
    expect(['resource_key', 'many', 'n', 'kind', 'on', 'file_path', 'api_key_env_var', 'unknown'].map((s) => type(s))).toEqual(['connection', 'list', 'number', 'choice', 'yes_no', 'file', 'key', 'text']);
    expect(type('many', { type: 'long_text' })).toBe('long_text');
    expect(shapeOf({ id: 'x', label: 'x', setting: 's.many' }, t, schemas).help).toBe('Which ones.');
    expect(shapeOf({ id: 'x', label: 'x', setting: 's.many', help: '' }, t, schemas).help).toBe('');
    expect(isShown({ a: ['x', 'y'] }, { a: 'y' }) && !isShown({ a: 'x' }, {})).toBe(true);
  });
  it('leaves out what a newer library may add', () => {
    const { steps, form } = get('invoices');
    const base = { id: 'a', title: 'A', name: 'a', steps, form, needs: '', category: '', description: '', shows: [] };
    expect(readPipelineTemplates({ templates: [base, base, { ...base, id: 'b', use: [{ part: 'gone' }] }, { ...base, id: 'c', form: [{ title: 'x', fields: [{ id: 'q', label: 'q', type: 'colour' as any }] }] }] }).map((t) => t.id)).toEqual(['a']);
    expect(readPipelineTemplates(null)).toEqual([]);
  });

  it('copies both ways between accounts, or only one way', () => {
    const t = get('calendars_in_step');
    const way = t.form.flatMap((p) => p.fields).find((f) => f.id === 'way')!;
    const made = (more: Record<string, unknown>) => buildPipeline(t, { ...firstAnswers(t, 'calendars'), accounts: ['home', 'work'], ...more }, 'calendars', openai, [])[0].attributes;
    expect(waysOf(way, { accounts: ['home'] })).toEqual([]);
    expect(waysOf(way, { accounts: ['home', 'work'] }).map((w) => w.label)).toEqual(['Both ways', 'Only from work to home', 'Only from home to work']);
    expect(waysOf(way, { accounts: ['a', 'b', 'c'] })[1]).toEqual({ value: ['a'], label: 'Only from the others to a' });
    expect(made({})).not.toHaveProperty('copy_into');
    expect(made({ way: ['work'] }).copy_into).toEqual(['work']);
    expect(made({ way: ['gone'] })).not.toHaveProperty('copy_into');
  });
  it('takes several accounts, and says how many are still needed', () => {
    const t = get('calendars_in_step');
    const first = firstAnswers(t, 'calendars');
    expect(first.accounts).toEqual([]);
    expect(whatIsMissing(t, first)).toBe('Still to fill in: Which calendars.');
    expect(whatIsMissing(t, { ...first, accounts: ['home'] })).toBe('Which calendars: choose at least 2.');
    expect(whatIsMissing(t, { ...first, accounts: ['home', 'work'] })).toBeNull();
    expect(buildPipeline(t, { ...first, accounts: ['home', 'work'] }, 'calendars', openai, [])[0].attributes).toMatchObject({ connections: ['home', 'work'], show: 'busy', demo_mode: true });
    const look = buildPipeline(get('all_inboxes'), { ...firstAnswers(get('all_inboxes'), 'inboxes'), accounts: ['home', 'work'] }, 'inboxes', openai, [])[0].attributes.steps[0];
    expect(look.mcp_servers).toEqual([{ server_resource_key: 'home' }, { server_resource_key: 'work' }]);
    expect(look.required_tool_calls).toEqual(['home__*search*', 'work__*search*']);
  });
});

describe('a list nobody filled in', () => {
  it('stays a list, so the step still loads', () => {
    expect(fillIn({ exclude: '{{hide}}' }, { hide: [] })).toEqual({ exclude: [] });
    expect(fillIn('{{hide||none}}', { hide: '' })).not.toEqual([]);
  });
});

describe('a report in its own currency', () => {
  const t = PIPELINE_TEMPLATES.find((x) => x.id === 'site_report')!;
  const page = (more: object) => buildPipeline(t, { ...firstAnswers(t, 'report'), file: 'a.csv', title: 'T', date: 'd', value: 'v', group: 'g', ...more }, 'report', { provider: 'anthropic', model: 'm' } as any, [] as any).find((i) => i.component_id === 'static_site')!;
  const money = (i: any) => [i.attributes.pages[0].summary.currency, i.attributes.pages[1].dashboard.currency];
  it('goes to both pages, with a library that knows it', () => {
    expect(money(page({ format: 'currency', currency: 'EUR' }))).toEqual(['EUR', 'EUR']);
    expect(money(page({ format: 'compact' }))).toEqual(['USD', 'USD']);
    expect(page({}).needs_version).toBe('0.10.353');
  });
});
