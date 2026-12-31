import { expect, it } from 'vitest';
import { columnTypeWord } from './columnType';

it('says what a column holds', () => {
  expect(['int64', 'BIGINT', 'float64', 'DECIMAL(10,2)', 'datetime64[ns]', 'TIMESTAMP_NTZ', 'date', 'boolean', 'str', 'VARCHAR(20)', 'object'].map(columnTypeWord))
    .toEqual(['whole number', 'whole number', 'number', 'number', 'date and time', 'date and time', 'date', 'yes or no', 'text', 'text', 'text']);
  expect([columnTypeWord('STRUCT<a INT>'), columnTypeWord(null)]).toEqual([null, null]);
});
