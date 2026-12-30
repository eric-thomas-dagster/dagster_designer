// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const envVarsApi = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock('@/services/api', async (real) => ({ ...(await real<object>()), envVarsApi }));
vi.mock('./DagsterPlusSignIn', () => ({ DagsterPlusSignIn: () => null, useDagsterPlusSession: () => ({ session: null }) }));
import { EnvVarsManager } from './EnvVarsManager';

const v = (key: string, value = '1') => ({ key, value, is_sensitive: false });
beforeEach(() => { vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {}))); envVarsApi.update.mockResolvedValue({}); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('still has what was typed after a look at another page, next to a key that was added there', async () => {
  envVarsApi.get.mockResolvedValue({ variables: [v('HOST', 'old')] });
  const { unmount } = render(<EnvVarsManager projectId="p" />);
  fireEvent.change(await screen.findByDisplayValue('old'), { target: { value: 'new' } });
  unmount();
  envVarsApi.get.mockResolvedValue({ variables: [v('HOST', 'old'), v('TOKEN', 'abc')] });
  render(<EnvVarsManager projectId="p" />);
  expect(screen.getByDisplayValue('new')).toBeTruthy();
  await screen.findByDisplayValue('abc');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(envVarsApi.update).toHaveBeenCalledWith('p', [v('HOST', 'new'), v('TOKEN', 'abc')]));
});
