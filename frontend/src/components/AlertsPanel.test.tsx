// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const alertsApi = vi.hoisted(() => ({ list: vi.fn(), save: vi.fn(), preview: vi.fn().mockResolvedValue({}) }));
const confirmDialog = vi.hoisted(() => vi.fn());
vi.mock('@/services/api', async (real) => ({ ...(await real<object>()), alertsApi }));
vi.mock('./Notifications', () => ({ notify: { success: vi.fn(), error: vi.fn() }, confirmDialog }));
import { useProjectStore } from '@/hooks/useProject';
import { AlertsPanel } from './AlertsPanel';

const policy = { name: 'late', type: 'code_location', enabled: true, notification_service: {} };
const open = async () => {
  render(<AlertsPanel />);
  fireEvent.click(await screen.findByTitle('Edit'));
  fireEvent.click(screen.getByText('Continue'));
  fireEvent.click(screen.getByText('Continue'));
  return screen.getByDisplayValue('late');
};

beforeEach(() => {
  useProjectStore.setState({ currentProject: { id: 'p', graph: { nodes: [], edges: [] }, components: [] } as any });
  alertsApi.list.mockResolvedValue({ policies: [policy], exists: true, path: 'alerts.yaml' });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); alertsApi.preview.mockResolvedValue({}); });

it('stays open when a selection in a field ends outside, and asks before it drops what was typed', async () => {
  const name = await open();
  fireEvent.change(name, { target: { value: 'very late' } });
  const outside = name.closest('.fixed')!;
  fireEvent.mouseDown(name);
  fireEvent.mouseUp(outside);
  fireEvent.click(outside); // what a browser sends for that
  expect(screen.getByDisplayValue('very late')).toBeTruthy();
  confirmDialog.mockResolvedValueOnce(false);
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => expect(confirmDialog).toHaveBeenCalledTimes(1));
  expect(screen.getByDisplayValue('very late')).toBeTruthy();
  confirmDialog.mockResolvedValueOnce(true);
  fireEvent.mouseDown(outside);
  await waitFor(() => expect(screen.queryByDisplayValue('very late')).toBeNull());
});

it('closes on Esc without a question when nothing was changed', async () => {
  await open();
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByDisplayValue('late')).toBeNull());
  expect(confirmDialog).not.toHaveBeenCalled();
});

it('saves once however often the button is pressed', async () => {
  alertsApi.save.mockReturnValue(new Promise(() => {}));
  await open();
  fireEvent.click(screen.getByText('Save policy'));
  fireEvent.click(screen.getByText('Save policy'));
  expect(alertsApi.save).toHaveBeenCalledTimes(1);
});
