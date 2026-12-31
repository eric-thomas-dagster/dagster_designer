import { useQueries, useQuery } from '@tanstack/react-query';
import { searchTools } from '@/lib/agentLookups';
import { onlyLooks, onlyReading, serversOf } from '@/lib/otherAi';
import { changingTools, onlyLooking } from '@/lib/agentTries';
import { agentToolsApi } from '@/services/api';

type Settings = Record<string, any>;

/** These versions of an agent without the tools that change something, so they can be tried several times. `without`: this project's tools
 *  that are left out. `unknown`: connections whose tools couldn't be read. `asking`: still finding out.
 *  `tools`: all of those connections' tools, by whether they only look; null when some couldn't be read. */
export function useOnlyLooking(projectId: string, versions: Settings[], components: Parameters<typeof onlyReading>[1]) {
  const searches = searchTools(components);
  const wanted = [...new Set(versions.flatMap(serversOf))].filter((n) => !searches.includes(n));
  const { data: registered, isError: unlisted } = useQuery({ queryKey: ['agent-tools', projectId], queryFn: () => agentToolsApi.list(projectId), enabled: wanted.length > 0, staleTime: 30_000, retry: 1 });
  // Designer's own ones, such as the one for charts and files, aren't on the list of connections. They are steps like the others.
  const used = !registered ? [] : wanted.flatMap((name) => {
    const step = registered.servers.find((s) => s.name === name)?.step ?? components.find((c) => c.attributes?.mcp_server_resource_key === name)?.id;
    return step ? [{ name, step }] : [];
  });
  const asked = useQueries({ queries: used.map((s) => ({ queryKey: ['server-tools', projectId, s.step], queryFn: () => agentToolsApi.tools(projectId, s.step), staleTime: 5 * 60_000, retry: false })) });
  const asking = wanted.length > 0 && !unlisted && (!registered || asked.some((q) => q.isLoading));
  const offered = Object.fromEntries(used.flatMap((s, i) => (asked[i].data?.tools ? [[s.name, asked[i].data!.tools!]] : [])));
  const read = versions.map((v) => onlyReading(v, components, offered));
  const without = [...new Set(read.flatMap((v) => v.without))];
  const all = Object.values(offered).flat();
  return {
    asking, without, unknown: asking ? [] : wanted.filter((n) => !offered[n]),
    tools: asking || wanted.some((n) => !offered[n]) ? null : { looking: all.filter(onlyLooks).map((t) => t.name), without: all.filter((t) => !onlyLooks(t)).map((t) => t.name) },
    looking: read.map((v) => onlyLooking(v.attributes)),
    risky: without.length > 0 || versions.some((v) => changingTools(v).length > 0),
  };
}
