import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2, Table as TableIcon } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { friendlyError } from '@/lib/friendlyError';
import { assetsApi, type AssetDataPreview } from '@/services/api';
import { BringKeysDialog } from './BringKeysDialog';

const BUTTON = 'inline-flex items-center gap-1.5 rounded bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent disabled:opacity-60';

/** A live step kept no sample, but Dagster knows which table it made: its first rows can be read with a database key copied to the sandbox. Only when asked. */
export function LiveRows({ projectId, table, onRows }: { projectId: string; table: string; onRows: (rows: AssetDataPreview) => void }) {
  const deployment = useProjectStore((s) => s.currentProject?.dagster_plus_deployment) || 'prod';
  const remembered = `liveRows.key.${projectId}`;
  const [key, setKey] = useState(() => localStorage.getItem(remembered) ?? '');
  const [bringing, setBringing] = useState(false);
  const { data: keys, refetch } = useQuery({ queryKey: ['live-rows-keys', projectId], queryFn: () => assetsApi.liveRowsKeys(projectId) });
  const using = keys?.includes(key) ? key : keys?.length === 1 ? keys[0] : '';
  const read = useMutation({
    mutationFn: () => assetsApi.liveRows(projectId, table, using),
    onSuccess: (rows) => { localStorage.setItem(remembered, using); onRows(rows); },
  });
  if (!keys) return null;
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-6 text-center text-xs text-gray-600">
      <TableIcon className="h-6 w-6 text-gray-300" aria-hidden />
      <p>Its last run wrote the table <b className="font-medium text-gray-900">{table}</b>.{!keys.length && ' To see its rows here, copy the key of its database from Dagster+.'}</p>
      {keys.length > 0 ? (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {keys.length > 1 && <select aria-label="Database to read it from" value={using} onChange={(e) => setKey(e.target.value)} className="rounded border border-gray-300 px-2 py-1.5 text-xs">
            <option value="">Which database…</option>{keys.map((k) => <option key={k}>{k}</option>)}
          </select>}
          <button type="button" disabled={!using || read.isPending} onClick={() => read.mutate()} className={BUTTON}>{read.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{read.isPending ? 'Reading…' : 'Show the first 100 rows'}</button>
          <button type="button" onClick={() => setBringing(true)} className="text-gray-600 hover:underline">Copy another key</button>
        </div>
      ) : <button type="button" onClick={() => setBringing(true)} className={BUTTON}>Copy a key</button>}
      {read.error && <p role="alert" className="max-w-xl text-red-700">{friendlyError((read.error as any)?.response?.data?.detail ?? (read.error as Error).message).summary}</p>}
      {bringing && <BringKeysDialog sandbox projectId={projectId} deployments={[deployment]} first={deployment} onClose={() => setBringing(false)} onCopied={() => { setBringing(false); void refetch(); }} />}
    </div>
  );
}
