// @vitest-environment jsdom
// What the pages do while a Dagster+ organization is open.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ADD_LIVE } from '@/lib/addLive';
import { liveSends } from '@/lib/liveSends';
import { takeAskAi, askAi } from '@/lib/askAi';
import { useProjectStore } from '@/hooks/useProject';
import api, { aiApi, agentsApi, assetsApi, authoredApi, communityTemplatesApi, primitivesApi, projectsApi, runsApi, shareAppApi, watchApi } from '@/services/api';
import { ActivatePanel } from './ActivatePanel';
import { AddComponentModal } from './AddComponentModal';
import { AddMonitorDialog } from './AddMonitorDialog';
import { AiAssistantPanel } from './AiAssistantPanel';
import { CommunityTemplates } from './CommunityTemplates';
import { ComponentPalette } from './ComponentPalette';
import { DbtPanel } from './DbtPanel';
import { GraphEditor } from './GraphEditor';
import { HomePage } from './HomePage';
import { IngestionsPanel } from './IngestionsPanel';
import { MonitorDetailPage } from './MonitorDetailPage';
import { PrimitivesManager } from './PrimitivesManager';
import { SearchBox } from './SearchBox';

const live = vi.hoisted(() => ({ run: vi.fn(async () => {}) }));
vi.mock('@/lib/liveRun', () => ({ runLive: live.run }));

const node = (key: string, data: object) => ({ id: key, node_kind: 'asset', position: { x: 0, y: 0 }, data: { asset_key: key, label: key, ...data } });
const NODES = [
  node('raw_orders', { component_type: 'dagster_plus.stripe_ingest', kinds: ['stripe'], is_materializable: true }),
  node('to_crm', { component_type: 'dagster_plus.CloudAsset', kinds: ['hubspot'], deps: ['raw_orders'] }),
];
const MANIFEST = { components: [{ id: 'hubspot_object_upsert', name: 'HubSpot sync', category: 'reverse_etl', description: 'Sends rows to HubSpot', tags: [], dependencies: { pip: [] } }] };
const picked = vi.fn(), took = (e: Event) => picked((e as CustomEvent).detail);

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  useProjectStore.setState({ currentProject: { id: 'p', name: 'acme', is_dagster_plus: true, components: [], graph: { nodes: NODES, edges: [] } } as any, projects: [] });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, json: async () => (url.endsWith('/templates/manifest') ? MANIFEST : { components: [], needs_upgrade: [] }) })));
  vi.spyOn(api, 'get').mockResolvedValue({ data: { metrics: [], needs_upgrade: [], previews: [], drafts: [] } });
  vi.spyOn(api, 'post').mockResolvedValue({ data: {} });
  vi.spyOn(aiApi, 'providers').mockResolvedValue({ any_available: true } as any);
  window.addEventListener(ADD_LIVE, took);
});
afterEach(() => { cleanup(); window.removeEventListener(ADD_LIVE, took); vi.restoreAllMocks(); vi.unstubAllGlobals(); picked.mockClear(); live.run.mockClear(); });
const show = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
const installs = () => vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes('install')).filter(([u]) => !String(u).includes('/installed/'));

it('finds what sends data out of a live deployment', () => {
  expect(liveSends(NODES as any, ['hubspot_object_upsert', 'stripe_customer_upsert'])).toEqual([{ key: 'to_crm', tool: 'hubspot' }]);
  expect(liveSends([...NODES, node('after', { deps: ['to_crm'] })] as any, ['hubspot_object_upsert'])).toEqual([]);
});

it('Activate lists live steps and runs them on Dagster+', async () => {
  vi.spyOn(projectsApi, 'lastMade').mockResolvedValue({ assets: { to_crm: { at: 1_700_000_000, ok: true } }, ready: true });
  const local = vi.spyOn(projectsApi, 'materialize');
  show(<ActivatePanel onAddActivationTarget={() => {}} onEditComponent={() => {}} onOpenAsset={() => {}} />);
  await screen.findByText('Synced');
  fireEvent.click(screen.getByTitle('Sync now'));
  expect(live.run).toHaveBeenCalledWith(expect.objectContaining({ id: 'p' }), expect.objectContaining({ asset_key: 'to_crm' }), expect.anything());
  expect(local).not.toHaveBeenCalled();
});

it('Ingestions runs a live source on Dagster+', async () => {
  vi.spyOn(assetsApi, 'knownSchemas').mockResolvedValue({});
  vi.spyOn(assetsApi, 'ingestionHistory').mockResolvedValue({ events: [] });
  const local = vi.spyOn(projectsApi, 'materialize');
  show(<IngestionsPanel onEditComponent={() => {}} {...({} as any)} />);
  fireEvent.click(await screen.findByTitle('Run it now'));
  expect(live.run).toHaveBeenCalledWith(expect.objectContaining({ id: 'p' }), expect.objectContaining({ asset_key: 'raw_orders' }), expect.anything());
  expect(local).not.toHaveBeenCalled();
});

