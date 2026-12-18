import { describe, it, expect } from 'vitest';
import { isFieldVisible, isScalarMapSchema, labelFor, mapToRows, pruneHiddenFields, rowsToMap } from './fieldVisibility';

describe('isFieldVisible', () => {
  it('is visible with no rule at all', () => {
    expect(isFieldVisible({}, {})).toBe(true);
    expect(isFieldVisible({ type: 'string' }, { destination: 'snowflake' })).toBe(true);
  });

  it('is visible when the trigger field matches one of the listed values', () => {
    const schema = { 'x-dagster-visible-when': { field: 'destination', values: ['filesystem', 'databricks', 'athena'] } };
    expect(isFieldVisible(schema, { destination: 'filesystem' })).toBe(true);
    expect(isFieldVisible(schema, { destination: 'athena' })).toBe(true);
  });

  it('is hidden when the trigger field does not match any listed value', () => {
    const schema = { 'x-dagster-visible-when': { field: 'destination', values: ['filesystem', 'databricks', 'athena'] } };
    expect(isFieldVisible(schema, { destination: 'snowflake' })).toBe(false);
  });

  it('is hidden when the trigger field is unset entirely', () => {
    const schema = { 'x-dagster-visible-when': { field: 'destination', values: ['athena'] } };
    expect(isFieldVisible(schema, {})).toBe(false);
  });

  it('real case: athena_query_result_bucket only visible for destination=athena', () => {
    const schema = { 'x-dagster-visible-when': { field: 'destination', values: ['athena'] } };
    expect(isFieldVisible(schema, { destination: 'athena' })).toBe(true);
    expect(isFieldVisible(schema, { destination: 'databricks' })).toBe(false);
    expect(isFieldVisible(schema, { destination: 'filesystem' })).toBe(false);
  });
});

describe('labelFor', () => {
  it('falls back to the given default with no rule', () => {
    expect(labelFor({}, { destination: 'snowflake' }, 'Bucket Url')).toBe('Bucket Url');
  });

  it('real case: bucket_url labeled differently per destination', () => {
    const schema = {
      'x-dagster-label-by': {
        field: 'destination',
        labels: { filesystem: 'Storage location', databricks: 'Staging bucket', athena: 'Staging bucket' },
      },
    };
    expect(labelFor(schema, { destination: 'filesystem' }, 'Bucket Url')).toBe('Storage location');
    expect(labelFor(schema, { destination: 'databricks' }, 'Bucket Url')).toBe('Staging bucket');
    expect(labelFor(schema, { destination: 'athena' }, 'Bucket Url')).toBe('Staging bucket');
  });

  it('falls back to the default when the trigger value has no matching label', () => {
    const schema = {
      'x-dagster-label-by': { field: 'destination', labels: { athena: 'Staging bucket' } },
    };
    expect(labelFor(schema, { destination: 'snowflake' }, 'Bucket Url')).toBe('Bucket Url');
  });

  it('falls back to the default when the trigger field is unset', () => {
    const schema = {
      'x-dagster-label-by': { field: 'destination', labels: { athena: 'Staging bucket' } },
    };
    expect(labelFor(schema, {}, 'Bucket Url')).toBe('Bucket Url');
  });
});

