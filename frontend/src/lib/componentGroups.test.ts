import { describe, expect, it } from 'vitest';
import { findComponents, groupsOf, plainDescription, plainName } from './componentGroups';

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
  it('groups by what it is for, the team’s own first', () => {
    expect(groupsOf([slack, csv, mine, { name: 'x', category: 'odd' }]).map((g) => g.title)).toEqual(['Made by your team', 'Bring in data', 'Send data out', 'More']);
  });
  it('puts a match in the name before one in the description', () => {
    expect(findComponents([csv, slack], 'slack').map((c) => c.name)).toEqual(['Slack Message', 'CSV File']);
    expect(findComponents([csv, slack], 'slack channel').map((c) => c.name)).toEqual(['Slack Message']);
    expect(findComponents([csv, slack], 'nothing')).toEqual([]);
  });
});
