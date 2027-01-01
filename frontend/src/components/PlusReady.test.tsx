// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { projectsApi, type PlusFinding } from '@/services/api';
import { PlusReady } from './PlusReady';

const finding = (over: Partial<PlusFinding>): PlusFinding => ({ id: 'a', title: 'The file orders.csv isn’t in your project', text: 'Only here.', step: 'orders', sure: true, fix: 'Copy it into the project', only: null, ...over });
let answer: PlusFinding[] = [];
const show = (way: 'github' | 'here' = 'github') => render(<QueryClientProvider client={new QueryClient()}><PlusReady projectId="p" way={way} onLeave={() => {}} /></QueryClientProvider>);
beforeEach(() => { vi.spyOn(projectsApi, 'readyForPlus').mockImplementation(async () => ({ findings: answer })); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('says when nothing needs this computer', async () => {
  answer = [];
  show();
  expect(await screen.findByText(/nothing in it needs this computer/)).toBeTruthy();
});

it('counts only what fails, and leaves out what matters for another way of publishing', async () => {
  answer = [finding({}), finding({ id: 'b', title: 'shop.duckdb starts over', sure: false, fix: null }), finding({ id: 'c', title: 'big.csv is too big for GitHub', only: 'github' })];
  show('here');
  expect(await screen.findByText('1 thing won’t work on Dagster+ yet')).toBeTruthy();
  expect(screen.getByText('shop.duckdb starts over')).toBeTruthy();
  expect(screen.queryByText('big.csv is too big for GitHub')).toBeNull();
});

it('solves one and checks again', async () => {
  answer = [finding({})];
  const fix = vi.spyOn(projectsApi, 'fixForPlus').mockImplementation(async () => { answer = []; return { step: 'orders', now_at: 'data/orders.csv' }; });
  show();
  fireEvent.click(await screen.findByText('Copy it into the project'));
  await waitFor(() => expect(screen.getByText(/nothing in it needs this computer/)).toBeTruthy());
  expect(fix).toHaveBeenCalledWith('p', 'a');
});

it('moves what it makes to cloud storage', async () => {
  const report = { id: 'report', component_type: 'dagster_community_components.DataframeToExcelComponent', attributes: { asset_name: 'report', file_path: 'report.xlsx' } };
  const old = { id: 'old', component_type: 'dagster_community_components.DataframeToCsvComponent', attributes: { asset_name: 'old', file_path: 's3://shop/out/old.csv', bucket_resource_key: 'store' } };
  useProjectStore.setState({ currentProject: { id: 'p', components: [report, old], graph: { nodes: [], edges: [] } } as any });
  answer = [finding({ id: 'w', kind: 'written', step: 'report', sure: false, fix: null })];
  const keep = vi.spyOn(projectsApi, 'keepOnline').mockImplementation(async () => { answer = []; return { steps: ['report'], added: [] }; });
  show();
  fireEvent.click(await screen.findByText('Keep results in cloud storage…'));
  expect((screen.getByLabelText('Folder in cloud storage') as HTMLInputElement).value).toBe('s3://shop/out');
  fireEvent.click(screen.getByText('Keep them there'));
  await waitFor(() => expect(screen.getByText(/nothing in it needs this computer/)).toBeTruthy());
  expect(keep).toHaveBeenCalledWith('p', { changes: { report: { file_path: 's3://shop/out/report.xlsx', bucket_resource_key: 'store' } }, items: [], needs_version: '0.10.336' });
});

it('copies everything with one click', async () => {
  answer = [finding({}), finding({ id: 'b' }), finding({ id: 'c', fix: null })];
  const fix = vi.spyOn(projectsApi, 'fixAllForPlus').mockImplementation(async () => { answer = answer.filter((f) => !f.fix); return { steps: ['orders', 'bills'] }; });
  show();
  fireEvent.click(await screen.findByText('Copy all 2 into the project'));
  await waitFor(() => expect(screen.getByText('1 thing won’t work on Dagster+ yet')).toBeTruthy());
  expect(fix).toHaveBeenCalledOnce();
});
