import { describe, expect, it } from 'vitest';
import { cronToWords, fallbackPlanSummary, humanize, planSummary, stepTitle } from './planSummary';

const sales = { component_type: 'csv_file_ingestion', asset_name: 'sales', display_name: 'CSV File Reader', config: { file_path: 'sales.csv' } };
const totals = { component_type: 'aggregate', asset_name: 'revenue_by_region', display_name: 'Group and Aggregate', config: { cron_schedule: '0 7 * * *' } };
const writer = { component_type: 'csv_writer', asset_name: 'summary_csv', config: {} };

describe('fallbackPlanSummary', () => {
  it('lists the steps in order with the schedule first', () => {
    expect(fallbackPlanSummary([sales, totals, writer])).toBe(
      'Every day at 7:00: CSV File Reader (sales), Group and Aggregate (revenue_by_region) and Csv writer (summary_csv).',
    );
  });

  it('counts steps when there is no schedule and words edits and removes', () => {
    const picks = [sales, { component_type: '', asset_name: 'orders_clean', action: 'edit' }, { component_type: '', asset_name: 'old_report', action: 'remove' }];
    expect(fallbackPlanSummary(picks)).toBe('3 steps: CSV File Reader (sales), change orders_clean and remove old_report.');
    expect(fallbackPlanSummary([writer])).toBe('1 step: Csv writer (summary_csv).');
    expect(fallbackPlanSummary([])).toBe('');
  });

  it('shortens long plans', () => {
    const picks = Array.from({ length: 7 }, (_, i) => ({ component_type: 'aggregate', asset_name: `a${i}`, display_name: 'Group and Aggregate' }));
    expect(fallbackPlanSummary(picks)).toBe(
      '7 steps: Group and Aggregate (a0), Group and Aggregate (a1), Group and Aggregate (a2), Group and Aggregate (a3) and 3 more steps.',
    );
  });
});

describe('planSummary', () => {
  it('prefers the summary the backend sent', () => {
    expect(planSummary({ summary: 'Every day at 7:00: read sales.csv, total revenue by region, save summary.csv', picks: [sales] })).toBe(
      'Every day at 7:00: read sales.csv, total revenue by region, save summary.csv',
    );
  });

  it('falls back when an older backend sends no summary', () => {
    expect(planSummary({ picks: [sales] })).toBe('1 step: CSV File Reader (sales).');
    expect(planSummary({ summary: '  ', picks: [sales] })).toBe('1 step: CSV File Reader (sales).');
    expect(planSummary({ summary: 'Anything', picks: [] })).toBe('');
  });
});

describe('wording helpers', () => {
  it('turns common crons into words', () => {
    expect(cronToWords('0 7 * * *')).toBe('Every day at 7:00');
    expect(cronToWords('30 18 * * 1-5')).toBe('Every weekday at 18:30');
    expect(cronToWords('0 9 * * 1')).toBe('Every Monday at 9:00');
    expect(cronToWords('0 6 1 * *')).toBe('On the 1st of every month at 6:00');
    expect(cronToWords('*/15 * * * *')).toBe('Every 15 minutes');
    expect(cronToWords('0 7 * 1 *')).toBeNull();
  });

  it('names steps in plain words', () => {
    expect(humanize('sales_summary')).toBe('Sales summary');
    expect(stepTitle(sales, true)).toBe('Sales');
    expect(stepTitle(sales, false)).toBe('CSV File Reader');
    expect(stepTitle({ component_type: 'x', asset_name: 'orders', action: 'edit' }, false)).toBe('Change orders');
    expect(stepTitle({ component_type: 'x', asset_name: 'old', action: 'remove' }, true)).toBe('Remove Old');
  });
});
