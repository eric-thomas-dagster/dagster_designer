import { expect, test } from 'vitest';
import { stepOfAsset } from './recipeEditor';

test('the box you click is the step that opens', () => {
  const attributes = { asset_name: 'winners', steps: [{ id: 'votes' }, { name: 'ranked', op: 'call_python' }, { id: 'per_year' }] };
  expect(stepOfAsset('winners_steps/per_year', attributes)).toBe(2);
  expect(stepOfAsset('winners_steps/ranked', attributes)).toBe(1);
  // The finished table, another asset and a step that was renamed open the editor as before.
  for (const key of ['winners', 'other_steps/votes', 'winners_steps/gone', undefined]) expect(stepOfAsset(key, attributes)).toBeUndefined();
  expect(stepOfAsset('winners_steps/votes', { asset_name: 'winners' })).toBeUndefined();
});
