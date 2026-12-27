import { describe, expect, it } from 'vitest';
import { commonFirst, findComponents, groupsOf, isCommon, plainDescription, plainName } from './componentGroups';

const slack = { name: 'Slack Message', category: 'sink', description: 'Post to a channel.' };
const csv = { name: 'CSV File', category: 'ingestion', description: 'Read a file. It may come from slack.' };
const mine = { name: 'Payroll', own: true };

describe('the add screen', () => {
  it('names things for people', () => {
    expect(plainName('dagster_community_components.ABControlsComponent')).toBe('ABControls');
    expect(plainName('hooli.components.CronScheduleComponent')).toBe('Cron Schedule');
    expect(plainName('Synthetic Data Generator')).toBe('Synthetic Data Generator');
    expect(plainDescription('Whole `agentic` pipeline in one file. And more.')).toBe('Whole agentic pipeline in one file.');
    expect(plainDescription('SyntheticPdfGeneratorComponent — generate sample PDFs for testing.')).toBe('Generate sample PDFs for testing.');
  });
  it('puts common ones first, and still finds the rare ones', () => {
    const rare = { id: 'hl7_v2_parser', name: 'HL7 v2 Parser', description: 'Read hospital messages.' };
    const usual = { id: 'filter', name: 'Filter', description: 'Keep some rows.' };
    expect(commonFirst([rare, usual, mine]).map((c) => c.name)).toEqual(['Payroll', 'Filter', 'HL7 v2 Parser']);
    expect([rare, usual, mine].filter(isCommon).map((c) => c.name)).toEqual(['Filter', 'Payroll']);
    expect(findComponents([usual, rare], 'hl7')).toEqual([rare]);
  });
  it('groups by what it is for, the team’s own first', () => {
    expect(groupsOf([slack, csv, mine, { name: 'x', category: 'odd' }]).map((g) => g.title)).toEqual(['Made by your team', 'Bring in data', 'Send data out', 'More']);
  });
  it('puts a match in the name over one in the description', () => {
    expect(findComponents([csv, slack], 'slack').map((c) => c.name)).toEqual(['Slack Message']);
    expect(findComponents([csv], 'slack').map((c) => c.name)).toEqual(['CSV File']);
    expect(findComponents([csv, slack], 'slack channel').map((c) => c.name)).toEqual(['Slack Message']);
    expect(findComponents([csv, slack], 'nothing')).toEqual([]);
  });
});

it("shows a component's summary, or the start of its description", async () => {
  const { cardText } = await import('./componentGroups');
  expect(cardText({ summary: 'Sort rows.', description: 'Sort a DataFrame. More.' })).toBe('Sort rows.');
  expect(cardText({ description: 'Sort a table by its columns. More.' })).toBe('Sort a table by its columns.');
  expect(cardText(undefined)).toBe('');
});

it('keeps what is not a step off the map, on the page where it is set up', async () => {
  const { addTitle, setUpOn, shelf, findComponents, sourceWord } = await import('./componentGroups');
  const at = (category: string, produces?: string[]) => setUpOn({ name: 'x', category, produces });
  expect([at('io_manager', ['resource']), at('resource'), at('ai', ['resource'])]).toEqual(['connections', 'connections', 'connections']);
  expect([at('sensor'), at('jobs', ['job', 'schedule']), at('observation'), at('infrastructure', ['job'])]).toEqual(['triggers', 'triggers', 'triggers', 'triggers']);
  expect([at('transformation', ['asset']), at('ai', ['asset', 'resource']), at('ingestion'), at('external', ['asset']), at('check', ['asset_check'])]).toEqual(['map', 'map', 'map', 'map', 'map']);
  expect(at('decorator', ['asset'])).toBe('code');
  expect(setUpOn({ id: 'sensor', name: 'Sensor', category: 'primitives' })).toBe('triggers');
  expect(['Update HubSpot Records', 'When a File Arrives', 'HubSpot Data', 'Sort'].map(addTitle)).toEqual(['Update HubSpot Records', 'When a File Arrives', 'Add HubSpot Data', 'Add Sort']);
  expect(setUpOn({ name: 'x', category: 'sensor', own: true })).toBe('map');
  expect([shelf({ name: 'x', category: 'ai', produces: ['resource'] }), shelf({ name: 'x', category: 'io_manager' }), shelf({ name: 'x', category: 'infrastructure', produces: ['job'] })]).toEqual(['resource', 'io_manager', 'jobs']);
  expect(findComponents([{ id: 'hubspot_object_upsert', name: 'Update HubSpot Records' }], 'hubspot upsert')).toHaveLength(1);
  expect(['Salesforce Data', 'Salesforce Ingestion', 'Load New SFTP Files', 'Gong Calls'].map(sourceWord)).toEqual(['Salesforce', 'Salesforce', 'SFTP', 'Gong Calls']);
});

it('matches words, not letters in the middle of them', () => {
  const find = (q: string) => findComponents([
    { id: 'snowflake_io_manager', name: 'Save Results in Snowflake' },
    { id: 'transform_table', name: 'Transform Table', summary: 'Any action on a table.', description: 'The IO manager saves the result.' },
    { id: 'openai_llm', name: 'OpenAI Model', tags: ['ai'] },
    { id: 'email_send', name: 'Send Email', summary: 'Send an email.' },
  ], q).map((c) => c.id);
  expect(find('io manager')).toEqual(['snowflake_io_manager']);
  expect(find('ai')).toEqual(['openai_llm']);
  expect(findComponents([csv, slack], 'slack', true).map((c) => c.name)).toEqual(['Slack Message', 'CSV File']);
  expect([find('open ai'), find('openai'), find('op')]).toEqual([['openai_llm'], ['openai_llm'], ['openai_llm']]);
  expect(find('send an email')).toEqual(['email_send']);
  expect(find('emails')).toEqual(['email_send']);
  expect(find('flake')).toEqual(['snowflake_io_manager']);
  expect([find('zzz'), find('???')]).toEqual([[], []]);
});
