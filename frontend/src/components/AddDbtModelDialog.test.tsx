// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { AddDbtModelDialog } from './AddDbtModelDialog';

const project = (name: string) => ({ name, relative_path: name, model_paths: ['models'], is_git_repo: false, is_remote_git: false, remote_git_url: null, remote_git_relative_path: '' });
vi.mock('@/services/api', () => ({ projectsApi: { listDbtProjects: vi.fn(async () => ({ projects: [project('marketing'), project('shop')] })) } }));
vi.mock('@/hooks/useAiModel', () => ({ useAiModel: () => ({ models: [], model: '', setModel: () => {} }) }));
vi.mock('@monaco-editor/react', () => ({ default: () => null }));
vi.mock('./DbtVisualComposer', () => ({ DbtVisualComposer: ({ dbtRelativePath }: { dbtRelativePath: string }) => <p>Builder for {dbtRelativePath}</p> }));
afterEach(cleanup);

it('starts without SQL, in the dbt project that is on screen', async () => {
  const at = (dbtPath: string) => <AddDbtModelDialog open onOpenChange={() => {}} projectId="p" dbtPath={dbtPath} />;
  const { rerender } = render(at('shop'));
  await screen.findByText('Builder for shop');
  rerender(at('marketing'));
  await waitFor(() => expect(screen.getByText('Builder for marketing')).toBeTruthy());
});
