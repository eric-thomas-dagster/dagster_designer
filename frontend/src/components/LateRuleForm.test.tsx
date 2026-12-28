// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const setLateRule = vi.fn(async () => {});
const step = (key: string) => ({ id: key, node_kind: 'asset', data: { asset_key: key, group_name: 'shop', is_executable: true } });
const project = { id: 'p', graph: { nodes: [step('orders'), step('customers')], edges: [] }, components: [], asset_field_overrides: { customers: { late: { hours: 24 } } } };
vi.mock('@/services/api', async (real) => { const all = await real<any>(); return { ...all, projectsApi: { ...all.projectsApi, setLateRule: (...a: any[]) => (setLateRule as any)(...a) } }; });
vi.mock('@/hooks/useProject', () => ({ useProjectStore: Object.assign((pick: any) => pick({ currentProject: project, loadProject: async () => {} }), { subscribe: () => () => {}, getState: () => ({ currentProject: project }) }) }));
vi.mock('@/lib/pipelines', () => ({ runnableSteps: () => ['orders', 'customers'].map((key) => ({ key, group: 'shop', location: '' })) }));

import { LateRuleForm } from './LateRuleForm';

afterEach(() => { cleanup(); setLateRule.mockClear(); });
const show = (props: any) => { const onDone = vi.fn(); render(<QueryClientProvider client={new QueryClient()}><LateRuleForm onDone={onDone} {...props} /></QueryClientProvider>); return onDone; };

it('needs something picked, then saves days as hours', async () => {
  const done = show({});
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('orders'));
  fireEvent.change(screen.getByLabelText('How many'), { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(done).toHaveBeenCalled());
  expect(setLateRule.mock.calls).toEqual([['p', ['orders'], { hours: 48 }]]);
});

it('says when it takes the place of another rule', () => {
  show({ first: ['orders'] });
  fireEvent.click(screen.getByLabelText('customers'));
  expect(screen.getByText(/has a rule already/)).toBeTruthy();
});

it('choosing days switches to a time of day, and a table that is unticked loses the rule', async () => {
  const done = show({ first: ['customers'], rule: { hours: 24 } });
  fireEvent.change(screen.getByLabelText('Which days'), { target: { value: 'weekdays' } });
  fireEvent.click(screen.getByLabelText('customers'));
  fireEvent.click(screen.getByLabelText('orders'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(done).toHaveBeenCalled());
  expect(setLateRule.mock.calls).toEqual([['p', ['orders'], expect.objectContaining({ by: '09:00', weekdays: true })], ['p', ['customers'], null]]);
});
