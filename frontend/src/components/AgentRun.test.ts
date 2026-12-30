import { expect, it, vi } from 'vitest';
import { newestPart } from './AgentRun';

it('runs an agent that keeps each day apart for the newest day', async () => {
  const partsOf = vi.fn().mockResolvedValue({ keys: [{ key: '2026-12-28' }, { key: '2026-12-29' }] });
  const agent = { asset_name_prefix: 'note', outputs: { assets: ['answer'] }, steps: [] };
  expect(await newestPart({ ...agent, partition_type: 'daily' }, partsOf)).toBe('2026-12-29');
  expect(partsOf).toHaveBeenCalledWith('note_answer');
  expect(await newestPart(agent, partsOf)).toBeUndefined();
  expect(await newestPart({ ...agent, partition_type: 'static' }, partsOf)).toBeNull();
});
