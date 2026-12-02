/** Small facts about ingestion components that the schema doesn't carry. */

/** Sources that always load straight into the destination and reject `persist_only`. */
export const FILE_SOURCES = new Set(['s3_ingestion', 'gcs_ingestion', 'adls_ingestion', 'sftp_ingestion']);

/** `dagster_community_components.SftpIngestionComponent` -> `sftp_ingestion`. */
export function componentIdFromType(componentType: string): string {
  const cls = componentType.slice(componentType.lastIndexOf('.') + 1).replace(/Component$/, '');
  return cls.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase();
}
