import { describe, it, expect } from 'vitest';
import {
  groupFields, isEnvVarNameField, isSecretValueField, envVarCounterpart, suggestEnvName, sanitizeAssetName,
  defaultAssetName, assembleDestinationUrl, buildAttributes, referencedEnvVars, missingRequired, partitionProblem,
  NO_PARTITIONS, type ComponentSchemaShape, type WizardState,
} from './ingestionWizard';

const snowflake = {
  fields: [
    { name: 'account', required: true }, { name: 'username', required: true }, { name: 'password', required: true, widget: 'password' },
    { name: 'database', required: true }, { name: 'warehouse' },
  ],
  template: { base: 'snowflake://{username}:{password}@{account}/{database}', query_params: { warehouse: 'warehouse' } },
};
const schema: ComponentSchemaShape = {
  required: ['asset_name', 'admin_api_key_env_var'],
  properties: {
    asset_name: { type: 'string' },
    admin_api_key_env_var: { type: 'string' },
    report_type: { type: 'string', enum: ['usage', 'cost'], default: 'usage' },
    destination: { type: 'string', 'x-dagster-group': 'destination' },
    dataset_name: { type: 'string' },
    destination_credentials_env_var: { type: 'string' },
    destination_credentials_url: { type: 'string', 'x-dagster-destination-fields': { trigger_field: 'destination', related_env_var_field: 'destination_credentials_env_var', options: { snowflake } } },
    persist_only: { type: 'boolean', default: false },
    partition_type: { type: 'string' }, partition_start: { type: 'string' }, partition_values: { type: 'string' }, dynamic_partition_name: { type: 'string' },
    group_name: { type: 'string', default: 'x' }, owners: { type: 'array' },
    retry_policy_max_retries: { type: 'integer' },
  },
};
const base = (over: Partial<WizardState> = {}): WizardState => ({
  assetName: 'claude_usage', values: {}, partitions: NO_PARTITIONS,
  destination: { kind: '', credentialMode: 'env', envName: '', fieldValues: {}, datasetName: '', bucketUrl: '', athenaQueryResultBucket: '', persistOnly: false },
  ...over,
});

describe('groupFields', () => {
  it('sorts fields onto their steps', () => {
    const g = groupFields(schema);
    expect(g.connect).toEqual(['admin_api_key_env_var', 'report_type']);
    expect(g.destination).toEqual(['destination', 'dataset_name', 'destination_credentials_env_var', 'destination_credentials_url', 'persist_only']);
    expect(g.partitions).toEqual(['partition_type', 'partition_start', 'partition_values', 'dynamic_partition_name']);
    expect(g.assetDetails).toEqual(['group_name', 'owners']);
    expect(g.advanced).toEqual(['retry_policy_max_retries']);
  });
});

describe('credential detection', () => {
  it('recognises env var name fields and secret value fields', () => {
    expect(isEnvVarNameField('admin_api_key_env_var')).toBe(true);
    expect(isEnvVarNameField('api_key')).toBe(false);
    expect(isSecretValueField('api_key')).toBe(true);
    expect(isSecretValueField('client_secret')).toBe(true);
    expect(isSecretValueField('api_key_env_var')).toBe(false);
    expect(isSecretValueField('table_name')).toBe(false);
  });
  it('finds the env var field standing in for a secret', () => {
    expect(envVarCounterpart('api_key', { api_key: {}, api_key_env_var: {} })).toBe('api_key_env_var');
    expect(envVarCounterpart('api_key', { api_key: {} })).toBeNull();
  });
  it('suggests readable variable names', () => {
    expect(suggestEnvName('admin_api_key_env_var', 'anthropic_usage_ingestion')).toBe('ANTHROPIC_ADMIN_API_KEY');
    expect(suggestEnvName('anthropic_api_key_env_var', 'anthropic_usage_ingestion')).toBe('ANTHROPIC_API_KEY');
    expect(suggestEnvName('database_url_env_var', 'postgres_ingestion')).toBe('POSTGRES_DATABASE_URL');
  });
});

describe('names', () => {
  it('sanitizes asset names', () => {
    expect(sanitizeAssetName(' My Claude-Usage! ')).toBe('my_claude_usage');
    expect(sanitizeAssetName('9lives')).toBe('_9lives');
  });
  it('derives a default from the component class', () => {
    expect(defaultAssetName('dagster_community_components.AnthropicUsageIngestionComponent')).toBe('anthropic_usage');
    expect(defaultAssetName('dagster_community_components.S3IngestionComponent')).toBe('s3');
  });
});

