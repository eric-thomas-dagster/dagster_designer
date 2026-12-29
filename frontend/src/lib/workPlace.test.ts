import { describe, expect, it } from 'vitest';
import { withFolder } from './claudeStep';
import { filesOf, withFiles } from './programStep';
import { inPlace, placeProblem, repositoryName } from './workPlace';

describe('where an agent works with files', () => {
  it('is a folder or a repository, never both', () => {
    const s: Record<string, any> = { op: 'claude_code', working_directory: 'C:/x', ...inPlace('github') };
    expect([s.working_directory, s.repository]).toEqual([undefined, '']);
    expect({ ...s, ...inPlace('folder') }).toMatchObject({ working_directory: '', repository: undefined, github_resource_key: undefined });
    expect({ ...s, ...withFolder(s, 'none') }).toMatchObject({ repository: undefined, github_resource_key: undefined });
  });

  it('takes the address from the browser', () => {
    expect(['https://github.com/acme/briefs.git', 'github.com/acme/briefs/', ' acme/briefs '].map(repositoryName)).toEqual(['acme/briefs', 'acme/briefs', 'acme/briefs']);
  });

  it('says what is missing', () => {
    const s = { repository: 'acme/briefs' };
    expect(placeProblem({ working_directory: '' }, 'Brief')).toContain('folder');
    expect(placeProblem({ ...s, repository: 'briefs' }, 'Brief')).toContain('GitHub repository');
    expect(placeProblem({ ...s, github_resource_key: '' }, 'Brief')).toContain('connection');
    expect(placeProblem({ ...s, github_token_env_var: '' }, 'Brief')).toContain('token');
    expect([placeProblem(s, 'Brief'), placeProblem({ ...s, github_resource_key: 'github' }, 'Brief')]).toEqual([null, null]);
  });

  it('keeps the repository when what Codex and Vibe may do changes', () => {
    for (const op of ['codex', 'vibe']) {
      const s: Record<string, any> = { op, ...withFiles({ op }, 'read'), ...inPlace('github'), repository: 'acme/briefs' };
      const next: Record<string, any> = { ...s, ...withFiles(s, 'change') };
      expect([filesOf(s), filesOf(next), next.repository, next.working_directory]).toEqual(['read', 'change', 'acme/briefs', undefined]);
    }
  });
});
