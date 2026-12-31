// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { LookupPicker } from './LookupPicker';

const values = vi.hoisted(() => vi.fn());
vi.mock('@/services/api', () => ({ connectionsApi: { values } }));

function Shown({ kept, what = 'slack_people', noun = 'person', start = [] }: { kept: (v: string[]) => void; what?: string; noun?: string; start?: string[] }) {
  const [value, setValue] = useState<string[]>(start);
  return <QueryClientProvider client={new QueryClient()}><LookupPicker projectId="p" lookup={{ what, noun, keep: 'id', many: true, connection: 'slack' }} label="who" value={value} onChange={(v) => { setValue(v); kept(v); }} /></QueryClientProvider>;
}

it('shows people by name, and keeps their id', async () => {
  values.mockResolvedValue({ values: [{ id: 'U1', name: 'Ann Lee' }, { id: 'U2', name: 'Bo Chen' }], found: 2 });
  const kept = vi.fn();
  render(<Shown kept={kept} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ann' } });
  fireEvent.pointerDown(await screen.findByRole('option', { name: 'Ann Lee' }));
  expect(kept).toHaveBeenLastCalledWith(['U1']);
  expect(screen.getByRole('button', { name: 'Remove Ann Lee' })).toBeTruthy();
});

it('still shows the name of someone from further down a long list', async () => {
  values.mockImplementation(async (_: string, { search }: { search?: string }) => (search ? { values: [{ id: 'U9', name: 'Zoe Park' }], found: 1 } : { values: [{ id: 'U1', name: 'Ann Lee' }], found: 500 }));
  render(<Shown kept={() => {}} start={['U9']} />);
  expect(await screen.findByText('Zoe Park')).toBeTruthy();
});

it('shows the name of a channel that was saved by its id', async () => {
  values.mockResolvedValue({ values: [{ id: 'C1', name: '#orders' }], found: 1 });
  render(<Shown kept={() => {}} what="slack_channels" noun="channel" start={['C1']} />);
  expect(await screen.findByText('#orders')).toBeTruthy();
});
