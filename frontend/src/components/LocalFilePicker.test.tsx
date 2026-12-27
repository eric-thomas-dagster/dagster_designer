// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { localFilesApi } from '@/services/api';
import { pickDirectory, pickFile } from '@/services/tauri';
import { LocalFilePickerHost, fileSize } from './LocalFilePicker';

const listing = (path: string) => ({
  path, parent: 'C:\\', places: [{ name: 'Home', path: 'C:\\me' }], more: false,
  folders: path.endsWith('clips') ? [] : [{ name: 'clips', path: 'C:\\me\\clips' }],
  files: [{ name: 'a.MP4', path: `${path}\\a.MP4`, size: 3 }, { name: 'notes.txt', path: `${path}\\notes.txt`, size: 2048 }],
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

describe('choosing in a browser', () => {
  it('opens a folder and gives it back', async () => {
    const list = vi.spyOn(localFilesApi, 'list').mockImplementation(async (p) => listing(p ?? 'C:\\me'));
    render(<LocalFilePickerHost />);
    const answer = pickDirectory('Choose a folder', 's3://bucket/videos');
    fireEvent.click(await screen.findByRole('button', { name: 'clips' }));
    expect(list.mock.calls[0][0]).toBeUndefined(); // a cloud address isn't a place on this computer
    await waitFor(() => expect(screen.queryByRole('button', { name: 'clips' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Use this folder' }));
    expect(await answer).toBe('C:\\me\\clips');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('shows files of the right kind, the rest on request, and gives null on cancel', async () => {
    vi.spyOn(localFilesApi, 'list').mockImplementation(async (p) => listing(p ?? 'C:\\me'));
    render(<LocalFilePickerHost />);
    const answer = pickFile({ filters: [{ name: 'Video', extensions: ['mp4'] }] });
    await screen.findByText('a.MP4');
    expect(screen.queryByText('notes.txt')).toBeNull();
    fireEvent.click(screen.getByText('Show all files (1 more)'));
    expect(screen.getByText('notes.txt')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await answer).toBeNull();
  });
  it('says sizes the way people do', () => expect([5, 2048, 1.8 * 1024 ** 2, 12 * 1024 ** 3].map(fileSize)).toEqual(['5 bytes', '2.0 KB', '1.8 MB', '12 GB']));
});
