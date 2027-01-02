// @vitest-environment jsdom
import * as Dialog from '@radix-ui/react-dialog';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEscape } from '@/hooks/useEscape';

vi.mock('@/hooks/useProject', () => ({ useProjectStore: () => null }));
import { NotificationHost, confirmDialog, notify, promptDialog } from './Notifications';

afterEach(cleanup);
const esc = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
function Under({ onClose }: { onClose: () => void }) { useEscape(onClose); return null; }

describe('confirmDialog', () => {
  it('Esc answers no, and leaves the window it came from open', async () => {
    const closed = vi.fn(); const radixClosed = vi.fn();
    render(<><Dialog.Root open onOpenChange={radixClosed}><Dialog.Portal><Dialog.Content aria-describedby={undefined}><Dialog.Title>Edit</Dialog.Title></Dialog.Content></Dialog.Portal></Dialog.Root><Under onClose={closed} /><NotificationHost /></>);
    let answer!: Promise<boolean>;
    act(() => { answer = confirmDialog('Discard this?', { destructive: true }); });
    expect(screen.getByRole('dialog', { name: 'Confirm' })).toBeTruthy();
    esc();
    expect(await answer).toBe(false);
    expect(screen.queryByText('Discard this?')).toBeNull();
    expect(closed).not.toHaveBeenCalled();
    expect(radixClosed).not.toHaveBeenCalled();
  });

  it('says yes only to its own button', async () => {
    render(<NotificationHost />);
    let answer!: Promise<boolean>;
    act(() => { answer = confirmDialog('Delete it?', { destructive: true }); });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await answer).toBe(true);
  });
});

describe('promptDialog', () => {
  it('gives back what was typed, and null after Esc', async () => {
    render(<NotificationHost />);
    let answer!: Promise<string | null>;
    act(() => { answer = promptDialog('New name', { title: 'Rename "a"', value: 'a' }); });
    const box = screen.getByLabelText('New name', { selector: 'input' }) as HTMLInputElement;
    expect(box.value).toBe('a');
    fireEvent.change(box, { target: { value: 'b' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await answer).toBe('b');
    act(() => { answer = promptDialog('New name', { title: 'Rename "a"', value: 'a' }); });
    esc();
    expect(await answer).toBeNull();
  });
});

describe('a message over an open window', () => {
  it('can be clicked without closing the window', async () => {
    const closed = vi.fn();
    render(<><Dialog.Root open onOpenChange={closed}><Dialog.Portal><Dialog.Content aria-describedby={undefined}><Dialog.Title>Drafts</Dialog.Title></Dialog.Content></Dialog.Portal></Dialog.Root><NotificationHost /><p>Elsewhere</p></>);
    await act(async () => { notify.success('Pull request opened.'); await new Promise((r) => setTimeout(r, 5)); });
    const press = (text: string) => { const el = screen.getByText(text); fireEvent.pointerDown(el); fireEvent.click(el); };
    press('Pull request opened.');
    expect(closed).not.toHaveBeenCalled();
    press('Elsewhere');
    expect(closed).toHaveBeenCalledWith(false);
  });
});
