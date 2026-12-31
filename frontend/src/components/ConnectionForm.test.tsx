// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectionForm } from './ConnectionForm';
import { connectionsApi } from '@/services/api';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('takes a key that is on Dagster+ by its name', async () => {
  const key = { name: 'token_env_var', label: 'Token', help: '', type: 'string', required: false, secret: true, long: false, default: null, options: null, more: false, named: true };
  vi.spyOn(connectionsApi, 'form').mockResolvedValue({ fields: [key], values: {} } as any);
  const save = vi.spyOn(connectionsApi, 'save').mockRejectedValue(new Error('stop here'));
  render(<QueryClientProvider client={new QueryClient()}><ConnectionForm projectId="p" componentId="slack_resource" title="Connect Slack" onClose={() => {}} onSaved={() => {}} /></QueryClientProvider>);
  fireEvent.click(await screen.findByText('Already on Dagster+? Use it by its name'));
  fireEvent.change(screen.getByLabelText('Token'), { target: { value: 'SLACK_BOT_TOKEN' } });
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(save.mock.calls[0][1].values).toEqual({ token_env_var: { variable: 'SLACK_BOT_TOKEN' } }));
  fireEvent.click(screen.getByText('Paste the key instead'));
  expect(screen.getByText('Already on Dagster+? Use it by its name')).toBeTruthy();
});
