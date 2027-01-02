// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { lazyPage, loadPagesAhead } from './lazyComponent';

afterEach(cleanup);

it('a page whose code was got ahead shows at once, without "Loading…" first', async () => {
  const Ahead = lazyPage(async () => ({ Ahead: () => <b>the page</b> }), 'Ahead');
  const Broken = lazyPage<{ Broken: () => null }, 'Broken'>(async () => { throw new Error('no file'); }, 'Broken');
  await loadPagesAhead(); // one that can't be got doesn't stop the others
  render(<Ahead />);
  expect(screen.getByText('the page')).toBeTruthy();
  expect(Broken).toBeTruthy();

  const Later = lazyPage(async () => ({ Later: () => <b>the other page</b> }), 'Later');
  render(<Later />);
  expect(screen.getByRole('status').textContent).toBe('Loading…');
  expect(await screen.findByText('the other page')).toBeTruthy();
});
