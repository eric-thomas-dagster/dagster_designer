// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { promotionApi } from '@/services/api';
import { GitHubSignIn } from './GitHubSignIn';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const signedIn = (source: string) => vi.spyOn(promotionApi, 'githubStatus').mockResolvedValue({ signed_in: true, login: 'ann', source, device_flow_available: true, gh_cli_available: false });

it('says what is left to do after signing in, until it is done', async () => {
  signedIn('github_app');
  const allowed = vi.spyOn(promotionApi, 'githubAllowed').mockResolvedValue({ missing: true, url: 'https://github.com/apps/x' });
  render(<GitHubSignIn />);
  expect((await screen.findByText('Choose which ones on GitHub')).getAttribute('href')).toBe('https://github.com/apps/x');
  allowed.mockResolvedValue({ missing: false, url: '' });
  // Again each time: on a busy computer the first can come before the page listens.
  await waitFor(() => { fireEvent.focus(window); expect(screen.queryByRole('status')).toBeNull(); }, { timeout: 4_000 });
});

it('asks nothing of a sign-in that has no such step', async () => {
  signedIn('gh_cli');
  const allowed = vi.spyOn(promotionApi, 'githubAllowed');
  render(<GitHubSignIn />);
  await screen.findByText('ann');
  expect(allowed).not.toHaveBeenCalled();
});
