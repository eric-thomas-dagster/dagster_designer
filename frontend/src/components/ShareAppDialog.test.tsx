// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const plan = vi.fn(async (_id: string, _body: any) => ({ items: [{ component_id: 'static_site', instance_name: 'x', attributes: {} }] }));
const installBatch = vi.fn(async () => ({ results: [{ ok: true }], rolled_back: false }));
let hostings: any[] = [];
let rows: any = {};

vi.mock('@/lib/installViaCli', () => ({ installBatch: () => installBatch() }));
vi.mock('./DagsterPlusSignIn', () => ({ useDagsterPlusSession: () => ({ session: { signed_in: true, organization: 'acme' } }) }));
vi.mock('./KeyNameField', () => ({ KeyNameField: ({ label }: any) => <span>{label} key</span> }));
vi.mock('@/hooks/useProject', () => ({ useProjectStore: Object.assign((pick: any) => pick({ currentProject: { id: 'p', name: 'Coffee Shop', components: [] } }), { getState: () => ({ setCurrentProject: vi.fn() }) }) }));
vi.mock('@/services/api', () => ({
  assetsApi: { previewData: async () => rows },
  shareAppApi: {
    plan: (id: string, body: any) => plan(id, body),
    options: async () => ({
      hostings, location_name: null,
      targets: [{ id: 'vercel', label: 'Vercel', own: [{ name: 'vercel_project', label: 'Project name', required: true }], fields: [{ name: 'vercel_token_env_var', label: 'Access token', kind: 'env_var', default: 'VERCEL_TOKEN' }], protection: ['none', 'signin'] }],
      protection_modes: { none: { label: 'None', help: '' }, signin: { label: 'Company sign-in', help: 'Google' } },
    }),
  },
}));
import { ShareAppDialog } from './ShareAppDialog';

const show = () => render(<QueryClientProvider client={new QueryClient()}><ShareAppDialog open onClose={() => {}} projectId="p" assetKey="orders" /></QueryClientProvider>);
const add = () => screen.getByRole('button', { name: 'Add the app' }) as HTMLButtonElement;
const pick = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  hostings = []; plan.mockClear(); installBatch.mockClear();
  rows = { success: true, columns: ['ordered_on', 'status', 'amount'], data: ['late', 'shipped', 'late', 'shipped'].map((status, i) => ({ ordered_on: `2026-12-1${i}`, status, amount: i * 1.5 })) };
});
afterEach(cleanup);

describe('Share as an app', () => {
  it('suggests what to choose, and makes you say who can open the first one', async () => {
    show();
    await screen.findByRole('group', { name: 'status' });
    expect(add().disabled).toBe(true);
    screen.getByText('Choose who can open it.');
    pick('Who can open it', 'signin');
    pick('Email domains or addresses', '@example.com, sam@partner.com');
    fireEvent.click(add());
    await screen.findByText(/The app is in your project/);
    const body = plan.mock.calls[0][1];
    expect(body.questions.map((q: any) => [q.column, q.how])).toEqual([['ordered_on', 'between'], ['status', 'is']]);
    expect(body).toMatchObject({ title: 'Orders report', name: 'orders_report', target_config: { vercel_project: 'orders-report' }, columns: ['ordered_on', 'status', 'amount'] });
    expect(body.new_hosting).toMatchObject({ organization: 'acme', location_name: 'coffee-shop', protection: { allowed_email_domains: ['example.com'], allowed_emails: ['sam@partner.com'] } });
  });

  it('asks only its own name when the hosting is there', async () => {
    hostings = [{ key: 'site_hosting', target: 'vercel' }];
    show();
    await screen.findByRole('group', { name: 'status' });
    expect(screen.queryByLabelText('Who can open it')).toBeNull();
    fireEvent.click(screen.getByLabelText('Leave out ordered_on'));
    pick('Add something to choose', 'amount');
    pick('How to choose amount', 'at_least');
    fireEvent.click(screen.getByRole('checkbox', { name: 'amount' }));
    fireEvent.click(add());
    await waitFor(() => expect(plan).toHaveBeenCalled());
    const body = plan.mock.calls[0][1];
    expect(body.hosting).toBe('site_hosting');
    expect(body.new_hosting).toBeUndefined();
    expect(body.columns).toEqual(['ordered_on', 'status']);
    expect(body.questions[1]).toEqual({ column: 'amount', how: 'at_least', label: 'Amount', numbers: false });
  });

  it('says when the table has to be run first', async () => {
    rows = { success: false, data: null, columns: null, error: 'no value' };
    show();
    await screen.findByText(/couldn't be read. Run it first/);
    expect(add().disabled).toBe(true);
  });
});
