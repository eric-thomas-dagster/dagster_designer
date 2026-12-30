// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { fitBar } from './useFitBar';

/** A bar whose left side needs `widths[n]` after n steps, and has 100 to use. */
function bar(widths: number[]) {
  const el = document.createElement('header');
  const left = el.appendChild(document.createElement('div'));
  Object.defineProperty(left, 'clientWidth', { get: () => 100 });
  Object.defineProperty(left, 'scrollWidth', { get: () => widths[Object.keys(el.dataset).length] });
  return el;
}

describe('fitBar', () => {
  it.each([
    [[100], []],
    [[150, 90], ['tight']],
    [[200, 150, 100], ['tight', 'tighter']],
    [[300, 250, 200, 150], ['tight', 'tighter', 'wrap']],
  ])('takes only the steps it needs: %j', (widths, steps) => {
    const el = bar(widths);
    fitBar(el);
    expect(Object.keys(el.dataset)).toEqual(steps);
  });

  it('goes back to full size when there is room again', () => {
    const el = bar([100]);
    el.dataset.tight = '';
    el.dataset.wrap = '';
    fitBar(el);
    expect(Object.keys(el.dataset)).toEqual([]);
  });
});
