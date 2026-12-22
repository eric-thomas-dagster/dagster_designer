// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

afterEach(() => {
  cleanup();
  vi.resetModules();
  vi.doUnmock('@/services/tauri');
});

async function load(tauri: boolean, picked: string | null = null) {
  const pickFile = vi.fn(async () => picked);
  const pickDirectory = vi.fn(async () => picked);
  vi.doMock('@/services/tauri', () => ({ isTauri: tauri, pickFile, pickDirectory }));
  const mod = await import('./PathField');
  return { ...mod, pickFile, pickDirectory };
}

describe('PathFieldWrapper', () => {
  it('leaves non-path fields alone', async () => {
    const { PathFieldWrapper } = await load(true);
    render(<PathFieldWrapper name="table_name" value="C:\\x" onPicked={() => {}}><input aria-label="field" /></PathFieldWrapper>);
    expect(screen.getByLabelText('field')).toBeTruthy();
    expect(screen.queryByText('Browse…')).toBeNull();
    expect(screen.queryByTestId('local-file-notice')).toBeNull();
  });

  it('shows a disabled Browse button with a reason in a plain browser', async () => {
    const { PathFieldWrapper } = await load(false);
    render(<PathFieldWrapper name="file_path" value="" onPicked={() => {}}><input /></PathFieldWrapper>);
    const button = screen.getByRole('button', { name: /choose a file/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.getAttribute('title')).toMatch(/desktop app/);
  });

  it('opens the file picker with the field filters in the desktop app', async () => {
    const onPicked = vi.fn();
    const { PathFieldWrapper, pickFile } = await load(true, 'C:\\data\\sales.csv');
    render(<PathFieldWrapper name="file_path" schema={{ type: 'string', description: 'Path to the CSV file' }} value="" onPicked={onPicked}><input /></PathFieldWrapper>);
    fireEvent.click(screen.getByRole('button', { name: 'Choose a file' }));
    await waitFor(() => expect(onPicked).toHaveBeenCalledWith('C:\\data\\sales.csv'));
    expect(pickFile).toHaveBeenCalledWith({
      title: 'Choose a file',
      filters: [{ name: 'CSV', extensions: ['csv'] }, { name: 'All files', extensions: ['*'] }],
    });
  });

  it('opens the folder picker for folder fields', async () => {
    const onPicked = vi.fn();
    const { PathFieldWrapper, pickDirectory } = await load(true, '/Users/ana/out');
    render(<PathFieldWrapper name="output_dir" value="" onPicked={onPicked}><input /></PathFieldWrapper>);
    fireEvent.click(screen.getByRole('button', { name: 'Choose a folder' }));
    await waitFor(() => expect(onPicked).toHaveBeenCalledWith('/Users/ana/out'));
    expect(pickDirectory).toHaveBeenCalled();
  });

  it('notes a local path, but not a cloud one', async () => {
    const { PathFieldWrapper } = await load(true);
    const { rerender } = render(<PathFieldWrapper name="file_path" value="C:\\Users\\ana\\sales.csv" onPicked={() => {}}><input /></PathFieldWrapper>);
    expect(screen.getByTestId('local-file-notice').textContent).toMatch(/only run here.*Dagster\+/);
    rerender(<PathFieldWrapper name="file_path" value="s3://bucket/sales.csv" onPicked={() => {}}><input /></PathFieldWrapper>);
    expect(screen.queryByTestId('local-file-notice')).toBeNull();
  });

  it('keeps the note but drops the button on a read-only field', async () => {
    const { PathFieldWrapper } = await load(true);
    render(<PathFieldWrapper name="file_path" value="/home/ana/a.csv" disabled onPicked={() => {}}><input /></PathFieldWrapper>);
    expect(screen.queryByText('Browse…')).toBeNull();
    expect(screen.getByTestId('local-file-notice')).toBeTruthy();
  });
});
