import { describe, expect, it } from 'vitest';
import { splitNotes } from './planNotes';

describe('splitNotes', () => {
  it('separates assumptions to confirm from FYIs and other notes, dropping the prefixes', () => {
    expect(splitNotes(['Assumption: top 10% = top decile', 'Note: read profiles.yml', '⚠︎ Issue: x', 'ℹ Auto-repaired 1 issue'])).toEqual({
      confirm: ['top 10% = top decile'],
      fyi: ['read profiles.yml'],
      other: ['⚠︎ Issue: x', 'ℹ Auto-repaired 1 issue'],
    });
  });
});
