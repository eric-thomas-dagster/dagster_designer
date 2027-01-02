import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Check, Loader2 } from 'lucide-react';
import { assetsApi } from '@/services/api';

export type ReadAs = { delimiter?: string; encoding?: string };
const SEPARATOR: Record<string, string> = { ';': 'semicolons', '\t': 'tabs', '|': 'vertical bars' };

/** Whether a file is on this computer, where its first rows can be read at once. */
export const isLocalFile = (path: unknown): path is string => typeof path === 'string' && /[^\s./\\]/.test(path) && !/:\/\/|[{}*?]/.test(path);

/** The first rows of the file being added, so a wrong file, a typing mistake or one column where there should be five shows before the
 *  step is made. `onReadAs` gets the settings the file needs beyond the usual ones. */
export function FilePeek({ projectId, path, delimiter, encoding, onReadAs }: { projectId: string; path: string; delimiter?: string; encoding?: string; onReadAs: (r: ReadAs) => void }) {
  const [settled, setSettled] = useState(path);
  useEffect(() => { const t = setTimeout(() => setSettled(path), 400); return () => clearTimeout(t); }, [path]);
  const { data, isFetching } = useQuery({
    queryKey: ['file-peek', projectId, settled, delimiter, encoding], queryFn: () => assetsApi.peekFile(projectId, settled, delimiter, encoding),
    enabled: !!projectId && isLocalFile(settled), staleTime: 10_000, retry: false,
    placeholderData: (before, query) => (query?.queryKey[2] === settled ? before : undefined),
  });
  const tell = useRef(onReadAs);
  tell.current = onReadAs;
  useEffect(() => { if (data?.read_as) tell.current(data.read_as); }, [data]);

  if (!isLocalFile(path)) return null;
  if (path !== settled || (isFetching && !data)) return <p className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Looking at the file…</p>;
  if (!data) return null;
  if (data.error) return <p role="alert" className="flex items-start gap-1.5 text-xs text-amber-700"><AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" /><span className="break-words">{data.error}</span></p>;
  if (!data.columns.length) return null;
  const how = [data.read_as?.delimiter && `its columns are separated by ${SEPARATOR[data.read_as.delimiter] ?? data.read_as.delimiter}`, data.read_as?.encoding && 'it was saved with an older Windows or Excel alphabet'].filter(Boolean).join(' and ');
  return (
    <div>
      <p className="mb-1 flex items-start gap-1.5 text-xs text-gray-600">
        <Check className="mt-px h-3.5 w-3.5 shrink-0 text-green-600" />
        <span>{data.rows.length ? `The first ${data.rows.length === 1 ? 'row' : `${data.rows.length} rows`}` : 'It has column names and no rows yet'} · {data.columns.length} {data.columns.length === 1 ? 'column' : 'columns'}{how && `. Designer saw that ${how}, and set that for you.`}</span>
      </p>
      <div className="overflow-x-auto rounded-md border border-gray-200">
        <table className="w-full text-left text-xs">
          <thead className="bg-gray-50 text-gray-700"><tr>{data.columns.map((c) => <th key={c} className="whitespace-nowrap px-2.5 py-1.5 font-medium">{c}</th>)}</tr></thead>
          <tbody className="divide-y divide-gray-100 text-gray-800">
            {data.rows.map((r, i) => <tr key={i}>{data.columns.map((c) => <td key={c} className="max-w-[14rem] truncate px-2.5 py-1">{r[c] === null || r[c] === undefined ? <span className="italic text-gray-400">empty</span> : typeof r[c] === 'object' ? JSON.stringify(r[c]) : String(r[c])}</td>)}</tr>)}
          </tbody>
        </table>
      </div>
    </div>
  );
}