describe('isFieldVisible: lists, booleans, defaults (static_site_publish)', () => {
  const targetRule = (...values: string[]) => ({ 'x-dagster-visible-when': { field: 'target', values } });

  it('shows a target-specific field only for its targets', () => {
    const bucket = targetRule('s3', 'gcs');
    expect(isFieldVisible(bucket, { target: 's3' })).toBe(true);
    expect(isFieldVisible(bucket, { target: 'gcs' })).toBe(true);
    expect(isFieldVisible(bucket, { target: 'netlify' })).toBe(false);
    expect(isFieldVisible(bucket, {})).toBe(false);
  });

  it('matches boolean trigger values, including ones round-tripped as strings', () => {
    const schema = { 'x-dagster-visible-when': { field: 'create_repo', values: [true] } };
    expect(isFieldVisible(schema, { create_repo: true })).toBe(true);
    expect(isFieldVisible(schema, { create_repo: 'true' })).toBe(true);
    expect(isFieldVisible(schema, { create_repo: false })).toBe(false);
    expect(isFieldVisible(schema, {})).toBe(false);
  });

  it('a list of rules needs all of them', () => {
    const repoVisibility = {
      'x-dagster-visible-when': [
        { field: 'target', values: ['github_pages'] },
        { field: 'create_repo', values: [true] },
      ],
    };
    expect(isFieldVisible(repoVisibility, { target: 'github_pages', create_repo: true })).toBe(true);
    expect(isFieldVisible(repoVisibility, { target: 'github_pages', create_repo: false })).toBe(false);
    expect(isFieldVisible(repoVisibility, { target: 's3', create_repo: true })).toBe(false);
  });

  it("falls back to the trigger's schema default when it is unset", () => {
    const siblings = { site_type: { type: 'string', enum: ['blog', 'directory'], default: 'blog' } };
    const keepPosts = { 'x-dagster-visible-when': { field: 'site_type', values: ['blog'] } };
    expect(isFieldVisible(keepPosts, {}, siblings)).toBe(true);
    expect(isFieldVisible(keepPosts, { site_type: '' }, siblings)).toBe(true);
    expect(isFieldVisible(keepPosts, { site_type: 'directory' }, siblings)).toBe(false);
  });

  it('ignores a malformed rule instead of hiding the field', () => {
    expect(isFieldVisible({ 'x-dagster-visible-when': { field: 'target' } }, {})).toBe(true);
    expect(isFieldVisible({ 'x-dagster-visible-when': 'target' }, {})).toBe(true);
  });
});

describe('pruneHiddenFields', () => {
  const properties = {
    target: { type: 'string', enum: ['s3', 'netlify'] },
    bucket: { type: 'string', 'x-dagster-visible-when': { field: 'target', values: ['s3'] } },
    protection: {
      type: 'object',
      'x-dagster-visible-when': { field: 'target', values: ['netlify'] },
      properties: {
        mode: { type: 'string', enum: ['password', 'signin'] },
        password_env_var: { type: 'string', 'x-dagster-visible-when': { field: 'mode', values: ['password'] } },
        signin: { type: 'object', 'x-dagster-visible-when': { field: 'mode', values: ['signin'] }, properties: {} },
      },
    },
  };

  it("drops the other target's settings and keeps unknown keys", () => {
    const out = pruneHiddenFields(properties, { target: 'netlify', bucket: 'b', asset_name: 'site' });
    expect(out).toEqual({ target: 'netlify', asset_name: 'site' });
  });

  it('drops nested fields hidden by a sibling inside the object', () => {
    const out = pruneHiddenFields(properties, {
      target: 'netlify',
      protection: { mode: 'signin', password_env_var: 'SITE_PASSWORD', signin: { allowed_email_domains: ['example.com'] } },
    });
    expect(out.protection).toEqual({ mode: 'signin', signin: { allowed_email_domains: ['example.com'] } });
  });

  it('drops a whole hidden object', () => {
    const out = pruneHiddenFields(properties, { target: 's3', bucket: 'b', protection: { mode: 'password' } });
    expect(out).toEqual({ target: 's3', bucket: 'b' });
  });
});

describe('key/value maps', () => {
  it('recognizes scalar maps only', () => {
    expect(isScalarMapSchema({ type: 'object', additionalProperties: { type: 'string' } })).toBe(true);
    expect(isScalarMapSchema({ type: 'object' })).toBe(false);
    expect(isScalarMapSchema({ type: 'object', additionalProperties: { type: 'object' } })).toBe(false);
    expect(isScalarMapSchema({ type: 'object', properties: { a: {} }, additionalProperties: { type: 'string' } })).toBe(false);
  });

  it('round-trips rows, skipping blank keys and keeping the last duplicate', () => {
    const map = { DAGSTER_CHAT_API_TOKEN: 'DAGSTER_CHAT_API_TOKEN' };
    expect(rowsToMap(mapToRows(map))).toEqual(map);
    expect(rowsToMap([['A', '1'], ['', 'x'], [' A ', '2']])).toEqual({ A: '2' });
    expect(rowsToMap([['n', '3'], ['m', 'x']], 'integer')).toEqual({ n: 3, m: 'x' });
    expect(rowsToMap([['b', 'true']], 'boolean')).toEqual({ b: true });
    expect(mapToRows(null)).toEqual([]);
  });
});
