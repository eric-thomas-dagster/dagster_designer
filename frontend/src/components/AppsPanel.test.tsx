// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

let answer: any; let project: any;
vi.mock('./ShareAppDialog', () => ({ ShareAppDialog: ({ assetKey }: any) => <div>sharing {assetKey}</div> }));
vi.mock('@/hooks/useProject', () => ({ useProjectStore: (pick: any) => pick({ currentProject: project }) }));
vi.mock('@/services/api', () => ({ shareAppApi: { apps: async () => answer } }));
import { AppsPanel } from './AppsPanel';

const node = (asset_key: string, io_output_type = 'dataframe') => ({ node_kind: 'asset', data: { asset_key, io_output_type } });
const app = { key: 'report_app', title: 'Shop orders', kind: 'Report app', reads: ['orders'], runs: 'report', online_key: 'report_online', target: 'vercel', who: 'Sign-in: example.com', url: null, published_at: null };
const show = (onOpenAsset = vi.fn()) => { render(<QueryClientProvider client={new QueryClient()}><AppsPanel onOpenAsset={onOpenAsset} /></QueryClientProvider>); return onOpenAsset; };
afterEach(cleanup);

describe('Apps', () => {
  it('starts an app from a table when there are none', async () => {
    project = { id: 'a', graph: { nodes: [node('orders'), node('files', 'any')] } }; answer = { apps: [], ready: true };
    show();
    await screen.findByText('No apps yet');
    expect(screen.queryByText('files')).toBeNull();
    fireEvent.change(screen.getByLabelText('New app from a table'), { target: { value: 'orders' } });
    screen.getByText('sharing orders');
  });
  it('says what is not online yet, and how it gets there', async () => {
    project = { id: 'b', graph: { nodes: [node('orders'), node('report_online'), node('report')] } }; answer = { apps: [app], ready: true };
    const opened = show();
    fireEvent.click(await screen.findByText('Shop orders'));
    expect(opened).toHaveBeenCalledWith('report_app');
    screen.getByText('From orders · Vercel · Sign-in: example.com');
    screen.getByText('Not put online from this computer');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('report_online')).toBeNull();
    expect(screen.queryByText('report')).toBeNull();
  });
  it('opens one that is online on Dagster+, where none can be added', async () => {
    project = { id: 'c', is_dagster_plus: true, graph: { nodes: [node('orders')] } };
    answer = { ready: true, apps: [{ ...app, title: '', who: null, url: 'https://s.example.com', published_at: Date.now() / 1000 - 7200 }] };
    show();
    expect((await screen.findByRole('link')).getAttribute('href')).toBe('https://s.example.com');
    screen.getByText('Report app', { selector: 'span' });
    expect(screen.queryByLabelText('New app from a table')).toBeNull();
  });
});
