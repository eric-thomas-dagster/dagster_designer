import { describe, expect, it } from 'vitest';
import { findComponents } from '@/lib/componentGroups';

const c = (id: string, name: string, description = '', tags: string[] = []) => ({ id, name, description, tags });

describe('Add data search', () => {
  const csv = c('dataframe_from_csv', 'CSV File', 'Read a CSV file into a table.', ['csv', 'file']);
  const sf = c('salesforce_report', 'Salesforce Report', 'Export a Salesforce report as CSV.');
  const drive = c('google_drive_ingestion', 'Google Drive', 'Files from Drive, including CSV and Excel.');

  it('drops description-only matches when a real match exists', () => {
    expect(findComponents([sf, csv, drive], 'csv').map((x) => x.id)).toEqual(['dataframe_from_csv']);
  });

  it('keeps description matches when nothing matches better', () => {
    expect(findComponents([sf, drive], 'csv')).toHaveLength(2);
  });
});
