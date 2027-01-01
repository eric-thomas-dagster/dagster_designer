// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { projectsApi } from '@/services/api';
import { openDbtSteps } from '@/lib/recipeEditor';
import { DbtOnMap } from './DbtOnMap';

vi.mock('@/services/api', () => ({ projectsApi: { dbtModelOfAsset: vi.fn() } }));
vi.mock('@/lib/recipeEditor', () => ({ openDbtSteps: vi.fn() }));
afterEach(cleanup);

const show = (model: object, onOpenFile = vi.fn()) => {
  vi.mocked(projectsApi.dbtModelOfAsset).mockResolvedValue({ model: { dbt_path: 'shop', unique_id: 'model.shop.m', sent_to: null, made_with_steps: false, file: 'shop/models/m.sql', ...model }, steps: {} } as any);
  render(<QueryClientProvider client={new QueryClient()}><DbtOnMap projectId="p" assetKey="m" onOpenFile={onOpenFile} onNewModel={() => {}} onCommit={() => {}} /></QueryClientProvider>);
  return onOpenFile;
};

it('opens a model written by hand as SQL', async () => {
  const open = show({});
  fireEvent.click(await screen.findByText('Open SQL'));
  expect(open).toHaveBeenCalledWith('shop/models/m.sql');
  expect(screen.queryByText('Edit steps')).toBeNull();
});

it('opens a model made with steps as steps, also when it lives in a repository', async () => {
  show({ made_with_steps: true, sent_to: 'github.com/acme/analytics', file: null });
  fireEvent.click(await screen.findByText('Edit steps'));
  expect(openDbtSteps).toHaveBeenCalledWith({ dbtPath: 'shop', model: 'model.shop.m' });
  expect(screen.getByText(/changes go there as a pull request/)).toBeTruthy();
  expect(screen.queryByText('Open SQL')).toBeNull();
  expect(screen.queryByText('Commit')).toBeNull(); // nothing of it is in this project
});
