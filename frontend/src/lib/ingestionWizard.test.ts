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
