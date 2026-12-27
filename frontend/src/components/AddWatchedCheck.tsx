import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { describeWhen, whenOf } from '@/lib/quickSchedule';
import { watchApi, type WatchCheck, type WatchedDatabase } from '@/services/api';
import { AddCheck, OwnTime } from './AddCheck';
import { notify } from './Notifications';

/** "New monitor" on a table from a watched database: the check joins that table's others. */
export function AddWatchedCheck({ projectId, database, asset, onSaved, onCancel }: {
  projectId: string; database: WatchedDatabase; asset: string; onSaved: () => void; onCancel: () => void;
}) {
  const table = database.tables.find((t) => t.key === asset)!;
  const [cron, setCron] = useState<string | undefined>();
  const { data, error, refetch } = useQuery({
    queryKey: ['watch-look', projectId, asset], retry: false, staleTime: 60_000, refetchOnWindowFocus: false,
    queryFn: async () => (await watchApi.look(projectId, database.connection, [{ schema: table.schema, name: table.name, rows: null }])).tables[0],
  });
  const timezone = database.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const when = whenOf(database.cron ?? '0 7 * * *');
  const said = (error as any)?.response?.data?.detail ?? data?.error;

  const add = async (check: WatchCheck) => {
    await watchApi.add(projectId, { asset, checks: [check], timezone });
    await useProjectStore.getState().loadProject(projectId);
    notify.success(`${table.name}: ${check.text}. ${check.note ?? 'This is so now.'}`);
    onSaved();
  };
  if (error || data?.error) return <p role="alert" className="break-words text-sm text-red-700">{table.name} couldn’t be read{typeof said === 'string' ? `: ${said}` : '.'} <button type="button" onClick={() => refetch()} className="text-primary underline">Try again</button></p>;
  if (!data) return <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Looking at {table.name}…</p>;
  return (
    <AddCheck
      projectId={projectId} connection={database.connection} table={{ ...data, checks: table.checks }} cron={cron} onCancel={onCancel} onAdd={add}
      extra={(
        <div>
          <span className="mb-1 block font-medium">When?</span>
          <OwnTime label="When" rest={`With this table’s other checks: ${describeWhen(when).replace(/^Runs /, '')}`} start={when} timezone={timezone} cron={cron} onChange={setCron} />
        </div>
      )}
    />
  );
}
