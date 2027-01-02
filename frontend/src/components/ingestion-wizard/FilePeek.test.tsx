// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assetsApi } from '@/services/api';
import { NameList } from '../NameList';
import { FilePeek, isLocalFile } from './FilePeek';
import { groupTitle, shownKinds } from '@/lib/stepTitle';

const peek = vi.spyOn(assetsApi, 'peekFile');
const show = (path: string, onReadAs = vi.fn()) => {
  render(<QueryClientProvider client={new QueryClient()}><FilePeek projectId="p" path={path} onReadAs={onReadAs} /></QueryClientProvider>);
  return onReadAs;
};

describe('FilePeek', () => {
  beforeEach(() => { peek.mockReset(); });
  it('shows the first rows and passes on how the file is read', async () => {
    peek.mockResolvedValue({ columns: ['Ort', 'Betrag'], rows: [{ Ort: 'Köln', Betrag: null }], read_as: { delimiter: ';' } });
    const told = show('C:/a/orte.csv');
    expect(await screen.findByText('Köln')).toBeTruthy();
    expect(screen.getByText('empty')).toBeTruthy();
    expect(screen.getByText(/2 columns.*separated by semicolons/)).toBeTruthy();
    await waitFor(() => expect(told).toHaveBeenCalledWith({ delimiter: ';' }));
  });
  it('says what is wrong', async () => {
    peek.mockResolvedValue({ columns: [], rows: [], error: 'There is no file at this address on this computer.' });
    show('C:/a/typo.csv');
    expect((await screen.findByRole('alert')).textContent).toContain('There is no file');
  });
  it('leaves files elsewhere alone', () => {
    show('s3://bucket/a.csv');
    expect(peek).not.toHaveBeenCalled();
    expect(['', 'https://x.y/a.csv', 'data/*.csv', '{{ env.F }}', '/'].some(isLocalFile)).toBe(false);
    expect(['C:\\a\\b.csv', '/home/a/b.csv', 'data/b.csv'].every(isLocalFile)).toBe(true);
  });
});

describe('names people read', () => {
  it('lists a few and the rest on request', () => {
    render(<p><NameList before="Used by" keys={['orders', 'clean_orders', 'a_b', 'c_d', 'last_one']} /></p>);
    expect(screen.queryByText(/Last one/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '2 more' }));
    expect(screen.getByText(/Last one/)).toBeTruthy();
  });
  it('says groups in words and leaves out what a step is made with', () => {
    expect(groupTitle('create_external_tables', true)).toBe('Create external tables');
    expect(shownKinds(['dagster-component', 'dagster_component', 'snowflake'], true)).toEqual(['snowflake']);
  });
});
