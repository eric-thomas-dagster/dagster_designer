import { expect, it } from 'vitest';
import { doingNow } from './agentLive';

const live = (now: string | null, steps = {}) => ({ agent: 'inbox', run_id: 'r', since: 100, now, steps }) as any;

it('says which step is at work, for how long, and what it looked up', () => {
  expect(doingNow(live(null), 103)).toBe('Getting ready, 3 s');
  expect(doingNow(live('checked', { checked: { state: 'running', since: 110, tools: [] } }), 130)).toBe('Checked, 20 s');
  expect(doingNow(live('checked', { checked: { state: 'running', since: 110, tools: ['a__b', 'mcp__shop_tables__run_query'] } }), 130)).toBe('Checked, 20 s, 2 lookups so far (last: shop tables, run query)');
  expect(doingNow(live('approval', { approval: { state: 'running', since: 110, waits: true } }), 130)).toBe('Approval: waiting for an answer');
});
