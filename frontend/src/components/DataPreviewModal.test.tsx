// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { assetsApi } from '@/services/api';
import { DataPreviewModal } from './DataPreviewModal';

it('a step folded before it is filled in stays in the list', async () => {
  Element.prototype.scrollIntoView = () => {}; // jsdom has none
  vi.spyOn(assetsApi, 'previewData').mockResolvedValue({
    success: true, columns: ['item', 'euros'], dtypes: { item: 'object', euros: 'int64' },
    data: [{ item: 'Kettle', euros: 79 }, { item: 'Teapot', euros: 45 }], row_count: 2, column_count: 2,
  } as never);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DataPreviewModal isOpen onClose={() => {}} projectId="p" assetKey="orders" assetName="orders" initialMode="transform" />
    </QueryClientProvider>,
  );
  fireEvent.click((await screen.findByText('Change the data')).closest('button')!);
  fireEvent.click(screen.getByRole('button', { name: 'Add a step' }));
  fireEvent.click(screen.getByRole('button', { name: /^Group and summarize/ }));
  const title = screen.getByRole('button', { name: 'Group & Aggregate' });
  const section = title.closest('#section-aggregate')!;
  expect(screen.getByText('Aggregations:')).toBeTruthy();

  fireEvent.click(title);
  expect(screen.queryByText('Aggregations:')).toBeNull();
  expect(section.classList.contains('hidden')).toBe(false);

  fireEvent.click(title);
  expect(screen.getByText('Aggregations:')).toBeTruthy();
});
