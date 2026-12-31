// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const getPartitionInfo = vi.fn();
vi.mock('@/services/api', () => ({ partitionsApi: { getPartitionInfo: (...a: unknown[]) => getPartitionInfo(...a) } }));
vi.mock('@monaco-editor/react', () => ({ default: () => <p>config editor</p> }));
vi.mock('@/hooks/useIsDarkMode', () => ({ useIsDarkMode: () => false }));
import { Launchpad } from './Launchpad';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const KEYS = ['daily_summary'];
const daily = { type: 'DailyPartitionsDefinition', partition_keys: ['2026-12-26', '2026-12-27', '2026-12-28'], partition_count: 3 };
const regions = { type: 'StaticPartitionsDefinition', partition_keys: ['north', 'south'], partition_count: 2 };
const CONFIG = {};
const show = (def: unknown) => {
  getPartitionInfo.mockResolvedValue({ is_partitioned: !!def, partitions_def: def });
  const onLaunch = vi.fn().mockResolvedValue(undefined);
  const onOpenChange = vi.fn();
  render(<Launchpad open simple onOpenChange={onOpenChange} projectId="p" mode="materialize" assetKeys={KEYS} onLaunch={onLaunch} defaultConfig={CONFIG} />);
  return { onLaunch, onOpenChange };
};

it('asks which day, with the latest filled in, and runs that one', async () => {
  const { onLaunch, onOpenChange } = show(daily);
  expect(screen.queryByText('config editor')).toBeNull(); // not even while it looks the days up
  await screen.findByText('Which day?');
  expect((screen.getByLabelText('Day') as HTMLInputElement).value).toBe('2026-12-28');
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(onLaunch).toHaveBeenCalledWith({}, undefined, '2026-12-28');
});

it('gets out of the way while the step runs', async () => {
  const { onLaunch, onOpenChange } = show(daily);
  onLaunch.mockReturnValue(new Promise(() => {}));
  await screen.findByText('Which day?');
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  await waitFor(() => expect(onLaunch).toHaveBeenCalled());
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it('runs an earlier day, but not one that is not there', async () => {
  const { onLaunch } = show(daily);
  const day = await screen.findByLabelText('Day');
  fireEvent.change(day, { target: { value: '2026-12-30' } });
  expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(day, { target: { value: '2026-12-26' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  await waitFor(() => expect(onLaunch).toHaveBeenCalledWith({}, undefined, '2026-12-26'));
});

it('asks which part when they are not dates', async () => {
  show(regions);
  await screen.findByText('Which part?');
  expect((screen.getByLabelText('Part') as HTMLSelectElement).value).toBe('south');
});

it('runs nothing on Cancel', async () => {
  const { onLaunch, onOpenChange } = show(daily);
  await screen.findByText('Which day?');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(onLaunch).not.toHaveBeenCalled();
});

it('keeps the full window behind "More options"', async () => {
  show(daily);
  fireEvent.click(await screen.findByRole('button', { name: 'More options' }));
  await screen.findByText(/with settings$/);
});
