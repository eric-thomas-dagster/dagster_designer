import { useQuery } from '@tanstack/react-query';
import { useClaudeHere } from '@/hooks/useClaudeHere';
import { backupsFor, nameOf } from '@/lib/backupModel';
import { connectionsApi } from '@/services/api';

/** Which AI does the work when the usual one can't. Only those whose key is there are offered. */
export function BackupAI({ projectId, model, value, onChange, claude = false, label = 'If this AI can’t answer, use' }: {
  projectId: string;
  /** The one that usually answers. */
  model: string;
  value: string[];
  onChange: (value: string[]) => void;
  /** Claude Code can do this work. */
  claude?: boolean;
  label?: string;
}) {
  const here = useClaudeHere();
  const { data } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId });
  const offered = backupsFor(model, data?.keys ?? [], claude && here.ready);
  const now = value.join('\n');
  if (!data) return null;
  if (!offered.length && !now) return <p className="text-xs text-gray-500">Save the key of another AI in this project, and it can take over when this one is out of credits or can’t be reached.</p>;
  return (
    <div>
      <label className="block text-xs font-medium text-gray-700">{label}
        <select value={now} onChange={(e) => onChange(e.target.value ? e.target.value.split('\n') : [])} className="w-full mt-1 px-2.5 py-1.5 text-sm font-normal border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500">
          <option value="">Nothing, just stop</option>
          {now && !offered.includes(now) && <option value={now}>{value.map(nameOf).join(', then ')}</option>}
          {offered.map((m) => <option key={m} value={m}>{nameOf(m)}</option>)}
        </select>
      </label>
      {now && <p className="mt-1 text-xs text-gray-500">It takes over when the usual one is out of credits, its key is refused, or it can’t be reached. The result says so when that happens.</p>}
    </div>
  );
}
