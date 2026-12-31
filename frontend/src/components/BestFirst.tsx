import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { readable } from '@/lib/agentFlow';
import { libraryProblem, RERANK_LIBRARY, rerankerOf, saveTool, type Lookup, type Reranker } from '@/lib/agentLookups';
import { friendlyError } from '@/lib/friendlyError';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { RERANK_KEYS, rerankerName, rerankersFor } from '@/lib/rerankers';
import { connectionsApi } from '@/services/api';
import { KeyFromPlus } from './KeyFromPlus';
import { confirmDialog } from './Notifications';

/** Has an AI read the closest passages of a knowledge base, and put the most useful first, before agents get them. */
export function BestFirst({ projectId, lookup, components, onSaved }: {
  projectId: string; lookup: Lookup; components: Parameters<typeof rerankerOf>[0]; onSaved: () => void;
}) {
  const loadProject = useProjectStore((s) => s.loadProject);
  const update = useUpgradeLibrary(projectId);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { data } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId });
  const now = rerankerOf(components, lookup);
  const offered = rerankersFor(data?.keys ?? []);
  const missing = !!now && !!data && !data.keys.some((k) => k.name === now.key && k.filled_in);

  const choose = async (next: Reranker) => {
    setBusy(true);
    setProblem(null);
    try {
      const old = next && await libraryProblem(projectId, RERANK_LIBRARY);
      if (old) {
        if (!old.canUpdate) throw new Error(old.message);
        if (!(await confirmDialog(`${old.message}\n\nUpdate it now? Your other steps keep working.`, { title: 'Library update needed' }))) return;
        await update.mutateAsync();
      }
      await saveTool(projectId, components, lookup, next);
      await loadProject(projectId, { silent: true });
      onSaved();
    } catch (e: any) {
      setProblem(friendlyError(e?.response?.data?.detail ?? e?.message ?? String(e)).summary);
    } finally {
      setBusy(false);
    }
  };

  if (!data) return null;
  return (
    <div className="mt-3">
      {offered.length || now ? (
        <label className="flex flex-wrap items-center gap-2 text-gray-700">Have an AI put the most useful passages first
          <select aria-label={`Who puts the best of ${readable(lookup.assetName)} first`} disabled={busy} value={now?.model ?? ''} onChange={(e) => { const r = offered.find((x) => x.model === e.target.value); void choose(r ? { model: r.model, key: r.key } : null); }}
            className="rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm disabled:opacity-50">
            <option value="">No, the closest first</option>
            {now && !offered.some((r) => r.model === now.model) && <option value={now.model}>{rerankerName(now)}</option>}
            {offered.map((r) => <option key={r.model} value={r.model}>{r.label}</option>)}
          </select>
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" aria-label="Saving" />}
        </label>
      ) : <p className="text-gray-700">An AI can put the most useful passages first. Save the key of one in this project to use it.</p>}
      <p className="mt-1 text-xs text-gray-500">Helps most when there are many passages, or many that look alike. Each search then asks that AI one more question, so it takes a little longer and costs a little more.</p>
      {missing && <p className="mt-1 text-xs text-amber-700">{now.key} isn’t filled in here, so searches stop until it is.</p>}
      {(missing || !offered.length) && <KeyFromPlus projectId={projectId} names={now ? [now.key] : RERANK_KEYS} sayName />}
      {problem && <p role="alert" className="mt-1 text-red-700">{problem}</p>}
    </div>
  );
}
