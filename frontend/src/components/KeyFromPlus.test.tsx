// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { agentToolsApi, connectionsApi, dagsterPlusAuthApi, envVarsApi, type KeyToBring } from '@/services/api';
import { ConnectionForm } from './ConnectionForm';
import { KeyOrValue } from './KeyOrValue';
import { EnvVarPicker } from './ingestion-wizard/EnvVarPicker';
import { SavedKeyField } from './SavedKeyField';
import { KeysOf, SchemaValueField } from './SchemaObjectFields';
import { SensorKey } from './SensorKey';

const key = (name: string, more: Partial<KeyToBring> = {}): KeyToBring => ({ name, here: 'no', for_local: true, used: false, can_view: true, ...more });
let here: Record<string, boolean>;
let plus: Record<string, KeyToBring[] | Error>;
let bring: ReturnType<typeof vi.spyOn>, toBring: ReturnType<typeof vi.spyOn>, deployments: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  here = {};
  plus = { serverless: [key('ANTHROPIC_API_KEY')] };
  useProjectStore.setState({ currentProject: { id: 'p', components: [] } as any });
  vi.spyOn(dagsterPlusAuthApi, 'session').mockResolvedValue({ signed_in: true, organization: 'acme' } as any);
  deployments = vi.spyOn(agentToolsApi, 'deployments').mockImplementation(async () => ({ organization: 'acme', deployments: Object.keys(plus), chosen: null }));
  toBring = vi.spyOn(envVarsApi, 'toBring').mockImplementation(async (_p, d) => { const k = plus[d]; if (k instanceof Error) throw k; return k; });
  bring = vi.spyOn(envVarsApi, 'bring').mockImplementation(async (_p, _d, names) => { names.forEach((n) => { here[n] = true; }); return names; });
  vi.spyOn(envVarsApi, 'get').mockImplementation(async () => ({ variables: Object.keys(here).map((k) => ({ key: k, value: here[k] ? 'x' : '', is_sensitive: true })) }) as any);
  vi.spyOn(connectionsApi, 'keys').mockImplementation(async () => ({ keys: Object.entries(here).map(([name, filled_in]) => ({ name, filled_in })) }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); useProjectStore.setState({ currentProject: null }); });

function Form({ start = 'ANTHROPIC_API_KEY', type = 'anthropic' }: { start?: string; type?: string }) {
  const [value, setValue] = useState(start);
  const [note, setNote] = useState('');
  return <><input aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} /><output>{value}</output>
    <SavedKeyField projectId="p" componentType={type} field="api_key_env_var" value={value} onChange={setValue} /></>;
}
const show = (what = <Form />) => render(<QueryClientProvider client={new QueryClient()}>{what}</QueryClientProvider>);
const settled = () => new Promise((r) => setTimeout(r, 40));
const offer = () => screen.queryByRole('button', { name: 'Copy it here' });

it('offers a missing key that Dagster+ has, and reads as set once copied', async () => {
  show();
  fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'typed' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Copy it here' }));
  expect(screen.getByText(/On Dagster\+/).textContent).toContain('(serverless)');
  await waitFor(() => expect(offer()).toBeNull());
  expect(bring).toHaveBeenCalledWith('p', 'serverless', ['ANTHROPIC_API_KEY'], true);
  expect(screen.queryByText(/is still empty/)).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>('Note').value).toBe('typed');
});

it('fills in the name where the field was still empty, and only offers that very name', async () => {
  plus = { serverless: [key('MY_STRIPE_API_KEY'), key('STRIPE_API_KEY', { for_local: false })] };
  show(<Form start="" type="x.StripeIngestionComponent" />);
  const button = await screen.findByRole('button', { name: 'Copy it here' });
  expect(screen.getByText('STRIPE_API_KEY')).toBeTruthy();
  expect(screen.getByText(/isn’t marked for local use/)).toBeTruthy();
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('STRIPE_API_KEY'));
});

it('steps aside for a key that is being pasted', async () => {
  plus = { serverless: [key('STRIPE_API_KEY')] };
  show(<Form start="" type="stripe" />);
  await screen.findByRole('button', { name: 'Copy it here' });
  fireEvent.change(screen.getByPlaceholderText('Paste it here'), { target: { value: 'made-up' } });
  expect(offer()).toBeNull();
});

