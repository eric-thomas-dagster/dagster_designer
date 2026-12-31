import { describe, it, expect } from 'vitest';
import {
  groupFields, isEnvVarNameField, isSecretValueField, envVarCounterpart, suggestEnvName, sanitizeAssetName, typingAssetName,
  defaultAssetName, assembleDestinationUrl, buildAttributes, referencedEnvVars, missingRequired, partitionProblem,
  NO_PARTITIONS, type ComponentSchemaShape, type WizardState,
} from './ingestionWizardFlow';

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

  it('keeps a trailing underscore while typing, so a name can be typed one key at a time', () => {
    let typed = '';
    for (const ch of 'partner_invoices') typed = typingAssetName(typed + ch);
    expect(typed).toBe('partner_invoices');
    expect(typingAssetName('My Name')).toBe('my_name');
    expect(typingAssetName('9lives')).toBe('_9lives');
    expect(sanitizeAssetName('partner_invoices_')).toBe('partner_invoices');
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
    expect(missingRequired(schema, { asset_name: 'a' })).toEqual(['Admin API Key Env Var']);
  });
  it('flags incomplete partitions', () => {
    expect(partitionProblem(NO_PARTITIONS)).toBeNull();
    expect(partitionProblem({ ...NO_PARTITIONS, type: 'daily' })).toMatch(/start date/);
    expect(partitionProblem({ ...NO_PARTITIONS, type: 'daily', start: '2025-01-01' })).toBeNull();
    expect(partitionProblem({ ...NO_PARTITIONS, type: 'static' })).toMatch(/at least one/);
  });
});

import { componentIdFromType } from './ingestionSources';
import { nothingToRead, isVisible, isRequired, missingRequiredNames, splitConnectFields } from './ingestionWizardFlow';

// SFTP's schema as shipped in dagster-community-components 0.10.202: the rules live in schema.json.
const sftp: ComponentSchemaShape = {
  required: ['asset_name', 'remote_path', 'table_name'],
  properties: {
    asset_name: { type: 'string' },
    host: { type: 'string', 'x-dagster-required-unless': ['resource_key'] },
    port: { type: 'integer', default: 22 },
    username_env_var: { type: 'string', label: 'Username variable', 'x-dagster-required-unless': ['resource_key'] },
    password_env_var: { type: 'string', 'x-dagster-required-unless': ['private_key_env_var', 'resource_key'] },
    private_key_env_var: { type: 'string', 'x-dagster-required-unless': ['password_env_var', 'resource_key'] },
    resource_key: { type: 'string', label: 'Saved connection', 'x-dagster-resource-type': ['SFTPResource'] },
    known_hosts_path: { type: 'string' },
    remote_path: { type: 'string', label: 'Folder' },
    file_pattern: { type: 'string', default: '*' },
    table_name: { type: 'string' },
    dedup_mode: { type: 'string', required: true, enum: ['skip_if_loaded', 'replace_file', 'none'] },
    on_success: { type: 'string', enum: ['leave', 'archive', 'delete'], default: 'leave' },
    archive_path: { type: 'string', required: true, 'x-dagster-visible-when': { field: 'on_success', values: ['archive'] } },
    on_failure: { type: 'string', enum: ['leave', 'quarantine'], default: 'leave' },
    quarantine_path: { type: 'string', required: true, 'x-dagster-visible-when': { field: 'on_failure', values: ['quarantine'] } },
    minimum_interval_seconds: { type: 'integer', default: 300 },
  },
};

