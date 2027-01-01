// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ReactFlowProvider } from 'reactflow';
import { afterEach, expect, it, vi } from 'vitest';
import { AssetNode } from './AssetNode';

afterEach(cleanup);
const show = (checks: unknown[], more = {}) => render(
  <QueryClientProvider client={new QueryClient()}><ReactFlowProvider>
    <AssetNode {...({ id: 'customers', selected: false, data: { label: 'customers', asset_key: 'customers', last_run_status: 'success', checks, ...more } } as any)} />
  </ReactFlowProvider></QueryClientProvider>);

it('says that a check failed, whatever the map is coloured by, and opens that one', () => {
  const open = vi.fn();
  show([{ name: 'enough_rows', last_status: 'pass' }, { name: 'no_doubles', last_status: 'fail' }], { lens: 'last_run', onPrimitiveClick: open });
  expect(screen.getByRole('img', { name: /1 of 2 checks didn't pass: No doubles/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /1 of 2 didn't pass/ }));
  expect(open).toHaveBeenCalledWith('asset_check', 'no_doubles', 'customers');
});
it('only counts the checks when nothing is wrong', () => {
  show([{ name: 'enough_rows', last_status: 'pass' }, { name: 'never_ran' }]);
  expect(screen.queryByRole('img', { name: /check/ })).toBeNull();
  expect(screen.getByRole('button', { name: '2' })).toBeTruthy();
});
