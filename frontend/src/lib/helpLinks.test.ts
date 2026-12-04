import { describe, expect, it } from 'vitest';
import { buildIssueUrl, cleanNotes, releaseNotesFor } from './helpLinks';

describe('releaseNotesFor', () => {
  it('keeps versioned, published releases and drops "latest"', () => {
    const out = releaseNotesFor([
      { tag_name: 'latest', body: 'x' },
      { tag_name: 'v0.1.55', body: "## What's new\n\n- A thing\n\nBuilt from dagster_designer@abc1234\n", published_at: '2026-01-01T00:00:00Z' },
      { tag_name: 'v0.1.54', body: 'y', prerelease: true },
    ]);
    expect(out).toEqual([{ version: '0.1.55', date: '2026-01-01T00:00:00Z', notes: '- A thing' }]);
  });
  it('tolerates a bad payload', () => {
    expect(releaseNotesFor({ message: 'rate limited' })).toEqual([]);
  });
});

describe('cleanNotes', () => {
  it('has a fallback for an empty body', () => {
    expect(cleanNotes('')).toBe('No notes for this build.');
  });
});

describe('buildIssueUrl', () => {
  it('prefills title, body, diagnostics and label', () => {
    const u = new URL(buildIssueUrl('https://github.com/o/r', { kind: 'bug', title: 'Boom', text: 'it broke', diagnostics: 'OS: x' }));
    expect(u.pathname).toBe('/o/r/issues/new');
    expect(u.searchParams.get('title')).toBe('Boom');
    expect(u.searchParams.get('body')).toContain('it broke');
    expect(u.searchParams.get('body')).toContain('OS: x');
    expect(u.searchParams.get('labels')).toBe('bug');
  });
});
