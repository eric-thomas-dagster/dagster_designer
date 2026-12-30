import { describe, expect, it } from 'vitest';
import { BEST_CLAUDE, claudeFor, claudeName } from './claudeModels';

describe('claude models', () => {
  it('runs a task on the newest of its kind, and never on an older one', () => {
    expect(claudeFor('claude-opus-5-5')).toBe('claude-opus-5-6');
    expect(claudeFor('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-5-6');
    expect(claudeFor('haiku')).toBe('claude-haiku-5-5');
    expect(claudeFor('claude-opus-6')).toBe('claude-opus-6');
    expect(claudeFor('claude-fable-5-2')).toBe('claude-fable-5-2');
    expect([claudeFor(''), claudeFor(null), claudeFor('something else')]).toEqual([BEST_CLAUDE, BEST_CLAUDE, BEST_CLAUDE]);
  });
  it('has a name for each', () => {
    expect(claudeName('claude-opus-5-5')).toBe('Claude Opus 5.5');
    expect(claudeName('claude-haiku-4-5-20251001')).toBe('Claude Haiku 4.5');
    expect(claudeName('claude-opus-4-20250514')).toBe('Claude Opus 4');
    expect(claudeName('opus')).toBe('Opus, the version Claude Code picks');
  });
});
