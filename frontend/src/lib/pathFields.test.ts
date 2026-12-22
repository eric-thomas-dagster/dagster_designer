import { describe, it, expect } from 'vitest';
import { fileFiltersFor, isLocalPath, pathFieldKind } from './pathFields';

describe('pathFieldKind', () => {
  it('uses schema hints first', () => {
    expect(pathFieldKind('source', { type: 'string', format: 'file-path' })).toBe('file');
    expect(pathFieldKind('source', { type: 'string', format: 'path' })).toBe('file');
    expect(pathFieldKind('output', { type: 'string', format: 'directory-path' })).toBe('directory');
    expect(pathFieldKind('where', { type: 'string', 'x-dagster-widget': 'folder' })).toBe('directory');
    expect(pathFieldKind('where', { type: 'string', 'ui:widget': 'file' })).toBe('file');
    // Pydantic Optional[FilePath]: the format sits inside anyOf.
    expect(pathFieldKind('src', { anyOf: [{ type: 'string', format: 'file-path' }, { type: 'null' }] })).toBe('file');
  });

  it('lets a non-path hint override a path-like name', () => {
    expect(pathFieldKind('file_path', { type: 'string', format: 'uri' })).toBeNull();
    expect(pathFieldKind('output_dir', { type: 'string', 'x-dagster-widget': 'env_var' })).toBeNull();
  });

  it('recognises file fields by name', () => {
    for (const name of ['file_path', 'path', 'file', 'filepath', 'input_file', 'csv_path', 'credentials_file', 'private_key_path', 'local_path']) {
      expect(pathFieldKind(name, { type: 'string' })).toBe('file');
    }
  });

  it('recognises folder fields by name', () => {
    for (const name of ['directory', 'output_dir', 'dbt_project_dir', 'data_folder', 'project_path', 'output_dir_path']) {
      expect(pathFieldKind(name, { type: 'string' })).toBe('directory');
    }
  });

  it('skips names that are not file system paths', () => {
    for (const name of [
      'url', 'base_url', 'endpoint_path', 'api_path', 'json_path', 'record_path', 's3_path', 'gcs_path',
      'remote_path', 'bucket_path', 'module_path', 'file_path_env_var', 'project_path_display', 'file_name',
      'file_format', 'xpath', 'table_name', 'description',
    ]) {
      expect(pathFieldKind(name, { type: 'string' })).toBeNull();
    }
  });

  it('skips fields that are not strings', () => {
    expect(pathFieldKind('file_path', { type: 'array' })).toBeNull();
    expect(pathFieldKind('path', { type: 'object' })).toBeNull();
    expect(pathFieldKind('path', { type: 'string', enum: ['a', 'b'] })).toBeNull();
    expect(pathFieldKind('output_dir', { type: 'boolean' })).toBeNull();
  });

  it('still works with no schema or an untyped one', () => {
    expect(pathFieldKind('file_path')).toBe('file');
    expect(pathFieldKind('output_dir', {})).toBe('directory');
    expect(pathFieldKind('file_path', { type: ['string', 'null'] })).toBe('file');
  });
});

describe('fileFiltersFor', () => {
  it('prefers an explicit extension list', () => {
    expect(fileFiltersFor('file_path', { 'x-dagster-file-extensions': ['.csv', 'tsv'] })).toEqual([
      { name: 'CSV, TSV', extensions: ['csv', 'tsv'] },
      { name: 'All files', extensions: ['*'] },
    ]);
  });

  it('reads formats from the name and description', () => {
    expect(fileFiltersFor('csv_path')?.[0]).toEqual({ name: 'CSV', extensions: ['csv'] });
    expect(fileFiltersFor('file_path', { description: 'Path to the Parquet file' })?.[0].extensions).toEqual(['parquet']);
    expect(fileFiltersFor('file_path', { description: 'An Excel workbook' })?.[0].extensions).toEqual(['xlsx', 'xls']);
    expect(fileFiltersFor('credentials_file', { description: 'Service account JSON key' })?.[0].extensions).toEqual(['json']);
  });

  it('keeps JSON Lines without also listing JSON', () => {
    const names = fileFiltersFor('path', { description: 'A JSONL file' })?.map((f) => f.name);
    expect(names).toEqual(['JSON Lines', 'All files']);
  });

  it('always ends with All files, and is undefined when nothing is known', () => {
    const filters = fileFiltersFor('file_path', { description: 'CSV or JSON input' });
    expect(filters?.map((f) => f.name)).toEqual(['CSV', 'JSON', 'All files']);
    expect(fileFiltersFor('file_path', { description: 'The input' })).toBeUndefined();
  });
});

describe('isLocalPath', () => {
  it('flags paths on this computer', () => {
    for (const v of [
      'C:\\Users\\ana\\Downloads\\sales.csv',
      'c:/data/sales.csv',
      'D:',
      '\\\\fileserver\\share\\sales.csv',
      '/Users/ana/Desktop/sales.csv',
      '/home/ana/sales.csv',
      '/Volumes/USB/sales.csv',
      '/mnt/c/data/sales.csv',
      '/tmp/x.csv',
      '~/data/sales.csv',
      'file:///C:/data/sales.csv',
      '%USERPROFILE%\\sales.csv',
      '  "C:\\quoted\\sales.csv"  ',
    ]) {
      expect(isLocalPath(v), v).toBe(true);
    }
  });

  it('does not flag cloud storage or web URLs', () => {
    for (const v of [
      's3://bucket/sales.csv',
      'gs://bucket/sales.csv',
      'gcs://bucket/sales.csv',
      'abfss://container@account.dfs.core.windows.net/sales.csv',
      'az://container/sales.csv',
      'https://drive.google.com/file/d/abc/view',
      'http://example.com/sales.csv',
    ]) {
      expect(isLocalPath(v), v).toBe(false);
    }
  });

  it('does not flag project-relative paths, templates or empty values', () => {
    for (const v of ['data/sales.csv', './sales.csv', 'sales.csv', '/opt/dagster/app/data.csv', '{{ env.DATA_DIR }}/x.csv', '${DATA_DIR}/x.csv', '', '   ', undefined, null, 42]) {
      expect(isLocalPath(v), String(v)).toBe(false);
    }
  });
});