describe('assembleDestinationUrl', () => {
  it('fills the template, encodes values and appends only set query params', () => {
    const v = { username: 'me', password: 'p@ss', account: 'xy1', database: 'db' };
    expect(assembleDestinationUrl(snowflake, v)).toBe('snowflake://me:p%40ss@xy1/db');
    expect(assembleDestinationUrl(snowflake, { ...v, warehouse: 'WH' })).toBe('snowflake://me:p%40ss@xy1/db?warehouse=WH');
  });
});

describe('buildAttributes', () => {
  it('writes only what was set and skips defaults', () => {
    const a = buildAttributes(schema, base({ values: { admin_api_key_env_var: 'KEY', report_type: 'usage', group_name: 'x', owners: [] } }));
    expect(a).toEqual({ asset_name: 'claude_usage', admin_api_key_env_var: 'KEY' });
  });
  it('writes a destination by env var', () => {
    const a = buildAttributes(schema, base({ destination: { ...base().destination, kind: 'snowflake', envName: 'SNOW_URL', datasetName: 'raw' } }));
    expect(a).toMatchObject({ destination: 'snowflake', destination_credentials_env_var: 'SNOW_URL', dataset_name: 'raw' });
    expect(a.destination_credentials_url).toBeUndefined();
  });
  it('writes a destination by structured fields', () => {
    const a = buildAttributes(schema, base({ destination: { ...base().destination, kind: 'snowflake', credentialMode: 'fields', fieldValues: { snowflake: { username: 'u', password: 'p', account: 'a', database: 'd' } } } }));
    expect(a.destination_credentials_url).toBe('snowflake://u:p@a/d');
    expect(a.destination_credentials_env_var).toBeUndefined();
  });
  it('writes partitions', () => {
    expect(buildAttributes(schema, base({ partitions: { type: 'daily', start: '2025-01-01', values: '', dynamicName: '' } })))
      .toMatchObject({ partition_type: 'daily', partition_start: '2025-01-01' });
    expect(buildAttributes(schema, base({ partitions: { type: 'static', start: '', values: 'us, eu ,', dynamicName: '' } })).partition_values).toBe('us,eu');
  });
});

describe('validation helpers', () => {
  it('lists referenced env vars and missing required fields', () => {
    expect(referencedEnvVars(schema, { asset_name: 'a', admin_api_key_env_var: 'K', destination_credentials_env_var: 'D', dataset_name: 'raw' })).toEqual(['K', 'D']);
    expect(missingRequired(schema, { asset_name: 'a' })).toEqual(['Admin Api Key Env Var']);
  });
  it('flags incomplete partitions', () => {
    expect(partitionProblem(NO_PARTITIONS)).toBeNull();
    expect(partitionProblem({ ...NO_PARTITIONS, type: 'daily' })).toMatch(/start date/);
    expect(partitionProblem({ ...NO_PARTITIONS, type: 'daily', start: '2025-01-01' })).toBeNull();
    expect(partitionProblem({ ...NO_PARTITIONS, type: 'static' })).toMatch(/at least one/);
  });
});

import { applyOverrides, componentIdFromType } from './ingestionOverrides';
import { isVisible, isRequired, missingRequiredNames, splitConnectFields } from './ingestionWizard';

const sftpRaw: ComponentSchemaShape = {
  required: ['asset_name', 'remote_path', 'table_name'],
  properties: {
    asset_name: { type: 'string' }, host: { type: 'string' }, port: { type: 'integer' },
    username_env_var: { type: 'string' }, password_env_var: { type: 'string' }, private_key_env_var: { type: 'string' },
    resource_key: { type: 'string' }, known_hosts_path: { type: 'string' }, remote_path: { type: 'string' },
    file_pattern: { type: 'string' }, table_name: { type: 'string' },
    dedup_mode: { type: 'string', enum: ['skip_if_loaded', 'replace_file', 'none'] },
    on_success: { type: 'string', enum: ['leave', 'archive', 'delete'] }, archive_path: { type: 'string' },
    on_failure: { type: 'string', enum: ['leave', 'quarantine'] }, quarantine_path: { type: 'string' },
    minimum_interval_seconds: { type: 'integer' },
  },
};
const sftp: ComponentSchemaShape = { ...sftpRaw, properties: applyOverrides('sftp_ingestion', sftpRaw.properties!) };

describe('overrides', () => {
  it('maps a component type to its id and relabels fields', () => {
    expect(componentIdFromType('dagster_community_components.SftpIngestionComponent')).toBe('sftp_ingestion');
    expect(componentIdFromType('dagster_community_components.S3IngestionComponent')).toBe('s3_ingestion');
    expect(sftp.properties!.remote_path.label).toBe('Folder');
    expect(sftp.properties!.username_env_var.label).toBe('Username variable');
    expect(applyOverrides('unknown_ingestion', sftpRaw.properties!)).toBe(sftpRaw.properties);
  });
});

