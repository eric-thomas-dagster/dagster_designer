import { ExternalLink } from 'lucide-react';

/** GitHub's page for a new repository, out of an answer that says the sign-in may not make one itself. */
export const repositoryToMake = (e: any): string | null =>
  e?.response?.status === 428 ? /https:\/\/github\.com\/new\?\S+/.exec(String(e.response.data?.detail ?? ''))?.[0] ?? null : null;

const LINK = 'inline-flex items-center gap-1 font-medium underline';

export function MakeRepository({ url, then }: { url: string; then: string }) {
  return (
    <div role="status" className="space-y-1.5 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
      <p><b>One more step:</b> this GitHub sign-in may not make a new repository, so you make it. It's filled in already: on GitHub, click “Create repository”. Don't add a README, so it stays empty.</p>
      <p><a href={url} target="_blank" rel="noreferrer" className={LINK}><ExternalLink className="h-3 w-3" /> Make “{new URL(url).searchParams.get('name')}” on GitHub</a></p>
      <p>Then come back and click {then} again. If you only allowed some repositories, <a href="https://github.com/apps/dagster-designer/installations/new" target="_blank" rel="noreferrer" className={LINK}>allow this one too</a>.</p>
    </div>
  );
}
