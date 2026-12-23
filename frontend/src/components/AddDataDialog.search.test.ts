import { describe, expect, it } from 'vitest';
import { focusMatches, searchScore } from './AddDataDialog';

const c = (id: string, name: string, description = '', tags: string[] = []) => ({ id, name, description, tags }) as any;

describe('Add data search', () => {
  const csv = c('dataframe_from_csv', 'CSV File', 'Read a CSV file into a table.', ['csv', 'file']);
  const sf = c('salesforce_report', 'Salesforce Report', 'Export a Salesforce report as CSV.');
  const drive = c('google_drive_ingestion', 'Google Drive', 'Files from Drive, including CSV and Excel.');

  it('drops description-only matches when a real match exists', () => {
    expect(focusMatches([sf, csv, drive], 'csv').map((x) => x.id)).toEqual(['dataframe_from_csv']);
  });

  it('keeps description matches when nothing matches better', () => {
    expect(focusMatches([sf, drive], 'csv')).toHaveLength(2);
  });

  it('scores a name match above a description match', () => {
    expect(searchScore(csv, 'csv')).toBeGreaterThan(searchScore(sf, 'csv'));
  });
});
