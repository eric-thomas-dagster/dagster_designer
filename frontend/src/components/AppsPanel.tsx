import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink, Globe, Loader2, Plus } from 'lucide-react';
import { shareAppApi, type ProjectApp } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { ago } from '@/lib/catalog';
import { readable } from '@/lib/shareApp';
import { stepTitle } from '@/lib/stepTitle';
import { PageHeader } from './PageHeader';
import { ShareAppDialog } from './ShareAppDialog';

const HOSTS: Record<string, string> = {
  vercel: 'Vercel', netlify: 'Netlify', cloudflare_pages: 'Cloudflare Pages', github_pages: 'GitHub Pages', aws_lambda: 'AWS', s3: 'Amazon S3', azure_static_web_apps: 'Azure', cloud_run: 'Google Cloud Run', notion: 'Notion',
};

/** Where it stands, and the one thing that comes next. */
function state(a: ProjectApp, onPlus: boolean): string {
  if (a.url && a.published_at) return `Put online ${ago(a.published_at)}`;
  if (a.url) return 'Address set';
  if (a.published_at) return `Published ${ago(a.published_at)}`;
  if (!a.online_key) return 'Not set to go online';
  return onPlus ? `Not online yet: run ${a.online_key}` : 'Not put online from this computer';
}

/** Every page the project makes for people to open: report apps, dashboards, chats and the rest. */
export function AppsPanel({ onOpenAsset }: { onOpenAsset?: (assetKey: string) => void }) {
  const project = useProjectStore((s) => s.currentProject);
  const [table, setTable] = useState<string | null>(null);
  const onPlus = !!project?.is_dagster_plus;
  const { data, isLoading, error } = useQuery({
    queryKey: ['apps', project?.id, project?.components?.length], queryFn: () => shareAppApi.apps(project!.id), enabled: !!project, staleTime: 15_000,
  });
  if (!project) return null;
  const apps = data?.apps ?? [];
  const pages = new Set(apps.flatMap((a) => [a.key, a.online_key ?? '', a.runs ?? '']));
  const tables = onPlus ? [] : (project.graph?.nodes ?? []).filter((n) => n.node_kind === 'asset' && n.data.asset_key && n.data.io_output_type === 'dataframe' && !pages.has(n.data.asset_key))
    .map((n) => String(n.data.asset_key)).sort();

  const pick = tables.length > 0 && (
    <label className="inline-flex items-center gap-2 text-sm font-medium text-gray-800">
      <Plus className="h-4 w-4 text-gray-500" />
      <select aria-label="New app from a table" value="" onChange={(e) => setTable(e.target.value)} className="rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm">
        <option value="">New app from…</option>
        {tables.map((t) => <option key={t} value={t}>{stepTitle(t)}</option>)}
      </select>
    </label>
  );

  return (
    <div className="flex h-full flex-col bg-gray-50">
      <PageHeader title="Apps" about="Pages this project puts online for people to use: report apps, dashboards and chats.">{apps.length > 0 && pick}</PageHeader>
      <div className="flex-1 overflow-y-auto px-8 pb-6">
        {isLoading && <p className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" /> Looking for apps…</p>}
        {error && <p role="alert" className="text-sm text-red-700">The apps couldn't be read. Try again in a moment.</p>}
        {data && !apps.length && (
          <div className="rounded-lg border border-gray-200 bg-white px-6 py-12 text-center">
            <Globe className="mx-auto h-8 w-8 text-gray-400" />
            <h2 className="mt-3 text-base font-semibold text-gray-900">No apps yet</h2>
            <p className="mx-auto mb-4 mt-1 max-w-md text-sm text-gray-600">
              {onPlus ? 'Pages that this deployment puts online show up here.' : 'Turn a table into a page where colleagues choose what they need and download the rows.'}
            </p>
            {pick || (!onPlus && <p className="text-sm text-gray-500">Bring in a table first.</p>)}
          </div>
        )}
        {data && !data.ready && apps.length > 0 && <p className="mb-3 text-sm text-gray-600">Dagster is still starting, so addresses may be missing.</p>}
        {apps.length > 0 && (
          <ul className="divide-y divide-gray-200 border-y border-gray-200">
            {apps.map((a) => (
              <li key={a.key} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={() => onOpenAsset?.(a.key)} className="truncate text-sm font-semibold text-gray-900 hover:underline">{a.title || readable(a.key.split('/').pop()!)}</button>
                    <span className="rounded border border-gray-200 px-1.5 py-0.5 text-xs text-gray-600">{a.kind}</span>
                  </div>
                  <p className="mt-0.5 text-xs text-gray-600">
                    {[a.reads.length ? `From ${a.reads.join(', ')}` : null, a.target ? HOSTS[a.target] ?? a.target : null, a.who].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <span className="text-xs text-gray-600">{state(a, onPlus)}</span>
                {a.url && <a href={a.url} target="_blank" rel="noreferrer" aria-label={`Open ${a.title || a.key}`} className="inline-flex items-center gap-1 rounded-md border border-gray-300 px-2.5 py-1 text-sm text-gray-800 hover:bg-gray-50">Open <ExternalLink className="h-3.5 w-3.5" /></a>}
              </li>
            ))}
          </ul>
        )}
        {!onPlus && apps.some((a) => a.online_key && !a.url) && (
          <p className="mt-4 text-sm text-gray-600">An app goes online from Dagster+. Publish this project there, run its steps, then open that deployment here to see the address.</p>
        )}
      </div>
      {table && <ShareAppDialog open onClose={() => setTable(null)} projectId={project.id} assetKey={table} />}
    </div>
  );
}
