// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AddAgentTools } from './AgentTools';

afterEach(cleanup);
const offered = [['github_server', 'GitHub'], ['obscure_server', 'Obscure'], ['mine_server', 'Mine']].map(([id, name]) => ({ id, name, summary: `Use ${name}` }));

it('offers what most people want and what they have, and finds the rest', () => {
  render(<QueryClientProvider client={new QueryClient()}><AddAgentTools project={{ id: 'p' } as any} offered={offered as any} servers={[{ name: 'my_mine', form: 'mine_server' }] as any} onClose={() => {}} onAdded={() => {}} /></QueryClientProvider>);
  screen.getByRole('button', { name: /^GitHub/ });
  screen.getByRole('button', { name: /^Mine/ });
  expect(screen.queryByRole('button', { name: /^Obscure/ })).toBeNull();
  fireEvent.change(screen.getByLabelText('Search tools'), { target: { value: 'obsc' } });
  screen.getByRole('button', { name: /^Obscure/ });
  fireEvent.change(screen.getByLabelText('Search tools'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 more' }));
  screen.getByRole('button', { name: /^Obscure/ });
});
