import { describe, expect, it } from 'vitest';
import { shownKinds, stepAbout, stepTitle } from './stepTitle';

describe('stepTitle', () => {
  it('names an agent step by what it does', () => {
    expect(stepTitle('review_replies_draft_replies', 'review_replies')).toBe('Draft replies');
    expect(stepTitle('shop/review_replies_ask_me_first', 'community_review_replies')).toBe('Ask me first');
  });
  it('leaves every other name as it is', () => {
    expect(stepTitle('customer_reviews', 'customer_reviews', false)).toBe('customer_reviews');
    expect(stepTitle('customer_reviews', undefined, false)).toBe('customer_reviews');
    expect(stepTitle('customer_reviews', undefined, true)).toBe('Customer reviews');
    expect(stepTitle('shop/raw_orders', undefined, true)).toBe('Raw orders');
    expect(stepTitle('DIM_CUSTOMER', undefined, true)).toBe('DIM_CUSTOMER');
    expect(stepTitle('review_replies_', 'review_replies', false)).toBe('review_replies_');
  });
});

describe('shownKinds', () => {
  it('says AI, and drops how the step is built', () => {
    expect(shownKinds(['agent', 'llm', 'llm_call'])).toEqual(['agent', 'AI']);
    expect(shownKinds(undefined)).toEqual([]);
    expect(shownKinds(['python', 'snowflake'])).toEqual(['python', 'snowflake']);
    expect(shownKinds(['python', 'snowflake'], true)).toEqual(['snowflake']);
  });
});

it('says what a step nobody described is made from, and keeps what somebody wrote', () => {
  const step = { component_type: 'x.PolarsPipelineComponent', component_attributes: { asset_name: 'totals' }, description: 'Multi-step polars LazyFrame pipeline', deps: ['raw_orders', 'prices'] };
  expect(stepAbout(step, true)).toBe('Made from Raw orders and Prices.');
  expect(stepAbout(step, false)).toBe('Multi-step polars LazyFrame pipeline');
  expect(stepAbout({ ...step, component_attributes: { asset_name: 'totals', description: 'Ours' }, description: 'Ours' }, true)).toBe('Ours');
  expect(stepAbout({ description: 'Python step', deps: ['raw_orders'] }, true)).toBe('Python step');
});

it('leaves the SQL out of what a dbt model is, and says what one without a text is made from', () => {
  const sql = "\n\n#### Raw SQL:\n```sql\n    select 1\n```", model = { kinds: ['dbt', 'duckdb'], component_type: 'dagster_dbt.DbtProjectComponent', deps: ['stg_orders'] };
  expect(stepAbout({ ...model, description: `One row for each order.${sql}` }, true)).toBe('One row for each order.');
  expect(stepAbout({ ...model, description: `dbt model order_totals${sql}` }, true)).toBe('Made from Stg orders.');
  expect(stepAbout({ ...model, deps: [], description: `dbt seed products${sql}` }, true)).toBe('');
});
