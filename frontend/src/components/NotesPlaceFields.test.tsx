// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { NotesPlaceFields, type Keep } from './NotesPlaceFields';

afterEach(cleanup);
const show = (value: Keep) => render(<QueryClientProvider client={new QueryClient()}><NotesPlaceFields projectId="p" value={value} onChange={() => {}} looking={false} error={null} onRetry={() => {}} /></QueryClientProvider>);

it('is folded while it is kept in the project, and open when it is in GitHub', () => {
  show({ where: 'project', connection: '', repo: '', folder: 'context' });
  expect(screen.getByText('What they know is kept in this project').closest('details')!.open).toBe(false);
  cleanup();
  show({ where: 'github', connection: '', repo: 'me/notes', folder: 'context' });
  expect(screen.getByText('What they know is kept in me/notes').closest('details')!.open).toBe(true);
});
