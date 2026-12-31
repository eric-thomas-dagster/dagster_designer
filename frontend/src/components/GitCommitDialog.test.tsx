// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { projectsApi } from '@/services/api';
import { GitCommitDialog } from './GitCommitDialog';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const show = (ahead: number) => {
  vi.spyOn(projectsApi, 'projectGitStatus').mockResolvedValue({ is_git_repo: true, branch: 'main', ahead, behind: 0, modified: [], untracked: [], staged: [] });
  render(<GitCommitDialog open onOpenChange={() => {}} projectId="p" />);
};

it('sends what was committed before when there is nothing new', async () => {
  const send = vi.spyOn(projectsApi, 'projectGitCommitPush').mockResolvedValue({ success: true, committed_sha: 'a', pushed: true, branch: 'main', pr_url: null } as any);
  show(2);
  expect(await screen.findByText(/2 earlier commits aren’t on GitHub yet/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Push' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith('p', expect.objectContaining({ files: [], push: true })));
});

it('has nothing to do when GitHub has it all', async () => {
  show(0);
  expect(await screen.findByText(/working tree is clean/)).toBeTruthy();
  expect((screen.getByRole('button', { name: /Commit & push/ }) as HTMLButtonElement).disabled).toBe(true);
});
