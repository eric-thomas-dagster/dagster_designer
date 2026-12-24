import { describe, it, expect } from 'vitest';
import { dropSuperseded } from './ingestionCatalog';

const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
const mk = (...list: string[]) => list.map((id) => ({ id }));

describe('dropSuperseded', () => {
  it('hides the older load-only component when the one-stop ingestion exists', () => {
    expect(ids(dropSuperseded(mk('sftp_ingestion', 'sftp_to_database_asset', 's3_ingestion', 's3_to_database_asset'))))
      .toEqual(['sftp_ingestion', 's3_ingestion']);
  });
  it('keeps a *_to_database_asset that has no ingestion sibling', () => {
    expect(ids(dropSuperseded(mk('kafka_to_database_asset', 'sql_to_database_asset', 'hubspot_ingestion'))))
      .toEqual(['kafka_to_database_asset', 'sql_to_database_asset', 'hubspot_ingestion']);
  });
  it('leaves everything else alone', () => {
    expect(ids(dropSuperseded(mk('s3_list_keys_asset', 'gcs_ingestion')))).toEqual(['s3_list_keys_asset', 'gcs_ingestion']);
  });

  it('hides the file-export version where the ingestion can save files too', () => {
    expect(ids(dropSuperseded(mk('salesforce_ingestion', 'salesforce_to_file_asset', 'sql_to_file_asset')))).toEqual(['salesforce_ingestion', 'sql_to_file_asset']);
  });
});