it('the library starts a draft and installs nothing', async () => {
  show(<CommunityTemplates onComponentInstalled={() => {}} />);
  fireEvent.click((await screen.findAllByLabelText('Add HubSpot sync'))[0]);
  await waitFor(() => expect(picked).toHaveBeenCalledWith('hubspot_object_upsert'));
  expect(installs()).toEqual([]);
});

it('the list beside the map has no Python code, and its steps start a draft', async () => {
  show(<ComponentPalette onComponentClick={() => {}} />);
  fireEvent.change(screen.getByLabelText('Search what to add'), { target: { value: 'hubspot' } });
  fireEvent.click(await screen.findByText('HubSpot sync'));
  expect(picked).toHaveBeenCalledWith('hubspot_object_upsert');
  expect(installs()).toEqual([]);
  fireEvent.click(screen.getByLabelText('Clear the search'));
  expect(screen.getByText('Everything, by what it does')).toBeTruthy();
  expect(screen.queryByText(/Python/)).toBeNull();
});

it('a component that was picked already only needs a place', async () => {
  vi.spyOn(authoredApi, 'deployments').mockResolvedValue({ deployments: [] });
  vi.spyOn(authoredApi, 'locations').mockResolvedValue({ locations: [{ name: 'shop', source: 'dagster_plus', repository: 'acme/shop' }] } as any);
  vi.spyOn(authoredApi, 'componentTypes').mockResolvedValue({ types: [] } as any);
  vi.spyOn(authoredApi, 'libraryType').mockResolvedValue({ type: 'x.Hubspot', schema: {} } as any);
  vi.spyOn(authoredApi, 'assets').mockResolvedValue({ asset_keys: [] } as any);
  vi.spyOn(authoredApi, 'primitives').mockResolvedValue({ jobs: [], schedules: [], sensors: [] } as any);
  vi.spyOn(communityTemplatesApi, 'manifest').mockResolvedValue(MANIFEST as any);
  const configure = vi.fn();
  show(<AddComponentModal open onOpenChange={() => {}} projectId="p" onConfigure={configure} picked="hubspot_object_upsert" />);
  fireEvent.click(await screen.findByText('Fill in its settings'));
  await waitFor(() => expect(configure).toHaveBeenCalledWith(expect.objectContaining({ componentType: 'x.Hubspot', location: 'shop', target: 'cloud_draft' })));
});

it('a check becomes a draft and leaves the live map alone', async () => {
  vi.spyOn(watchApi, 'databases').mockResolvedValue({ databases: [] } as any);
  vi.spyOn(projectsApi, 'listDbtProjects').mockResolvedValue({ projects: [] });
  vi.spyOn(projectsApi, 'listMonitors').mockResolvedValue({ monitors: [] } as any);
  vi.spyOn(assetsApi, 'knownSchemas').mockResolvedValue({});
  const add = vi.spyOn(projectsApi, 'addMonitor').mockResolvedValue({ draft: true } as any), again = vi.spyOn(projectsApi, 'regenerateAssets'), undo = vi.spyOn(projectsApi, 'deleteMonitor');
  const saved = vi.fn(), drafts = vi.fn();
  window.addEventListener('designer:open-drafts', drafts, { once: true });
  show(<AddMonitorDialog open onOpenChange={() => {}} projectId="p" onSaved={saved} initialTargetAsset="raw_orders" />);
  for (let i = 0; i < 9 && !add.mock.calls.length; i++) {
    const name = screen.queryByPlaceholderText(/orders/) as HTMLInputElement | null;
    if (name) fireEvent.change(name, { target: { value: 'orders_fresh' } });
    const fewest = screen.queryByLabelText('Fewest rows');
    if (fewest) fireEvent.change(fewest, { target: { value: '1' } });
    const next = screen.queryByRole('button', { name: /^(Next|Continue|Create monitor|Create)/ });
    if (next) fireEvent.click(next);
    await new Promise((r) => setTimeout(r, 0));
  }
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(drafts).toHaveBeenCalled();
  expect(again).not.toHaveBeenCalled();
  expect(undo).not.toHaveBeenCalled();
});

it('a live check has no Delete for this computer', () => {
  vi.spyOn(projectsApi, 'getMonitorHistory').mockResolvedValue({ points: [] } as any);
  vi.spyOn(projectsApi, 'getMonitorImpact').mockResolvedValue({} as any);
  show(<MonitorDetailPage monitor={{ id: 'm', kind: 'enhanced_check', label: 'fresh', code_location: 'shop', target_asset_keys: ['raw_orders'], tags: [] } as any} projectId="p" isDagsterPlus onBack={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /settings/i }));
  expect(screen.getByRole('button', { name: /remove/i })).toBeTruthy();
  expect(screen.queryByText('Delete monitor')).toBeNull();
});

