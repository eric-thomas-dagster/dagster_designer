import { describe, expect, it } from 'vitest';
import { readAnswer } from './agentAnswer';

describe('readAnswer', () => {
  it('keeps writing as it is, also when it starts with a bracket', () => {
    expect(readAnswer('## Hi\nthere')).toEqual({ kind: 'text', text: '## Hi\nthere' });
    expect(readAnswer('[Draft] hello')).toEqual({ kind: 'text', text: '[Draft] hello' });
    expect(readAnswer('')).toEqual({ kind: 'text', text: '' });
  });

  it('shows details as names and values', () => {
    expect(readAnswer('```json\n{"order_number": 12, "tags": ["a", "b"], "urgent": true, "note": null}\n```')).toEqual({
      kind: 'details',
      details: [{ name: 'Order number', value: '12' }, { name: 'Tags', value: 'a, b' }, { name: 'Urgent', value: 'Yes' }, { name: 'Note', value: '' }],
    });
  });

  it('writes a list of records in words, a line for each', () => {
    const a = readAnswer(JSON.stringify({ overall: 'Mostly fine', problems: [
      { title: 'Zips break', products: ['Backpack'], review_count: 4, quotes: [{ review_id: '5170', quote: 'It came apart' }, { review_id: '5169', quote: 'It split' }] },
      { title: 'Runs small', products: [], review_count: 1 },
    ] }));
    expect(a).toEqual({ kind: 'details', details: [
      { name: 'Overall', value: 'Mostly fine' },
      { name: 'Problems', value: '• Zips break · Products: Backpack · Review count: 4 · Quotes: 5170 · Quote: It came apart; 5169 · Quote: It split\n• Runs small · Review count: 1' },
    ] });
  });

  it('pairs each item with what was said about it and by whom', () => {
    const a = readAnswer(JSON.stringify([
      { item: 'Charged twice', selected_specialist: 'billing', router_reasoning: 'x', routing_source: 'y', text: 'We will check.' },
      { id: 7, body: 'Late parcel', selected_specialist: 'orders', text: 'Sorry.' },
      { item: 'Broken', text: '', is_error: true, error: 'Timed out' },
    ]));
    expect(a).toEqual({ kind: 'items', items: [
      { about: 'Charged twice', tag: 'Billing', failed: false, answer: { kind: 'text', text: 'We will check.' } },
      { about: '7 · Late parcel', tag: 'Orders', failed: false, answer: { kind: 'text', text: 'Sorry.' } },
      { about: 'Broken', tag: null, failed: true, answer: { kind: 'text', text: 'Timed out' } },
    ] });
  });
});
