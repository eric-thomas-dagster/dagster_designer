import { describe, expect, it } from 'vitest';
import { isRunning, startRun, trackRun } from './runningAssets';

describe('runningAssets', () => {
  it('refuses a second run of an asset that is already running', () => {
    const done = startRun('p', 'orders');
    expect(done).not.toBeNull();
    expect(startRun('p', 'orders')).toBeNull();
    done!();
    expect(isRunning('p', 'orders')).toBe(false);
  });

  it('stays running until every holder is done', () => {
    const click = startRun('p', 'orders')!;
    const launch = trackRun('p', ['+orders']); // the launch itself, with "and everything before it"
    launch();
    launch();
    expect(isRunning('p', 'orders')).toBe(true);
    click();
    expect(isRunning('p', 'orders')).toBe(false);
  });

  it('lets another asset run meanwhile', () => {
    const first = startRun('p', 'orders')!;
    const second = startRun('p', 'customers');
    expect(second).not.toBeNull();
    first();
    expect(isRunning('p', 'customers')).toBe(true);
    second!();
  });

  it('counts "run all" for every asset, in that project only', () => {
    const done = trackRun('p');
    expect(isRunning('p', 'anything')).toBe(true);
    expect(isRunning('other', 'anything')).toBe(false);
    done();
  });
});