it.each<[string, () => void]>([
  ['no deployment has it', () => { plus = { serverless: [key('ANOTHER')] }; }],
  ['its value can’t be seen', () => { plus = { serverless: [key('ANTHROPIC_API_KEY', { can_view: false })] }; }],
  ['the lookup fails', () => { plus = { serverless: new Error('no') }; }],
  ['the deployments can’t be listed', () => { deployments.mockRejectedValue(new Error('no')); }],
])('offers nothing when %s', async (_why, set) => {
  set();
  show();
  await screen.findByText(/is still empty/);
  await settled();
  expect(offer()).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each<[string, () => void]>([
  ['the key is here already', () => { here = { ANTHROPIC_API_KEY: true }; }],
  ['nobody is signed in', () => { vi.mocked(dagsterPlusAuthApi.session).mockResolvedValue({ signed_in: false } as any); }],
  ['it is a project on Dagster+', () => { useProjectStore.setState({ currentProject: { id: 'p', components: [], is_dagster_plus: true } as any }); }],
])('asks Dagster+ nothing when %s', async (_why, set) => {
  set();
  show();
  await settled();
  expect(offer()).toBeNull();
  expect(deployments).not.toHaveBeenCalled();
  expect(toBring).not.toHaveBeenCalled();
});

it('takes the deployment used last, and lets the person choose', async () => {
  localStorage.setItem('dd-keys-from', 'staging');
  plus = { prod: [key('ANTHROPIC_API_KEY')], staging: [key('ANTHROPIC_API_KEY')], broken: new Error('no') };
  show();
  const from = await screen.findByLabelText<HTMLSelectElement>('Deployment to copy it from');
  expect([from.value, ...[...from.options].map((o) => o.value)]).toEqual(['staging', 'prod', 'staging']);
  fireEvent.change(from, { target: { value: 'prod' } });
  fireEvent.click(screen.getByRole('button', { name: 'Copy it here' }));
  await waitFor(() => expect(bring).toHaveBeenCalledWith('p', 'prod', ['ANTHROPIC_API_KEY'], true));
  expect(localStorage.getItem('dd-keys-from')).toBe('prod');
});

it('asks each deployment once for all fields, also while a name is typed', async () => {
  show(<><Form /><Form /><EnvVarPicker projectId="p" value="ANTHROPIC_API_KEY" onChange={() => {}} suggestion="" /></>);
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Copy it here' })).toHaveLength(3));
  fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: '__name__' } });
  const name = screen.getByLabelText('Variable name');
  for (const value of ['A', 'AN', 'ANT']) fireEvent.change(name, { target: { value } });
  await settled();
  expect(deployments).toHaveBeenCalledTimes(1);
  expect(toBring).toHaveBeenCalledTimes(1);
});

it('says why it couldn’t be copied, and keeps the form', async () => {
  bring.mockRejectedValue({ response: { data: { detail: 'This project’s .env file is kept in git.' } } });
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Copy it here' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/kept in git/);
  cleanup();
  bring.mockResolvedValue([]);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Copy it here' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/doesn’t have it any more/);
});

it('works in the form of a new connection', async () => {
  plus = { serverless: [key('SLACK_TOKEN')] };
  const token = { name: 'token_env_var', label: 'Token', help: '', type: 'string', required: false, secret: true, long: false, default: null, options: null, more: false, named: true, saved: false, saves_as: 'SLACK_TOKEN' };
  vi.spyOn(connectionsApi, 'form').mockResolvedValue({ fields: [token], values: {} } as any);
  const save = vi.spyOn(connectionsApi, 'save').mockRejectedValue(new Error('stop here'));
  show(<ConnectionForm projectId="p" componentId="slack_resource" title="Connect Slack" onClose={() => {}} onSaved={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Copy it here' }));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Token').value).toBe('SLACK_TOKEN'));
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(save.mock.calls[0][1].values).toEqual({ token_env_var: { variable: 'SLACK_TOKEN' } }));
});

