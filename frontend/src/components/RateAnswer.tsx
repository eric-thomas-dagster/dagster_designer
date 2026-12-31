import { createContext, useContext, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi, type AgentRating, type AgentRatings } from '@/services/api';

export function useRatings(projectId: string | undefined) {
  return useQuery({ queryKey: ['agent-ratings', projectId], queryFn: () => agentsApi.ratings(projectId!), enabled: !!projectId, staleTime: 30_000 }).data;
}

/** Set where a rating can't be kept yet: goes to where that is set up. 'checking' until that is known, null where one can. */
export const NoRatings = createContext<(() => void) | 'checking' | null>(null);

const BUTTON = 'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs disabled:opacity-50';

/** Whether a run did its job: yes or no, and for a no what was wrong. A second click takes it back. */
export function RateAnswer({ projectId, runId, asset, version, rating, small }: {
  projectId: string;
  runId: string;
  /** The agent, by the first thing it saves. */
  asset: string;
  version?: string | null;
  rating?: AgentRating | null;
  /** Only the two buttons, for in a table. */
  small?: boolean;
}) {
  const refresh = useQueryClient();
  const setUp = useContext(NoRatings);
  // The receipt store of a deployment has no place for words.
  const live = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  const [note, setNote] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (r: { good: boolean | null; note?: string }) => agentsApi.rate(projectId, { run_id: runId, asset, version, ...r }),
    onSuccess: (_, r) => {
      refresh.setQueryData<AgentRatings>(['agent-ratings', projectId], (all) => {
        const { [runId]: _gone, ...rest } = all?.[asset] ?? {};
        return { ...all, [asset]: r.good === null ? rest : { ...rest, [runId]: { good: r.good, note: r.note ?? '', at: new Date().toISOString() } } };
      });
      void refresh.invalidateQueries({ queryKey: ['knowledge-base-health', projectId] });
      setNote(null);
    },
  });
  // Only your own can be taken back. One somebody gave in Slack stays, and yours comes next to it.
  const mine = rating && !rating.elsewhere ? rating.good : null;
  const give = (good: boolean) => save.mutate({ good: mine === good ? null : good });
  const typed = note ?? rating?.note ?? '';
  if (setUp === 'checking' && !small) return <p className="text-sm text-gray-500">Checking whether its answers can be rated…</p>;
  if (setUp) {
    const was = rating && rating.good !== null && <span className="text-gray-700">{rating.good ? 'Rated good.' : 'Rated not good.'}</span>;
    return small ? <span className="text-xs">{was || <span className="text-gray-500">—</span>}</span>
      : <p className="text-sm text-gray-600">{was} Its answers can’t be rated from here yet. <button type="button" onClick={setUp === 'checking' ? undefined : setUp} className="text-primary hover:underline">Set up ratings</button></p>;
  }
  return (
    <div className={small ? 'flex items-center gap-1' : ''} onClick={(e) => e.stopPropagation()}>
      <div role="group" aria-label="Did it do its job?" className="flex items-center gap-1.5">
        {!small && <span className="mr-1 text-sm font-medium text-gray-900">Did it do its job?</span>}
        <button type="button" disabled={save.isPending} aria-pressed={rating?.good === true} aria-label="Yes, good answer" title={rating?.good === true ? (mine === true ? 'You said yes. Click to take it back' : 'Somebody rated it good') : 'Yes, good answer'} onClick={() => give(true)}
          className={`${BUTTON} ${rating?.good === true ? 'border-emerald-600 bg-emerald-50 text-emerald-800' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}><ThumbsUp className="h-3.5 w-3.5" />{!small && ' Yes'}</button>
        <button type="button" disabled={save.isPending} aria-pressed={rating?.good === false} aria-label="No, not good" title={rating?.good === false ? (mine === false ? `You said no${rating.note ? `: ${rating.note}` : ''}. Click to take it back` : 'Somebody rated it not good') : 'No, not good'} onClick={() => give(false)}
          className={`${BUTTON} ${rating?.good === false ? 'border-red-600 bg-red-50 text-red-800' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}><ThumbsDown className="h-3.5 w-3.5" />{!small && ' No'}</button>
      </div>
      {rating?.lost && !save.isPending && (small ? <span title={rating.lost} className="text-xs text-red-700">Not kept</span> : <p role="alert" className="mt-1 text-xs text-red-700">Your rating wasn’t kept. {rating.lost}</p>)}
      {!small && rating?.elsewhere && <p className="mt-1 text-xs text-gray-500">Somebody said this outside Designer, like in Slack. Your answer counts next to it.</p>}
      {!small && !live && rating?.good === false && (
        <form className="mt-2 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate({ good: false, note: typed.trim() }); }}>
          <input value={typed} onChange={(e) => setNote(e.target.value)} disabled={save.isPending} aria-label="What was wrong?" placeholder="What was wrong? (optional)" maxLength={2000} className="min-w-[14rem] flex-1 rounded-md border border-gray-300 px-2.5 py-1.5 text-sm" />
          {typed.trim() !== rating.note && <button type="submit" disabled={save.isPending} className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">Save</button>}
        </form>
      )}
      {save.error && <p role="alert" className="mt-1 text-xs text-red-700">It wasn’t kept. {friendlyError((save.error as any)?.response?.data?.detail ?? (save.error as Error).message).summary}</p>}
    </div>
  );
}
