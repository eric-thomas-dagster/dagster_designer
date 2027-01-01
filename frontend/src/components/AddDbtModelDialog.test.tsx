// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { openDbtSteps } from '@/lib/recipeEditor';
import { AddDbtModelDialog } from './AddDbtModelDialog';

const project = (name: string, more = {}) => ({ name, relative_path: name, model_paths: ['models'], is_git_repo: false, is_remote_git: false, remote_git_url: null, remote_git_relative_path: '', ...more });
vi.mock('@/services/api', () => ({ projectsApi: { listDbtProjects: vi.fn(async () => ({ projects: [project('marketing'), project('shop'), project('analytics', { is_remote_git: true })] })),
  dbtStepStarts: vi.fn(async (_p: string, dbt: string) => [{ unique_id: `model.${dbt}.orders`, name: `${dbt} orders`, kind: 'model' }, { unique_id: 's', name: 'app.raw', kind: 'source' }]),
} }));
vi.mock('@/lib/recipeEditor', () => ({ openDbtSteps: vi.fn() }));
vi.mock('@/hooks/useAiModel', () => ({ useAiModel: () => ({ models: [], model: '', setModel: () => {} }) }));
vi.mock('@monaco-editor/react', () => ({ default: () => null }));
vi.mock('./DbtVisualComposer', () => ({ DbtVisualComposer: ({ dbtRelativePath }: { dbtRelativePath: string }) => <p>Builder for {dbtRelativePath}</p> }));
afterEach(cleanup);

const at = (dbtPath: string, onOpenChange = () => {}) => <AddDbtModelDialog open onOpenChange={onOpenChange} projectId="p" dbtPath={dbtPath} />;

it('builds a model with steps, from a model of the dbt project that is on screen', async () => {
  const close = vi.fn();
  const { rerender } = render(at('shop', close));
  await screen.findByText('shop orders');
  rerender(at('marketing', close));
  await screen.findByText('marketing orders');
  expect(screen.queryByText('Model name')).toBeNull(); // it gets its name when the steps are saved
  const go = screen.getByText('Pick the steps') as HTMLButtonElement;
  expect(go.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Start from'), { target: { value: 'model.marketing.orders' } });
  fireEvent.click(go);
  expect(close).toHaveBeenCalledWith(false);
  expect(openDbtSteps).toHaveBeenCalledWith({ dbtPath: 'marketing', start: 'model.marketing.orders', onSaved: undefined });
});

it('puts tables together with a form', async () => {
  render(at('shop'));
  await screen.findByText('shop orders');
  fireEvent.click(screen.getByText('Combine tables'));
  expect(screen.getByText('Builder for shop')).toBeTruthy();
});

it('offers steps and SQL for a dbt project in a repository of its own', async () => {
  render(at('analytics'));
  await screen.findByText('analytics orders');
  expect(screen.queryByText('Combine tables')).toBeNull();
  fireEvent.click(screen.getByText('SQL'));
  expect(screen.getByText('Send as a pull request')).toBeTruthy();
});
