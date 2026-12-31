import { useQuery } from '@tanstack/react-query';
import { assetsApi } from '@/services/api';
import { parseUpstreamAssetKeys } from '@/lib/upstreamAssetKeys';
import { EmailPreview } from './EmailPreview';

/** The email of a step that exists already, with what it read last time. */
export function StepEmail({ projectId, settings }: { projectId: string; settings: Record<string, any> }) {
  const [from] = parseUpstreamAssetKeys(settings.upstream_asset_key);
  const { data, isLoading } = useQuery({ queryKey: ['email-rows', projectId, from], queryFn: () => assetsApi.previewSaved(projectId, from, 20), enabled: !!from, retry: false, staleTime: 30_000 });
  if (isLoading) return null;
  const rows = (data?.data ?? []) as Record<string, any>[];
  return (
    <details open className="rounded-md border border-gray-200">
      <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium text-gray-700 hover:text-gray-900">How the email looks</summary>
      <div className="p-3"><EmailPreview projectId={projectId} settings={settings} rows={rows.length ? rows : undefined} height={420} /></div>
    </details>
  );
}
