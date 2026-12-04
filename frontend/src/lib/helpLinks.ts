// Pure helpers for the Help menu: turning GitHub's release list into what the What's new dialog shows, and building the
// prefilled "new issue" link the feedback dialog opens.

export interface Release {
  version: string;
  date: string | null;
  notes: string;
}

interface GithubRelease {
  tag_name?: string;
  name?: string;
  body?: string | null;
  published_at?: string | null;
  draft?: boolean;
  prerelease?: boolean;
}

/** Versioned releases only (the rolling "latest" tag repeats the newest one), newest first, with build plumbing lines removed. */
export function releaseNotesFor(rows: unknown): Release[] {
  if (!Array.isArray(rows)) return [];
  return (rows as GithubRelease[])
    .filter((r) => r && /^v\d/.test(r.tag_name ?? '') && !r.draft && !r.prerelease)
    .map((r) => ({
      version: (r.tag_name as string).replace(/^v/, ''),
      date: r.published_at ?? null,
      notes: cleanNotes(r.body ?? ''),
    }));
}

/** Drops the "## What's new" heading (the dialog already says it) and the "Built from dagster_designer@sha" footer. */
export function cleanNotes(body: string): string {
  const kept = body
    .split('\n')
    .filter((l) => !/^#{1,3}\s*what'?s new\s*$/i.test(l.trim()) && !/^built from dagster_designer@/i.test(l.trim()));
  return kept.join('\n').trim() || 'No notes for this build.';
}

const LABELS: Record<string, string> = { bug: 'bug', idea: 'enhancement', question: 'question' };

export function buildIssueUrl(
  repo: string,
  f: { kind: 'bug' | 'idea' | 'question'; title: string; text: string; diagnostics: string },
): string {
  const body = `${f.text.trim()}\n\n---\n${f.diagnostics}`.trim();
  const params = new URLSearchParams({ title: f.title.trim() || (f.kind === 'bug' ? 'Bug report' : 'Feedback'), body, labels: LABELS[f.kind] });
  return `${repo}/issues/new?${params.toString()}`;
}
