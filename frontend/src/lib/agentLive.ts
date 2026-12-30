import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { agentsApi, type AgentLive } from '@/services/api';
import { readable } from './agentFlow';
import { howLong } from './agentHistory';

/** Every agent at work in the project now, by its name. Asks more often while something is going on. */
export function useLiveAgents(projectId: string | undefined, deployed = false): Record<string, AgentLive> {
  const cache = useQueryClient();
  const { data } = useQuery({
    queryKey: ['agents-live', projectId], queryFn: async () => Object.fromEntries((await agentsApi.live(projectId!)).agents.map((a) => [a.agent, a])),
    enabled: !!projectId, retry: false, refetchInterval: (q) => (Object.keys(q.state.data ?? {}).length ? (deployed ? 4_000 : 2_000) : deployed ? 20_000 : 6_000),
  });
  // Once one is done, what it saved is there to read.
  const before = useRef<string[]>([]);
  useEffect(() => {
    const now = Object.values(data ?? {}).map((a) => a.run_id);
    if (before.current.some((r) => !now.includes(r))) for (const key of ['agent-last-run', 'deployed-agent-last-run', 'agent-history', 'agent-approvals']) void cache.invalidateQueries({ queryKey: [key, projectId] });
    before.current = now;
  }, [data, cache, projectId]);
  return data ?? {};
}

/** "mcp__shop_tables__run_query" -> "shop tables, run query". */
const toolName = (t: string) => t.replace(/^mcp__/, '').split('__').map((p) => p.replace(/_+/g, ' ').trim()).filter(Boolean).join(', ');

/** What it is doing, in a line: "Checked: 3 lookups so far, last shop tables, run query". `now`: seconds. */
export function doingNow(live: AgentLive, now: number): string {
  const step = live.now ? live.steps[live.now] : undefined;
  if (!live.now || !step) return `Getting ready, ${howLong(Math.max(0, now - live.since))}`;
  const used = step.tools ?? [];
  const looked = used.length ? `, ${used.length} lookup${used.length === 1 ? '' : 's'} so far (last: ${toolName(used[used.length - 1])})` : '';
  return step.waits ? `${readable(live.now)}: waiting for an answer` : `${readable(live.now)}, ${howLong(Math.max(0, now - (step.since ?? live.since)))}${looked}`;
}
