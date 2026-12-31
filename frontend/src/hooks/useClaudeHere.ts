import { useQuery } from '@tanstack/react-query';
import { aiApi } from '@/services/api';
import { isOlder } from '@/lib/agentLookups';
import { CLAUDE_MODEL_SINCE } from '@/lib/claudeCodeModel';
import { useLibraryVersion } from '@/lib/libraryVersion';

/** Whether Claude Code is on this computer, and signed in: then an AI step needs no key. */
export function useClaudeHere(): { found: boolean; ready: boolean } {
  const { data } = useQuery({ queryKey: ['ai-providers'], queryFn: () => aiApi.providers(), staleTime: 30_000 });
  return { found: !!data?.claude_code_installed, ready: !!data?.claude_code_installed && data.claude_code_signed_in === true };
}

/** The same for an agent, which is added to the project's library as it is: an older one can't. */
export function useClaudeModel(projectId?: string): { found: boolean; ready: boolean } {
  const here = useClaudeHere();
  const { data } = useLibraryVersion(projectId);
  const can = !!data?.installed && !isOlder(data.installed, CLAUDE_MODEL_SINCE);
  return { found: here.found && can, ready: here.ready && can };
}
