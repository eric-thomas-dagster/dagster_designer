import { expect, it } from 'vitest';
import { movesLines } from './movesLines';

it('redraws the canvas when a step reads from something else or gets another name', () => {
  expect(movesLines({ deps: [] }, { deps: ['docs'] })).toBe(true);
  expect(movesLines({ upstream_asset_key: 'a' }, { upstream_asset_key: 'b' })).toBe(true);
  expect(movesLines({ asset_name: 'a' }, { asset_name: 'b' })).toBe(true);
});

it('leaves it alone for other edits, and for a setting that was empty and still is', () => {
  expect(movesLines({ prompt: 'a', deps: ['x'] }, { prompt: 'b', deps: ['x'] })).toBe(false);
  expect(movesLines({}, { deps: [], upstream_asset_keys: null })).toBe(false);
  expect(movesLines(undefined, undefined)).toBe(false);
});
