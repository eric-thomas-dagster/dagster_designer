import { useQuery } from '@tanstack/react-query';
import { AGENT_TEMPLATES, readAgentTemplates, type AgentTemplateFile } from '@/lib/agentStarters';
import api from '@/services/api';

/** The ready-made agents the component library has now. Until they arrive, or without a connection, the ones Designer came with. */
export function useAgentTemplates() {
  const { data } = useQuery({
    queryKey: ['agent-templates'],
    queryFn: async () => readAgentTemplates((await api.get<AgentTemplateFile>('/templates/agents')).data),
    staleTime: 10 * 60_000,
    retry: false,
  });
  return data?.length ? data : AGENT_TEMPLATES;
}
