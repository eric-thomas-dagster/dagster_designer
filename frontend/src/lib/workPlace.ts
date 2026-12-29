/** Where an agent that works with files does so: a folder on this computer, or a GitHub repository it gets a fresh copy of. */
type Settings = Record<string, any>;

/** The first version of the component library that takes a repository. */
export const REPOSITORY_SINCE = '0.10.315';

/** And the first one that can open and merge pull requests. */
export const PULLS_SINCE = '0.10.318';

export const inRepository = (s: Settings) => s.repository !== undefined;
/** Everything about the place, for when it gets no files at all. */
export const NOWHERE: Settings = { working_directory: undefined, repository: undefined, repository_branch: undefined, repository_pull_requests: undefined, github_resource_key: undefined, github_token_env_var: undefined };
export const inPlace = (place: 'folder' | 'github'): Settings => ({ ...NOWHERE, ...(place === 'github' ? { repository: '', github_resource_key: '' } : { working_directory: '' }) });

/** owner/name, also from the address in the browser. */
export const repositoryName = (typed: string) => typed.trim().replace(/^(https?:\/\/)?github\.com\//, '').replace(/(\.git)?\/?$/, '');

/** What still has to be filled in, or null. */
export function placeProblem(s: Settings, name: string): string | null {
  if (!inRepository(s)) return s.working_directory ? null : `Pick the folder "${name}" works in, or a GitHub repository.`;
  if (!/^(https?:\/\/[^/]+\/)?[\w.-]+\/[\w.-]+$/.test(s.repository)) return `Fill in the GitHub repository "${name}" works in, like my-company/briefs.`;
  if (s.github_resource_key === '') return `Pick the GitHub connection "${name}" uses.`;
  if (s.github_token_env_var === '') return `Save the GitHub token for "${name}".`;
  return null;
}
