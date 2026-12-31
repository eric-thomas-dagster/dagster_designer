import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AGENT_TEMPLATES, readAgentTemplates, type AgentTemplateFile } from '@/lib/agentStarters';
import { PIPELINE_TEMPLATES, readPipelineTemplates, type PipelineTemplateFile } from '@/lib/pipelineTemplates';
import api from '@/services/api';

/** The ready-made agents the component library has now. Until they arrive, or without a connection, the ones Designer came with.
 *  One that only Designer has yet is added to them. */
export function useAgentTemplates() {
  const { data } = useQuery({
    queryKey: ['agent-templates'],
    queryFn: async () => readAgentTemplates((await api.get<AgentTemplateFile>('/templates/agents')).data),
    staleTime: 10 * 60_000,
    retry: false,
  });
  return useMemo(() => (data?.length ? [...data, ...AGENT_TEMPLATES.filter((t) => !data.some((d) => d.id === t.id))] : AGENT_TEMPLATES), [data]);
}

/** The same for the templates made of several steps. */
export function usePipelineTemplates() {
  const { data } = useQuery({
    queryKey: ['pipeline-templates'],
    queryFn: async () => readPipelineTemplates((await api.get<PipelineTemplateFile>('/templates/pipelines')).data),
    staleTime: 10 * 60_000,
    retry: false,
  });
  return data?.length ? data : PIPELINE_TEMPLATES;
}