const model = { unique_id: 'm', name: 'orders', resource_type: 'model', asset_key: 'orders', description: 'd', tests: [], tests_detail: [], tags: [], depends_on_nodes: [], columns: {}, last_run_status: 'success' };
it.each([[true, 1], [false, 0]])('the dbt page shows runs only when they are known: %s', async (known, n) => {
  vi.spyOn(projectsApi, 'listDbtProjects').mockResolvedValue({ projects: [{ name: 'acme', relative_path: '__cloud__', model_paths: [], is_git_repo: false }] } as any);
  vi.spyOn(projectsApi, 'listDbtModels').mockResolvedValue({ dbt_project_relative_path: '__cloud__', models: [model], stats: {}, runs_known: known } as any);
  show(<DbtPanel />);
  await screen.findByText('With tests');
  expect(screen.queryAllByText('Worked last time')).toHaveLength(n);
  expect(screen.queryAllByText('Last run')).toHaveLength(n);
});

it('search finds a deployed agent', async () => {
  vi.spyOn(assetsApi, 'knownSchemas').mockResolvedValue({});
  vi.spyOn(runsApi, 'query').mockResolvedValue({ runs: [] } as any);
  vi.spyOn(projectsApi, 'listMonitors').mockResolvedValue({ monitors: [] } as any);
  vi.spyOn(primitivesApi, 'listAll').mockResolvedValue({ primitives: { schedules: [] } } as any);
  vi.spyOn(agentsApi, 'deployed').mockResolvedValue({ agents: [{ name: 'refund_helper', code_location: 'shop', steps: [], assets: [], complete: true }] } as any);
  show(<SearchBox onClose={() => {}} pages={[]} go={() => {}} onMap={() => {}} act={() => {}} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'refund' } });
  await screen.findByText('in shop');
});

const assistant = (answer = vi.fn()) => <AiAssistantPanel subtitle="About it" suggestions={[]} fetchInsights={async () => ({ summary: '', insights: [] })} ask={answer} takesAsks />;
it('what was asked in search waits in the assistant, not sent', async () => {
  askAi('what failed');
  const ask = vi.fn();
  show(assistant(ask));
  expect(await screen.findByDisplayValue('what failed')).toBeTruthy();
  expect(ask).not.toHaveBeenCalled();
  expect(takeAskAi()).toBeNull();
});
it('says what to do when there is no AI to ask', async () => {
  vi.mocked(aiApi.providers).mockResolvedValue({ any_available: false } as any);
  show(assistant());
  fireEvent(window, new Event('designer:focus-ai'));
  await screen.findByText('Open Settings');
});

it('Today names the apps that are online', async () => {
  vi.spyOn(runsApi, 'query').mockResolvedValue({ runs: [] } as any);
  vi.spyOn(projectsApi, 'listMonitors').mockResolvedValue({ monitors: [] } as any);
  vi.spyOn(projectsApi, 'lastMade').mockResolvedValue({ assets: {}, ready: true });
  vi.spyOn(primitivesApi, 'listAll').mockResolvedValue({ primitives: { schedules: [], sensors: [], jobs: [], asset_checks: [] } } as any);
  vi.spyOn(agentsApi, 'deployed').mockResolvedValue({ agents: [] });
  vi.spyOn(shareAppApi, 'apps').mockResolvedValue({ ready: true, apps: [{ key: 'sales', title: 'Sales board', kind: 'Dashboard', url: 'https://sales.example.com' }, { key: 'x', title: 'Not yet', kind: 'Chat', url: null }] } as any);
  show(<HomePage onOpenLate={() => {}} drafts={[]} />);
  expect((await screen.findByText('Sales board')).closest('a')?.href).toBe('https://sales.example.com/');
  expect(screen.queryByText('Not yet')).toBeNull();
});

it.each([[true, 0], [false, 1]])('a rule about late data is changed here only when it was made here: %s', async (plus, n) => {
  useProjectStore.setState((now) => ({ currentProject: { ...now.currentProject!, is_dagster_plus: plus } }));
  const rule = { name: 'orders', asset_key: 'raw_orders', rule: { id: 'r' } };
  vi.spyOn(primitivesApi, 'listAll').mockResolvedValue({ primitives: { schedules: [], sensors: [], jobs: [], asset_checks: [], freshness_policies: [rule] } } as any);
  vi.spyOn(projectsApi, 'lastMade').mockResolvedValue({ assets: {}, ready: true });
  show(<PrimitivesManager startOn="freshness_policy" onChangeRule={() => {}} {...({} as any)} />);
  await screen.findByText('By group');
  await screen.findAllByText(/raw orders/i);
  expect(screen.queryAllByLabelText(/^Change/)).toHaveLength(n);
  expect(screen.queryAllByLabelText(/^Remove/)).toHaveLength(n);
});

it('the map offers Add data', async () => {
  show(<GraphEditor onNodeSelect={() => {}} viewMode="graph" onViewModeChange={() => {}} onAddCloudDataSource={() => {}} />);
  const add = await screen.findByRole<HTMLButtonElement>('button', { name: 'Add data' });
  expect(add.disabled).toBe(false);
  fireEvent.click(add);
  expect(await screen.findByRole('dialog')).toBeTruthy();
});