describe('componentIdFromType', () => {
  it('maps a component type to its id', () => {
    expect(componentIdFromType('dagster_community_components.SftpIngestionComponent')).toBe('sftp_ingestion');
    expect(componentIdFromType('dagster_community_components.S3IngestionComponent')).toBe('s3_ingestion');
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
  it('asks for the file up front, even when it could come from another step', () => {
    const excel = { required: ['asset_name'], properties: { file_path: { type: 'string' }, sheet_name: { type: 'string' }, upstream_asset_key: { type: 'string' } } } as ComponentSchemaShape;
    expect(splitConnectFields(excel, none, ['file_path', 'sheet_name', 'upstream_asset_key'])).toEqual({ primary: ['file_path'], optional: ['sheet_name', 'upstream_asset_key'] });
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

import { projectResources, compatibleResources, fieldsReplacedBy } from './ingestionWizardFlow';

describe('saved connections', () => {
  const comps = [
    { component_type: 'dagster_community_components.SFTPResourceComponent', attributes: { resource_key: 'partner_sftp' } },
    { component_type: 'dagster_community_components.S3BucketResourceComponent', attributes: { resource_key: 'raw_bucket' } },
    { component_type: 'dagster_community_components.SftpIngestionComponent', attributes: { asset_name: 'x' } },
    { component_type: 'dagster_community_components.SFTPResourceComponent', attributes: { resource_key: 'partner_sftp' } },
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

import { newSecret, secretToConfig, envTemplateName } from './ingestionWizardFlow';

describe('secret fields: variable or value', () => {
  const sf: ComponentSchemaShape = {
    required: ['asset_name'],
    properties: {
      asset_name: { type: 'string' }, username: { type: 'string', 'x-dagster-required-unless': ['resource_key'] },
      password: { type: 'string', 'ui:widget': 'password', 'x-dagster-required-unless': ['resource_key'] },
      security_token: { type: 'string', 'ui:widget': 'password', 'x-dagster-required-unless': ['resource_key'] },
      resource_key: { type: 'string', 'x-dagster-required-unless': ['username', 'password', 'security_token'] },
    },
  };
  it('suggests a variable name and defaults to the variable choice', () => {
    expect(newSecret('password', 'salesforce_ingestion')).toMatchObject({ mode: 'env', envName: 'SALESFORCE_PASSWORD' });
    expect(newSecret('security_token', 'salesforce_ingestion').envName).toBe('SALESFORCE_SECURITY_TOKEN');
  });
  it('writes a variable as a template and a typed value as text', () => {
    expect(secretToConfig({ ...newSecret('password', 'salesforce_ingestion') })).toBe('{{ env.SALESFORCE_PASSWORD }}');
    expect(secretToConfig({ ...newSecret('password', 's'), mode: 'value', value: 'hunter2' })).toBe('hunter2');
    expect(secretToConfig({ ...newSecret('password', 's'), envName: '' })).toBeUndefined();
    expect(envTemplateName('{{ env.X_1 }}')).toBe('X_1');
    expect(envTemplateName('plain')).toBeNull();
  });
  it('builds attributes from secrets, lists their variables, and flags an empty one as missing', () => {
    const v = { username: 'me@x.com', password: newSecret('password', 'salesforce_ingestion'), security_token: { ...newSecret('security_token', 'salesforce_ingestion'), mode: 'value' as const, value: 'tok' } };
    const a = buildAttributes(sf, { ...base(), assetName: 'sf', values: v });
    expect(a).toMatchObject({ username: 'me@x.com', password: '{{ env.SALESFORCE_PASSWORD }}', security_token: 'tok' });
    expect(referencedEnvVars(sf, a)).toEqual(['SALESFORCE_PASSWORD']);
    const empty = buildAttributes(sf, { ...base(), assetName: 'sf', values: { username: 'u', password: { ...newSecret('password', 's'), envName: '' } } });
    expect(missingRequiredNames(sf, empty)).toEqual(['password', 'security_token']);
  });
  it('a saved connection replaces the credentials', () => {
    const a = buildAttributes(sf, { ...base(), assetName: 'sf', values: { resource_key: 'sf_conn', username: 'u', password: newSecret('password', 'salesforce_ingestion') } });
    expect(a.password).toBeUndefined();
    expect(missingRequiredNames(sf, a)).toEqual([]);
  });
});

import { applyPrefill } from './ingestionWizardFlow';

describe('applyPrefill', () => {
  const schema = {
    properties: {
      destination: { type: 'string', enum: ['snowflake', 'duckdb'] },
      dataset_name: { type: 'string' },
      resources: { type: 'string' },
      api_key: { type: 'string' },
      api_key_env_var: { type: 'string' },
    },
  } as any;
  const base: WizardState = {
    assetName: 'stripe',
    values: {},
    destination: { kind: '', credentialMode: 'env', envName: '', fieldValues: {}, datasetName: '', bucketUrl: '', athenaQueryResultBucket: '', persistOnly: false },
    partitions: NO_PARTITIONS,
  };

  it('returns the base when there is no prefill', () => {
    expect(applyPrefill(schema, base, null)).toBe(base);
  });

  it('fills name, destination, dataset and plain fields; ignores unknown fields', () => {
    const out = applyPrefill(schema, base, {
      assetName: 'Stripe Invoices',
      attributes: { destination: 'snowflake', dataset_name: 'billing', resources: 'invoices', nope: 1 },
    });
    expect(out.assetName).toBe('stripe_invoices');
    expect(out.destination.kind).toBe('snowflake');
    expect(out.destination.datasetName).toBe('billing');
    expect(out.values).toEqual({ resources: 'invoices' });
  });

  it('never fills a raw credential, but keeps an env template as an env-var choice', () => {
    const raw = applyPrefill(schema, base, { attributes: { api_key: 'sk_live_1' } });
    expect(raw.values.api_key).toBeUndefined();
    const tpl = applyPrefill({ properties: { api_key: { type: 'string' } } } as any, base, { attributes: { api_key: '{{ env.STRIPE_KEY }}' } });
    expect(tpl.values.api_key).toMatchObject({ mode: 'env', envName: 'STRIPE_KEY' });
  });

  it('ignores a destination the wizard does not know', () => {
    expect(applyPrefill(schema, base, { attributes: { destination: 'oracle' } }).destination.kind).toBe('');
  });
});

describe('saving to files', () => {
  const props = { destination: { type: 'string' }, bucket_url: { type: 'string' }, destination_file_format: { type: 'string' } };
  const state = (fileType?: string): WizardState => ({
    assetName: 'accounts', values: {}, partitions: NO_PARTITIONS,
    destination: { kind: 'filesystem', credentialMode: 'env', envName: '', fieldValues: {}, datasetName: '', bucketUrl: ' C:/Reports ', fileType, athenaQueryResultBucket: '', persistOnly: false },
  });

  it('writes CSV unless told otherwise', () => {
    expect(buildAttributes({ properties: props } as any, state())).toMatchObject({ destination: 'filesystem', bucket_url: 'C:/Reports', destination_file_format: 'csv' });
    expect(buildAttributes({ properties: props } as any, state('jsonl')).destination_file_format).toBe('jsonl');
  });

  it('leaves the choice out for a library version without it', () => {
    const { destination_file_format: _, ...older } = props;
    expect(buildAttributes({ properties: older } as any, state())).not.toHaveProperty('destination_file_format');
  });
});

it('asks for the username, not the saved connection, when either would do', () => {
  const schema = { properties: {
    username: { type: 'string', 'x-dagster-required-unless': ['resource_key'] },
    resource_key: { type: 'string', 'x-dagster-required-unless': ['username'] },
  } } as any;
  expect(missingRequired(schema, {})).toEqual(['Username']);
  expect(missingRequired(schema, { resource_key: 'sf' })).toEqual([]);
});

describe('a file that can be anywhere', () => {
  const props = {
    file_path: { type: 'string', description: 'Path to the file' },
    from_upstream: { type: 'object' },
    azure_account_name_env_var: { type: 'string', description: 'Only used when file_path is an abfs://.../abfss://... URI.' },
    http_auth_token_env_var: { type: 'string', description: "Required for http_auth_type='bearer'." },
    api_key_env_var: { type: 'string', description: 'Holds the API key.' },
  };
  const upFront = (attrs: Record<string, unknown>) => splitConnectFields({ properties: props }, attrs, Object.keys(props)).primary;
  it('asks for a sign-in only when the address needs it', () => {
    expect(upFront({ file_path: '/Users/ana/sales.csv' })).toEqual(['file_path', 'api_key_env_var']);
    expect(upFront({ file_path: 'abfss://box@acct/sales.csv' })).toContain('azure_account_name_env_var');
    expect(upFront({ http_auth_token_env_var: 'TOKEN' })).toContain('http_auth_token_env_var');
  });
  it('asks for the file unless another step gives it', () => {
    expect(nothingToRead(props, {})).toBe('Choose the file.');
    expect(nothingToRead(props, { file_path: 'a.csv' })).toBeNull();
    expect(nothingToRead(props, { from_upstream: { asset: 'x' } })).toBeNull();
    expect(nothingToRead({ file_path: props.file_path }, {})).toBeNull();
  });
});
