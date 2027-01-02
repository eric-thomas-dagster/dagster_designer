// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const getPartitionInfo = vi.fn();
const getRunSettings = vi.fn();
vi.mock('@/services/api', () => ({ partitionsApi: { getPartitionInfo: (...a: unknown[]) => getPartitionInfo(...a), getRunSettings: (...a: unknown[]) => getRunSettings(...a) } }));
let project: any = {};
vi.mock('@/hooks/useProject', () => ({ useProjectStore: (pick: any) => pick({ currentProject: project }) }));
import { RunDialog } from './RunDialog';

afterEach(() => { cleanup(); vi.clearAllMocks(); project = {}; });

const daily = { type: 'DailyPartitionsDefinition', partition_keys: ['2026-12-26', '2026-12-27', '2026-12-28'], partition_count: 3 };
const regions = { type: 'StaticPartitionsDefinition', partition_keys: ['north', 'south'], partition_count: 2 };
const rating = { asset_key: 'ratings', op_name: 'ratings_op', fields: [
  { name: 'only_top', kind: 'whole', required: false, default: 10 },
  { name: 'score', kind: 'choice', required: true, default: null, choices: ['good', 'bad'] },
  { name: 'ids', kind: 'list', required: false, default: [] },
  { name: 'change', kind: 'other', required: false, default: null },
] };
const show = (def: unknown, props: Record<string, unknown> = {}, steps: unknown[] = []) => {
  getPartitionInfo.mockResolvedValue({ is_partitioned: !!def, partitions_def: def });
  getRunSettings.mockResolvedValue({ steps });
  const onLaunch = vi.fn().mockResolvedValue(undefined);
  const onOpenChange = vi.fn();
  render(<RunDialog open onOpenChange={onOpenChange} projectId="p" assetKeys={['daily_summary']} onLaunch={onLaunch} {...props} />);
  return { onLaunch, onOpenChange };
};
const run = () => screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement;

it('asks which day, with the latest filled in, runs that one and gets out of the way', async () => {
  const { onLaunch, onOpenChange } = show(daily);
  onLaunch.mockReturnValue(new Promise(() => {}));
  await screen.findByText('Which day?');
  expect((screen.getByLabelText('Day') as HTMLInputElement).value).toBe('2026-12-28');
  expect(getRunSettings).not.toHaveBeenCalled(); // that opens the whole project, so only when asked for
  fireEvent.click(run());
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(onLaunch).toHaveBeenCalledWith({}, undefined, '2026-12-28');
});

it('runs an earlier day, but not one that is not there', async () => {
  const { onLaunch } = show(daily);
  const day = await screen.findByLabelText('Day');
  fireEvent.change(day, { target: { value: '2026-12-30' } });
  expect(run().disabled).toBe(true);
  fireEvent.change(day, { target: { value: '2026-12-26' } });
  fireEvent.click(run());
  expect(onLaunch).toHaveBeenCalledWith({}, undefined, '2026-12-26');
});

it('asks which part when they are not dates, and lets you type one when there is no list', async () => {
  show(regions);
  await screen.findByText('Which part?');
  expect((screen.getByLabelText('Part') as HTMLSelectElement).value).toBe('south');
  cleanup();
  const { onLaunch } = show({ type: 'DynamicPartitionsDefinition', partition_keys: [] });
  const part = await screen.findByLabelText('Part');
  expect(run().disabled).toBe(true);
  fireEvent.change(part, { target: { value: 'acme' } });
  fireEvent.click(run());
  expect(onLaunch).toHaveBeenCalledWith({}, undefined, 'acme');
});

it('runs nothing on Cancel', async () => {
  const { onLaunch, onOpenChange } = show(daily);
  await screen.findByText('Which day?');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(onLaunch).not.toHaveBeenCalled();
});

it('offers the settings a step has as fields, and sends only what was changed', async () => {
  const { onLaunch } = show(null, { withOptions: true }, [rating]);
  const top = await screen.findByLabelText('Only top');
  screen.getByText('Can only be set in Dagster itself: Change.'); // no JSON to write
  expect(run().disabled).toBe(true); // the score has to be chosen
  fireEvent.change(screen.getByLabelText(/^Score/), { target: { value: 'good' } });
  fireEvent.change(top, { target: { value: 'many' } });
  screen.getByText('This has to be a whole number.');
  expect(run().disabled).toBe(true);
  fireEvent.change(top, { target: { value: '5' } });
  fireEvent.change(screen.getByLabelText('Tag name'), { target: { value: 'team' } });
  fireEvent.change(screen.getByLabelText('Tag value'), { target: { value: 'finance' } });
  fireEvent.click(run()); // a tag typed but not added counts too
  expect(onLaunch).toHaveBeenCalledWith({ ops: { ratings_op: { config: { only_top: 5, score: 'good' } } } }, { team: 'finance' }, undefined);
});

it('says so when there is nothing to set, and says where a live pipeline runs', async () => {
  project = { is_dagster_plus: true, dagster_plus_deployment: 'prod' };
  show(null, { withOptions: true, jobName: 'nightly_orders_job', assetKeys: ['a', 'b'] });
  await screen.findByText(/Nothing to set for a single run/);
  screen.getByText('Run Nightly orders?');
  screen.getByText('It runs now in prod, with the live data.');
});
