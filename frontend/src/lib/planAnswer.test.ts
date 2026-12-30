import { describe, expect, it } from 'vitest';
import { answerIn } from './planAnswer';

describe('answerIn', () => {
  it('is what the AI said when it adds nothing', () => expect(answerIn({ picks: [], summary: ' It tidies names. ' })).toBe('It tidies names.'));
  it('is nothing for a plan, a question back, or an empty reply', () => {
    expect([answerIn({ picks: [1], summary: 'Every day: …' }), answerIn({ picks: [], clarifying_question: {}, summary: 'x' }), answerIn({ picks: [], summary: '' }), answerIn({ picks: [] })]).toEqual([null, null, null, null]);
  });
});
