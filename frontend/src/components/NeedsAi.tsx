import { useQuery, useQueryClient } from '@tanstack/react-query';
import { friendlyError, errorText } from '@/lib/friendlyError';
import { aiApi } from '@/services/api';
import { AiProgramButtons } from './AiProgramButtons';

/** Whether this went wrong because Designer has no AI to ask. */
export const noAiYet = (e: unknown) => /No LLM API key configured/i.test(errorText(e));

/** What went wrong with asking the AI. When there is none yet, one click turns one on, and `again` does what was asked. */
export function AiProblem({ error, again }: { error: unknown; again?: () => void }) {
  const refresh = useQueryClient();
  const none = noAiYet(error);
  const { data: ai } = useQuery({ queryKey: ['ai-providers'], queryFn: () => aiApi.providers(true), enabled: none, staleTime: 30_000 });
  if (!none) return <p role="alert" className="text-sm text-red-700">{friendlyError(error).summary}</p>;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <span className="mr-auto">This needs an AI, and none is on yet.</span>
      {ai && <AiProgramButtons ai={ai} onChange={(next) => { refresh.setQueryData(['ai-providers'], next); if (next.any_available) again?.(); }} />}
    </div>
  );
}
