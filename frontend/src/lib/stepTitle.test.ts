import { describe, expect, it } from 'vitest';
import { shownKinds, stepTitle } from './stepTitle';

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
