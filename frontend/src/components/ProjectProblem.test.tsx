// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectProblem, type CheckResult } from './ProjectProblem';

const ERROR = `ComponentTreeException: Error while building definitions for contacts_by_city[0]:
├── contacts_clean (loaded)

The above exception was caused by the following exception:
ValueError: step 'count' op #1: op='groupby_city' not supported. Valid: ['cast', 'group_by']

Stack Trace:
  [4 frames hidden]`;
const steps = [{ id: 'contacts_by_city' }, { id: 'comp-1', attributes: { asset_name: 'orders' } }];
const show = (result: CheckResult) => {
  const f = vi.fn();
  render(<ProjectProblem result={result} steps={steps} checking={false} deleting={false} onCheck={f} onOpenStep={f} onDelete={f} onClose={f} />);
};
afterEach(cleanup);

describe('ProjectProblem', () => {
  it('names the one broken step and why, and offers to remove no other', () => {
    show({ valid: false, failing_components: ['contacts_by_city'], details: { stderr: ERROR } });
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('One step stops this project from loading');
    expect(screen.getByText(/^What Dagster says: step 'count' op #1: op='groupby_city' not supported\.$/)).toBeTruthy();
    expect(screen.getAllByText('Remove…')).toHaveLength(1);
    expect(screen.queryByText('orders')).toBeNull();
  });
  it('keeps the other steps folded away when it can’t tell', () => {
    show({ valid: false, failing_components: [], details: { stderr: 'odd' } });
    expect(screen.getByText('orders').closest('details')?.open).toBe(false);
    expect(screen.getByText('odd').closest('details')?.open).toBe(false);
  });
  it('says a short problem without output as it is', () => {
    show({ valid: false, error: 'Validation timed out after 180 seconds', details: null });
    expect(screen.getByText(/timed out/)).toBeTruthy();
  });
});
