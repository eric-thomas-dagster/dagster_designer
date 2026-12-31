import { describe, expect, it } from 'vitest';
import { withNewer } from './newerSettings';

describe('saving a form after the step changed elsewhere', () => {
  const opened = { query: 'old', limit: 5, note: 'a', tags: ['x'] };
  it('keeps the newer value of what was left alone, and the person’s own changes', () => {
    expect(withNewer({ ...opened, limit: 7 }, opened, { query: 'new', limit: 9, tags: ['x'], fresh: true })).toEqual({ query: 'new', limit: 7, tags: ['x'], fresh: true });
  });
  it('changes nothing when nothing changed elsewhere', () => {
    const sent = { query: 'mine', limit: 5, note: '', tags: ['x'] };
    expect(withNewer(sent, opened, { ...opened })).toEqual(sent);
    expect(withNewer(sent, opened, undefined)).toEqual(sent);
  });
});
