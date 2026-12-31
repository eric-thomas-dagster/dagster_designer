import { useQueries } from '@tanstack/react-query';
import { connectionsApi } from '@/services/api';
import { useProjectStore } from './useProject';

/** Slack's own id of a channel, such as C0123ABCDEF: what a message there comes with, and no use to anybody reading it. */
const isId = (channel: unknown): channel is string => typeof channel === 'string' && /^[CG][A-Z0-9]{8,}$/.test(channel);

/** An agent's settings with its Slack channels by name, to show. Never to save: some parts need the id. */
export function useChannelNames<T extends Record<string, any>>(attributes: T): T {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const { source, slack_reply: reply } = attributes;
  const listens = source?.kind === 'slack' && Array.isArray(source.channels) ? source.channels : [];
  const ids = [...listens.map((id: unknown) => ({ id, connection: source.connection })), { id: reply?.channel, connection: reply?.connection }]
    .filter((c): c is { id: string; connection: string } => isId(c.id) && !!c.connection && !!projectId);
  const found = useQueries({
    queries: [...new Map(ids.map((c) => [`${c.connection}/${c.id}`, c])).values()].map(({ id, connection }) => ({
      queryKey: ['lookup', projectId, 'slack_channels', connection, '', id],
      queryFn: () => connectionsApi.values(projectId, { what: 'slack_channels', connection, search: id }),
      staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false,
    })),
  });
  const names = new Map(found.flatMap((q) => q.data?.values ?? []).map((v) => [v.id, v.name]));
  if (!names.size) return attributes;
  const named = (id: any) => names.get(id) ?? id;
  return { ...attributes, ...(listens.length ? { source: { ...source, channels: listens.map(named) } } : {}), ...(reply ? { slack_reply: { ...reply, channel: named(reply.channel) } } : {}) };
}
