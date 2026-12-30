// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CloseOnEsc } from './CloseOnEsc';
import * as notes from './Notifications';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const show = () => { const onClose = vi.fn(); render(<div><CloseOnEsc onClose={onClose} /><input aria-label="Name" /></div>); return onClose; };

it('closes at once when nothing was filled in', () => {
  const onClose = show();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
});

it('asks first when something was, and stays open on no', async () => {
  const ask = vi.spyOn(notes, 'confirmDialog').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const onClose = show();
  fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'orders' } });
  fireEvent.keyDown(document.body, { key: 'Escape' });
  await waitFor(() => expect(ask).toHaveBeenCalledOnce());
  await new Promise((r) => setTimeout(r));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});