it('lists what else Dagster+ has, and copies only on the button', async () => {
  here = { OPENAI_API_KEY: true };
  plus = { serverless: [key('DATABASE_URL'), key('OPENAI_API_KEY'), key('HIDDEN', { can_view: false })] };
  show(<Form start="" type="x.PostgresIngestionComponent" />);
  const group = await screen.findByRole('group', { name: 'On Dagster+, not here yet' });
  expect([...group.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['DATABASE_URL']);
  expect(offer()).toBeNull();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: (group.firstChild as HTMLOptionElement).value } });
  const button = await screen.findByRole('button', { name: 'Copy it here' });
  expect(bring).not.toHaveBeenCalled();
  expect(screen.getByRole('status').textContent).toBe('');
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('DATABASE_URL'));
  expect(bring).toHaveBeenCalledWith('p', 'serverless', ['DATABASE_URL'], true);
});

function Held({ start, field = 'password', secret = true }: { start: string; field?: string; secret?: boolean }) {
  const [value, setValue] = useState(start);
  return <><output>{value}</output><KeyOrValue projectId="p" componentType="x.AcmeSinkComponent" field={field} value={value} onChange={setValue} secret={secret} /></>;
}

it('points a setting that holds the key itself to a saved key', async () => {
  here = { ACME_PASSWORD: true };
  show(<Held start="" />);
  await screen.findByRole('option', { name: 'ACME_PASSWORD' });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ACME_PASSWORD' } });
  expect(screen.getByRole('status').textContent).toBe('{{ env.ACME_PASSWORD }}');
  expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('ACME_PASSWORD');
});

it('keeps what was typed into the step until a saved key is picked', async () => {
  here = { ACME_PASSWORD: true };
  show(<Held start="hunter2" />);
  expect(screen.getByLabelText<HTMLInputElement>('password').type).toBe('password');
  fireEvent.click(screen.getByRole('button', { name: 'Use a saved key instead' }));
  expect(screen.getByRole('status').textContent).toBe('hunter2');
  await screen.findByRole('option', { name: 'ACME_PASSWORD' });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ACME_PASSWORD' } });
  expect(screen.getByRole('status').textContent).toBe('{{ env.ACME_PASSWORD }}');
});

it('leaves an address readable', () => {
  show(<Held start="" field="database_url" secret={false} />);
  expect(screen.getByLabelText<HTMLInputElement>('database url').type).toBe('text');
  expect(screen.getByRole('button', { name: 'Use a saved key instead' })).toBeTruthy();
});

it('says when a variable is there but still empty, and offers to fill it in', async () => {
  here = { ANTHROPIC_API_KEY: false };
  show(<EnvVarPicker projectId="p" value="ANTHROPIC_API_KEY" onChange={() => {}} suggestion="" />);
  await screen.findByText(/Still empty/);
  expect(screen.queryByText(/Defined in this project/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Fill it in' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Copy it here' }));
  await screen.findByText(/Defined in this project/);
});

it('copies the key of a sensor, and points the sensor to it', async () => {
  plus = { serverless: [key('EMAIL_PASSWORD')] };
  const Sensor = () => { const [v, set] = useState(''); return <><output>{v}</output><SensorKey service="email" field="password" value={v} onChange={set} /></>; };
  show(<Sensor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Copy it here' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('{{ env.EMAIL_PASSWORD }}'));
  cleanup();
  useProjectStore.setState({ currentProject: { id: 'p', components: [], is_dagster_plus: true } as any });
  const { container } = show(<Sensor />);
  expect(container.querySelector('input[type=password]')).toBeTruthy();
});

it('copies a key into a setting that is a list of keys', async () => {
  plus = { serverless: [key('SFTP_PASSWORD')] };
  const change = vi.fn();
  show(<KeysOf.Provider value={{ projectId: 'p', componentType: 'x.CopyComponent' }}>
    <SchemaValueField name="source_storage_options_env_vars" schema={{ type: 'object' }} value={{ password: 'SFTP_PASSWORD', username: 'SFTP_USER' }} onChange={change} /></KeysOf.Provider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Copy it here' }));
  await waitFor(() => expect(bring).toHaveBeenCalledWith('p', 'serverless', ['SFTP_PASSWORD'], true));
  fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'SFTP_PASSWORD' } });
  expect(change).toHaveBeenLastCalledWith({ password: 'SFTP_PASSWORD', username: 'SFTP_PASSWORD' });
});
