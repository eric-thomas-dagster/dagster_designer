import { expect, it } from 'vitest';
import { checkKind, checkName } from './checkName';

it('says what a check looks at', () => {
  expect(checkName({ kind: 'dbt_test', label: 'not_null.customer_id', check_kind: 'not_null' })).toBe('No blanks in customer_id');
  expect(checkName({ kind: 'dbt_test', label: 'accepted_values.status', check_kind: 'accepted_values' })).toBe('Only known values in status');
  expect(checkName({ kind: 'dbt_test', label: 'expect_sum.total', check_kind: 'expect_sum' })).toBe('expect_sum.total');
  expect(checkName({ kind: 'dbt_test', label: 'totals_add_up', check_kind: 'singular' })).toBe('Totals add up');
  expect(checkName({ kind: 'asset_check', label: 'column_schema_change' })).toBe('Column schema change');
  expect(checkKind('unique')).toBe('No duplicates');
});
