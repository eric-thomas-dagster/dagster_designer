/**
 * Field-level corrections for the ingestion sources whose raw schema.json is too loose to build a good form from.
 * The schema says what a field is; this says how it should read and behave: a plain-language label, whether it is
 * required (or required unless something else is set), when it should appear at all, and a sensible default.
 *
 * Applied on top of the schema the backend serves, only to fields the schema actually has.
 */
import type { FieldSchema } from './ingestionWizard';

type Patch = Partial<FieldSchema> & {
  required?: boolean;
  'x-dagster-required-unless'?: string[];
  'x-dagster-visible-when'?: { field: string; values: string[] };
  'x-dagster-resource-type'?: string[];
};

const REPEAT_FILES: Patch = {
  required: true,
  label: 'Repeat files',
  description:
    'What to do when a file was loaded before: "none" loads it again, "skip_if_loaded" skips it, "replace_file" replaces its earlier rows.',
};

const SCHEDULE: Record<string, Patch> = {
  schedule_cron: {
    label: 'Run on a schedule',
    description: 'Cron expression, e.g. 0 6 * * *. Runs on this schedule instead of watching for new files.',
  },
  schedule_timezone: { label: 'Schedule time zone', default: 'UTC' },
  on_missing_file: { label: 'If no new file has arrived', default: 'fail', description: 'For scheduled runs: "fail" the run, or "skip" it quietly, when there is nothing new to load.' },
};

const AFTER_LOADING = (pathField: string): Record<string, Patch> => ({
  on_success: { label: 'After a successful load', default: 'leave' },
  on_failure: { label: 'After a failed load', default: 'leave' },
  [pathField === 'archive_path' ? 'archive_path' : 'archive_prefix']: {
    label: 'Archive folder',
    required: true,
    'x-dagster-visible-when': { field: 'on_success', values: ['archive'] },
  },
  [pathField === 'archive_path' ? 'quarantine_path' : 'quarantine_prefix']: {
    label: 'Quarantine folder',
    required: true,
    'x-dagster-visible-when': { field: 'on_failure', values: ['quarantine'] },
  },
});

const bucketSource = (noun: string, resourceTypes: string[]): Record<string, Patch> => ({
  sensor_name: { required: false, description: 'Name of the monitor sensor. Defaults to <asset name>_monitor.' },
  bucket_name: { label: 'Bucket' },
  prefix: { label: 'Folder', description: `${noun} prefix to watch, e.g. incoming/.` },
  resource_key: { label: 'Saved connection', 'x-dagster-resource-type': resourceTypes },
  ...SCHEDULE,
  minimum_interval_seconds: { default: 300 },
  dedup_mode: REPEAT_FILES,
  ...AFTER_LOADING('archive_prefix'),
});

const OVERRIDES: Record<string, Record<string, Patch>> = {
  sftp_ingestion: {
    sensor_name: { required: false, description: 'Name of the monitor sensor. Defaults to <asset name>_monitor.' },
    host: { 'x-dagster-required-unless': ['resource_key'], description: 'SFTP server name, e.g. sftp.partner.com.' },
    port: { default: 22 },
    username_env_var: {
      label: 'Username variable',
      'x-dagster-required-unless': ['resource_key'],
      description: 'Environment variable holding the SFTP username.',
    },
    password_env_var: {
      label: 'Password variable',
      'x-dagster-required-unless': ['private_key_env_var', 'resource_key'],
      description: 'Environment variable holding the SFTP password. Use this or a key file.',
    },
    private_key_env_var: {
      label: 'Key file variable',
      'x-dagster-required-unless': ['password_env_var', 'resource_key'],
      description: 'Environment variable holding the path to the SSH private key file. Use this or a password.',
    },
    resource_key: { label: 'Saved connection', 'x-dagster-resource-type': ['SFTPResource'] },
    auto_accept_unknown_host_key: { label: 'Trust the server’s host key on first connect', default: false },
    remote_path: { label: 'Folder', description: 'Folder on the server to watch, e.g. /incoming.' },
    file_pattern: { default: '*', description: 'File name or glob pattern to pick up, e.g. orders.csv or *.csv.' },
    minimum_interval_seconds: { default: 300 },
    min_file_age_seconds: { default: 60 },
    ...SCHEDULE,
    dedup_mode: REPEAT_FILES,
    ...AFTER_LOADING('archive_path'),
  },
  s3_ingestion: {
    ...bucketSource('Key', ['S3BucketResource']),
    region_name: { label: 'Region', description: 'AWS region, e.g. us-east-1.' },
  },
  gcs_ingestion: {
    ...bucketSource('Blob name', ['GcsBucketResource', 'GcsObjectResource']),
    credentials_env_var: {
      label: 'Key file variable',
      description: 'Environment variable holding the path to the service account key file. Leave empty to use default credentials.',
    },
  },
  adls_ingestion: {
    ...bucketSource('Directory', ['AdlsResource']),
    storage_account_name: { label: 'Storage account' },
    container_name: { label: 'Container' },
    directory_path: { label: 'Folder', description: 'Directory to watch, e.g. incoming/.' },
    ...AFTER_LOADING('archive_path'),
  },
};

/** Sources that always load straight into the destination and reject `persist_only`. */
export const FILE_SOURCES = new Set(['s3_ingestion', 'gcs_ingestion', 'adls_ingestion', 'sftp_ingestion']);

/** `dagster_community_components.SftpIngestionComponent` -> `sftp_ingestion`. */
export function componentIdFromType(componentType: string): string {
  const cls = componentType.slice(componentType.lastIndexOf('.') + 1).replace(/Component$/, '');
  return cls.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase();
}

export function applyOverrides(componentId: string, props: Record<string, FieldSchema>): Record<string, FieldSchema> {
  const patches = OVERRIDES[componentId];
  if (!patches) return props;
  const out: Record<string, FieldSchema> = {};
  for (const [name, field] of Object.entries(props)) out[name] = patches[name] ? { ...field, ...patches[name] } : field;
  return out;
}
