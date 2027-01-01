// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecipePanel } from './RecipePanel';

const ops = [{ id: 'a', icon: 'filter' as const, label: 'Join by store', saved: true }, { id: 'b', icon: 'sort' as const, label: 'Key order', saved: true }];
const rows = [{ index: 0, title: 'List stores', count: 1 }, { index: 1, title: 'Join stores', count: 2 }, { index: 2, title: 'Ask the server', count: 0, closed: 'Needs a key' }, { index: 3, title: 'Totals', count: 1 }];

afterEach(cleanup);

describe('RecipePanel', () => {
  it('lists every step of the pipeline and opens only the chosen one', () => {
    const onOpen = vi.fn();
    render(<RecipePanel steps={ops} pipeline={{ rows, current: 1, onOpen }} hasStart onSelectStep={vi.fn()} onClearAll={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Join stores/ }).getAttribute('aria-current')).toBe('step');
    expect(screen.getByText('4 steps')).toBeTruthy();
    expect(screen.queryByText('Clear')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /List stores/ }));
    expect(onOpen).toHaveBeenCalledWith(0);
    fireEvent.click(screen.getByRole('button', { name: /Ask the server/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('walks up and down with the arrow keys, and on into the next step that opens', () => {
    const onOpen = vi.fn(), onSelect = vi.fn();
    const panel = (at: number | null) => <RecipePanel steps={ops} pipeline={{ rows, current: 1, onOpen }} hasStart previewAtStep={at} onSelectStep={onSelect} />;
    const { rerender } = render(panel(null));
    const key = (k: string) => fireEvent.keyDown(screen.getByText('Join by store'), { key: k });
    key('ArrowUp'); expect(onSelect).toHaveBeenLastCalledWith(0);
    rerender(panel(0)); key('ArrowUp'); expect(onSelect).toHaveBeenLastCalledWith(-1);
    rerender(panel(-1)); key('ArrowUp'); expect(onOpen).toHaveBeenLastCalledWith(0);
    rerender(panel(1)); key('ArrowDown'); expect(onOpen).toHaveBeenLastCalledWith(3);
  });

  it('says where the steps run, and opens the pipeline before or after', () => {
    const onOpenNeighbor = vi.fn();
    const before = { key: 'read', title: 'Large orders', assets: ['large_orders'], runsIn: 'python' as const, open: { componentId: 'read' } };
    render(<RecipePanel steps={ops} runsIn="database" from={[before, { key: 'regions', title: 'Regions', assets: ['regions'] }]} to={[]} onOpenNeighbor={onOpenNeighbor} />);
    expect(screen.getByText(/run in your database/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Large orders.*in Python/ }));
    expect(onOpenNeighbor).toHaveBeenCalledWith(before);
    expect(screen.queryByRole('button', { name: /Regions/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Goes to' })).toBeNull();
  });
});
