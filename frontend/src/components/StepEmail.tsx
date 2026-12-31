import { useQuery } from '@tanstack/react-query';
import { assetsApi, projectsApi } from '@/services/api';
import { parseUpstreamAssetKeys } from '@/lib/upstreamAssetKeys';
import { EmailPreview } from './EmailPreview';

/** The email of a step that exists already, with what it read last time. That takes a few seconds the first time, and a made-up message is shown until then. */
export function StepEmail({ projectId, settings }: { projectId: string; settings: Record<string, any> }) {
  const [from] = parseUpstreamAssetKeys(settings.upstream_asset_key);
  const { data: made } = useQuery({ queryKey: ['last-made', projectId], queryFn: () => projectsApi.lastMade(projectId), enabled: !!from, retry: false });
  const at = from && made?.assets?.[from]?.at;
  const { data } = useQuery({
    queryKey: ['email-rows', projectId, from, at], enabled: !!at, retry: false, staleTime: 5 * 60_000,
    queryFn: async () => (await assetsApi.previewSaved(projectId, from, 20)) ?? assetsApi.previewData(projectId, from, { sampleLimit: 20 }),
  });
  const rows = (data?.data ?? []) as Record<string, any>[];
  return (
    <details open className="rounded-md border border-gray-200">
      <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium text-gray-700 hover:text-gray-900">How the email looks</summary>
      <div className="p-3"><EmailPreview projectId={projectId} settings={settings} rows={rows.length ? rows : undefined} height={420} /></div>
    </details>
  );
}
