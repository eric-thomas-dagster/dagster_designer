import { ingestionComponentKey } from './ingestionWizard';

/** Small facts about ingestion components that the schema doesn't carry. */

/** Sources that always load straight into the destination and reject `persist_only`. */
export const FILE_SOURCES = new Set(['s3_ingestion', 'gcs_ingestion', 'adls_ingestion', 'sftp_ingestion']);

/** `dagster_community_components.SftpIngestionComponent` -> `sftp_ingestion`. */
export const componentIdFromType = ingestionComponentKey;
