import { useQuery } from '@tanstack/react-query';
import { MailWarning } from 'lucide-react';
import { openRun } from '@/lib/runLink';
import { agentsApi, type UnsentMessage } from '@/services/api';

const when = (at: number) => new Date(at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const what = (m: UnsentMessage) => (m.failed + m.sent === 1 ? 'Its last message wasn’t sent.' : `${m.failed} of its last ${m.failed + m.sent} messages weren’t sent.`);

/** An answer that never reached Slack, Teams or an inbox. The run that should have sent it is green, so nothing else says so. */
export function NotSent({ projectId, assets }: { projectId: string; assets: string[] }) {
  const { data } = useQuery({
    queryKey: ['agent-unsent', projectId, assets], queryFn: () => agentsApi.unsent(projectId, assets), enabled: assets.length > 0, staleTime: 30_000,
    refetchInterval: (q) => (q.state.data?.ready === false ? 4_000 : 60_000),
  });
  if (!data?.messages.length) return null;
  return (
    <ul role="alert" className="space-y-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
      {data.messages.map((m) => (
        <li key={m.asset} className="flex gap-2">
          <MailWarning className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden />
          <div className="min-w-0">
            <p><b className="font-medium">{what(m)}</b> {m.asset}, {when(m.at)} <button type="button" onClick={() => openRun(m.run_id)} className="ml-1 underline">See the run</button></p>
            {m.why && <p className="mt-0.5 break-words text-xs">{m.why}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}