describe('SFTP rules', () => {
  const none = {};
  it('puts connection and credential fields up front and the rest under more options', () => {
    const names = Object.keys(sftp.properties!).filter((n) => n !== 'asset_name');
    const { primary, optional } = splitConnectFields(sftp, none, names);
    expect(primary).toEqual(expect.arrayContaining(['host', 'username_env_var', 'password_env_var', 'private_key_env_var', 'remote_path', 'table_name', 'dedup_mode']));
    expect(optional).toEqual(expect.arrayContaining(['port', 'file_pattern', 'known_hosts_path', 'minimum_interval_seconds']));
    expect(primary).not.toContain('archive_path'); // hidden until "archive" is chosen
  });
  it('requires host and credentials unless a saved connection is chosen', () => {
    expect(isRequired(sftp, none, 'host')).toBe(true);
    expect(isRequired(sftp, { resource_key: 'my_sftp' }, 'host')).toBe(false);
    expect(isRequired(sftp, { private_key_env_var: 'KEY' }, 'password_env_var')).toBe(false);
    expect(isRequired(sftp, none, 'password_env_var')).toBe(true);
  });
  it('shows the archive folder only when archiving', () => {
    expect(isVisible(sftp.properties!, none, 'archive_path')).toBe(false);
    expect(isVisible(sftp.properties!, { on_success: 'archive' }, 'archive_path')).toBe(true);
    expect(missingRequiredNames(sftp, { asset_name: 'x', on_success: 'archive' })).toContain('archive_path');
    expect(missingRequiredNames(sftp, { asset_name: 'x' })).not.toContain('archive_path');
  });
  it('lists exactly what is missing for a bare SFTP setup, and nothing once it is filled in', () => {
    expect(missingRequiredNames(sftp, { asset_name: 'x' })).toEqual(
      ['host', 'username_env_var', 'password_env_var', 'private_key_env_var', 'remote_path', 'table_name', 'dedup_mode'],
    );
    const filled = { asset_name: 'x', host: 'h', username_env_var: 'U', password_env_var: 'P', remote_path: '/in', table_name: 't', dedup_mode: 'none' };
    expect(missingRequiredNames(sftp, filled)).toEqual([]);
  });
  it('drops values of conditional fields that are not showing', () => {
    const a = buildAttributes(sftp, { ...base(), values: { host: 'h', archive_path: '/old', on_success: 'leave' } });
    expect(a.archive_path).toBeUndefined();
    expect(a.host).toBe('h');
  });
});

import { projectResources, compatibleResources, fieldsReplacedBy } from './ingestionWizard';

describe('saved connections', () => {
  const comps = [
    { component_type: 'dagster_community_components.SftpResourceComponent', attributes: { resource_key: 'partner_sftp' } },
    { component_type: 'dagster_community_components.S3BucketResourceComponent', attributes: { resource_key: 'raw_bucket' } },
    { component_type: 'dagster_community_components.SftpIngestionComponent', attributes: { asset_name: 'x' } },
    { component_type: 'dagster_community_components.SftpResourceComponent', attributes: { resource_key: 'partner_sftp' } },
  ];
  it('lists resource components once each and ignores consumers', () => {
    expect(projectResources(comps).map((r) => r.key)).toEqual(['partner_sftp', 'raw_bucket']);
  });
  it('filters by the declared resource type, case-insensitively', () => {
    const rs = projectResources(comps);
    expect(compatibleResources({ 'x-dagster-resource-type': ['SFTPResource'] }, rs).map((r) => r.key)).toEqual(['partner_sftp']);
    expect(compatibleResources({}, rs)).toHaveLength(2);
  });
  it('a chosen connection replaces the host and credential fields and they are not written', () => {
    expect(fieldsReplacedBy(sftp.properties!, 'resource_key').sort()).toEqual(['host', 'password_env_var', 'private_key_env_var', 'username_env_var']);
    const a = buildAttributes(sftp, { ...base(), values: { resource_key: 'partner_sftp', host: 'h', username_env_var: 'U' } });
    expect(a).toMatchObject({ resource_key: 'partner_sftp' });
    expect(a.host).toBeUndefined();
    expect(a.username_env_var).toBeUndefined();
    expect(missingRequiredNames(sftp, { asset_name: 'x', resource_key: 'partner_sftp', remote_path: '/in', table_name: 't', dedup_mode: 'none' })).toEqual([]);
  });
});
