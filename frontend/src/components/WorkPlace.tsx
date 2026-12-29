import { useQuery } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { libraryProblem } from '@/lib/agentLookups';
import type { Step } from '@/lib/agentFlow';
import { inPlace, inRepository, REPOSITORY_SINCE, repositoryName } from '@/lib/workPlace';
import { Field, INPUT_CLASS } from './AgentFields';
import { ConnectionField } from './ConnectionField';
import { PathBrowseButton } from './PathField';
import { SavedKeyField } from './SavedKeyField';

type Settings = Record<string, any>;

/** The files an agent works with: a folder on this computer, or a GitHub repository. */
export function WorkPlace({ step, set, changes }: { step: Step; set: (change: Settings) => void; /** It may change them. */ changes: boolean }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const live = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  const github = inRepository(step);
  const { data: old } = useQuery({ queryKey: ['library-problem', projectId, REPOSITORY_SINCE], queryFn: () => libraryProblem(projectId, REPOSITORY_SINCE), enabled: !!projectId && github, staleTime: 60_000 });
  const signIn = step.github_resource_key !== undefined ? 'connection' : step.github_token_env_var !== undefined ? 'token' : 'git';
  return (
    <div className="space-y-2 rounded-md border border-gray-200 p-3">
      <Field label="Where are the files?">
        <select value={github ? 'github' : 'folder'} onChange={(e) => set(inPlace(e.target.value as 'folder' | 'github'))} className={INPUT_CLASS}>
          <option value="folder">In a folder on this computer</option>
          <option value="github">In a GitHub repository</option>
        </select>
      </Field>
      {!github && (
        <div className="flex gap-1.5">
          <input aria-label="Folder it works in" value={step.working_directory ?? ''} onChange={(e) => set({ working_directory: e.target.value })} placeholder="Folder it works in" className={INPUT_CLASS} />
          <PathBrowseButton name="working_directory" kind="directory" value={step.working_directory} onPicked={(working_directory) => set({ working_directory })} />
        </div>
      )}
      {github && (
        <>
          {old && <p role="status" className="rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">{old.message}</p>}
          <Field label="Repository"><input value={step.repository} onChange={(e) => set({ repository: repositoryName(e.target.value) })} placeholder="my-company/briefs" className={INPUT_CLASS} /></Field>
          <Field label="Branch" help="Empty: the main one. A new name makes a new branch.">
            <input value={step.repository_branch ?? ''} onChange={(e) => set({ repository_branch: e.target.value.trim() || undefined })} placeholder="The main one" className={INPUT_CLASS} />
          </Field>
          <Field label="Signing in to GitHub">
            <select value={signIn} onChange={(e) => set({ github_resource_key: e.target.value === 'connection' ? '' : undefined, github_token_env_var: e.target.value === 'token' ? '' : undefined })} className={INPUT_CLASS}>
              <option value="connection">With a connection of this project</option>
              <option value="token">With a token</option>
              <option value="git">As git is signed in on this computer</option>
            </select>
          </Field>
          {signIn === 'connection' && <ConnectionField value={step.github_resource_key ?? ''} wanted={['GitHubResource']} onChange={(github_resource_key) => set({ github_resource_key })} />}
          {signIn === 'token' && <SavedKeyField projectId={projectId} componentType="github" field="github_token" value={step.github_token_env_var ?? ''} onChange={(github_token_env_var) => set({ github_token_env_var })} canPaste={!live} />}
          <p className="text-xs text-gray-500">
            Every run starts with a fresh copy. {changes ? 'What it changes is saved to GitHub when it’s done, and not when it fails. ' : ''}
            {signIn === 'git' ? 'This works on this computer only, not on Dagster+.' : `The token has to be allowed to read${changes ? ' and write' : ''} the contents of this repository. The agent itself never sees it.`}
          </p>
        </>
      )}
    </div>
  );
}
