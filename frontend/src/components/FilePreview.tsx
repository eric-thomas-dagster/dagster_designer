import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { API_BASE, filesApi } from '@/services/api';

const kindOf = (path: string) => {
  const end = path.split('.').pop()?.toLowerCase() ?? '';
  if (['xlsx', 'xlsm'].includes(end)) return 'sheet';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(end)) return 'picture';
  if (['mp4', 'mov', 'webm', 'm4v'].includes(end)) return 'video';
  if (['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'].includes(end)) return 'sound';
  if (end === 'pdf') return 'pdf';
  return null;
};
/** Whether a file that isn't text can be looked at here. */
export const canPreview = (path: string) => kindOf(path) !== null;

function Sheet({ projectId, path }: { projectId: string; path: string }) {
  const [sheet, setSheet] = useState<string | undefined>();
  const { data, error, isLoading } = useQuery({ queryKey: ['file-preview', projectId, path, sheet], queryFn: () => filesApi.sheet(projectId, path, sheet), retry: false });
  if (isLoading) return <p role="status" className="flex items-center gap-2 p-6 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Opening the spreadsheet…</p>;
  if (error || !data) return <p role="alert" className="p-6 text-sm text-gray-700">{(error as any)?.response?.data?.detail ?? 'This spreadsheet couldn’t be opened.'}</p>;
  const [head, ...rows] = data.rows;
  const left = [data.total_rows > data.rows.length && `the first ${data.rows.length} of ${data.total_rows >= 100_000 ? 'more than 100,000' : data.total_rows.toLocaleString()} rows`, data.more_columns > 0 && `${data.more_columns} more columns aren’t shown`].filter(Boolean).join('; ');
  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      {data.sheets.length > 1 && (
        <div role="tablist" aria-label="Sheets" className="flex flex-shrink-0 gap-1 overflow-x-auto border-b border-gray-200 px-3 py-1.5">
          {data.sheets.map((s) => <button key={s} type="button" role="tab" aria-selected={s === data.sheet} onClick={() => setSheet(s)} className={`whitespace-nowrap rounded px-2.5 py-1 text-xs ${s === data.sheet ? 'bg-primary/10 font-medium text-primary' : 'text-gray-600 hover:bg-gray-100'}`}>{s}</button>)}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {!head ? <p className="p-6 text-sm text-gray-600">This sheet is empty.</p> : (
          <table className="border-separate border-spacing-0 text-xs">
            <thead><tr>
              <th className="sticky top-0 border-b border-r border-gray-200 bg-gray-50 px-2 py-1.5 text-right font-normal text-gray-400">1</th>
              {head.map((c, i) => <th key={i} className="sticky top-0 max-w-xs truncate border-b border-r border-gray-200 bg-gray-50 px-3 py-1.5 text-left font-semibold text-gray-900" title={c}>{c}</th>)}
            </tr></thead>
            <tbody>{rows.map((r, n) => (
              <tr key={n}>
                <td className="border-b border-r border-gray-100 bg-gray-50 px-2 py-1 text-right tabular-nums text-gray-400">{n + 2}</td>
                {r.map((c, i) => <td key={i} className="max-w-xs truncate border-b border-r border-gray-100 px-3 py-1 text-gray-800" title={c}>{c}</td>)}
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      <p className="flex-shrink-0 border-t border-gray-200 px-3 py-1.5 text-xs text-gray-500">To look at only. Change it in a spreadsheet program.{left && ` This is ${left}.`}</p>
    </div>
  );
}

/** A PDF, in the browser's own viewer. */
export function Pdf({ at, name }: { at: string; name?: string }) {
  return <iframe src={at} title={name} className="h-full min-h-[320px] w-full border-0 bg-white" />;
}

/** A file that isn't text, to look at. */
export function FilePreview({ projectId, path }: { projectId: string; path: string }) {
  const kind = kindOf(path);
  const at = `${API_BASE}/assets/${projectId}/local-file?${new URLSearchParams({ path })}`;
  const name = path.split('/').pop();
  if (kind === 'sheet') return <Sheet key={path} projectId={projectId} path={path} />;
  if (kind === 'pdf') return <Pdf key={path} at={at} name={name} />;
  return (
    <div className="flex h-full items-center justify-center overflow-auto bg-gray-50 p-6">
      {kind === 'picture' ? <img src={at} alt={name} className="max-h-full max-w-full object-contain" /> : kind === 'video' ? <video src={at} controls className="max-h-full max-w-full" /> : <audio src={at} controls />}
    </div>
  );
}
