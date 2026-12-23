import { describe, it, expect } from 'vitest';
import { reallyDropped } from './applyGeniePicks';

const pick = (config: Record<string, any>, upstream = ['sales']) =>
  ({ component_type: 'x', asset_name: 'a', upstream_asset_names: upstream, config, reason: '' }) as any;

describe('reallyDropped', () => {
  it('ignores the name and link fields Designer added when the settings already name the asset', () => {
    expect(reallyDropped(['asset_name', 'upstream_asset_keys'], pick({ asset_key: 'sales' }))).toEqual([]);
  });
  it('still reports a link that is really lost', () => {
    expect(reallyDropped(['asset_name', 'upstream_asset_keys'], pick({ null_check: [] }))).toEqual(['upstream_asset_keys']);
  });
  it('still reports a field the plan wrote itself', () => {
    expect(reallyDropped(['colour', 'asset_name'], pick({ colour: 'red', asset_name: 'a', k: 'sales' }))).toEqual(['colour', 'asset_name']);
  });
});
