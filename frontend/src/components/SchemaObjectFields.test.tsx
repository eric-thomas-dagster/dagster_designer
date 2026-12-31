// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { KeysOf, SchemaValueField } from './SchemaObjectFields';

afterEach(cleanup);

// The shape static_site_publish's schema gives `protection` (trimmed).
const protection = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['password', 'signin', 'managed'] },
    password_env_var: {
      type: 'string', label: 'Password env var', default: 'SITE_PASSWORD', 'ui:widget': 'env_var',
      'x-dagster-visible-when': { field: 'mode', values: ['password'] },
    },
    managed_by: { type: 'string', label: 'Managed by', 'x-dagster-visible-when': { field: 'mode', values: ['managed'] } },
    signin: {
      type: 'object', label: 'Sign-in',
      'x-dagster-visible-when': { field: 'mode', values: ['signin'] },
      properties: {
        allowed_email_domains: { type: 'array', items: { type: 'string' }, label: 'Allowed email domains' },
        session_hours: { type: 'integer', label: 'Session hours', default: 12 },
      },
    },
  },
};

function Harness({ schema, initial, onValue }: { schema: any; initial?: any; onValue: (v: any) => void }) {
  const [value, setValue] = useState<any>(initial);
  return <SchemaValueField schema={schema} value={value} onChange={(v) => { setValue(v); onValue(v); }} />;
}

describe('SchemaValueField: nested object with mode-dependent fields', () => {
  it('renders mode as a picker and shows only the chosen mode\'s fields', () => {
    let last: any;
    render(<Harness schema={protection} onValue={(v) => { last = v; }} />);
    expect(screen.queryByText('Password env var')).toBeNull();
    expect(screen.queryByText('Sign-in')).toBeNull();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'password' } });
    expect(screen.getByText('Password env var')).toBeTruthy();
    expect(screen.queryByText('Managed by')).toBeNull();
    expect(last).toEqual({ mode: 'password' });

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'signin' } });
    expect(screen.queryByText('Password env var')).toBeNull();
    // protection.signin is itself an object: real fields, not a JSON box.
    expect(screen.getByText('Allowed email domains')).toBeTruthy();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '24' } });
    expect(last).toEqual({ mode: 'signin', signin: { session_hours: 24 } });
  });
});

describe('KeyValueEditor via SchemaValueField', () => {
  it('edits a string map as rows', () => {
    let last: any;
    const schema = { type: 'object', additionalProperties: { type: 'string' } };
    render(<Harness schema={schema} initial={{ A: 'B' }} onValue={(v) => { last = v; }} />);
    expect((screen.getAllByLabelText('Key')[0] as HTMLInputElement).value).toBe('A');

    fireEvent.click(screen.getByText('+ Add entry'));
    const keys = screen.getAllByLabelText('Key');
    const values = screen.getAllByLabelText('Value');
    fireEvent.change(keys[1], { target: { value: 'DAGSTER_CHAT_API_TOKEN' } });
    fireEvent.change(values[1], { target: { value: 'DAGSTER_CHAT_API_TOKEN' } });
    expect(last).toEqual({ A: 'B', DAGSTER_CHAT_API_TOKEN: 'DAGSTER_CHAT_API_TOKEN' });

    fireEvent.click(screen.getAllByLabelText('Remove row')[0]);
    expect(last).toEqual({ DAGSTER_CHAT_API_TOKEN: 'DAGSTER_CHAT_API_TOKEN' });
  });
});

describe('keys inside a nested block', () => {
  const schema = { type: 'object', properties: { password_env_var: { type: 'string', 'ui:widget': 'env_var' }, token: { type: 'string', 'ui:widget': 'password' } } };
  it('are picked from the saved ones in a project on this computer, and typed in elsewhere', () => {
    const fields = (keys: { projectId: string; componentType: string } | null) => render(
      <QueryClientProvider client={new QueryClient()}><KeysOf.Provider value={keys}><SchemaValueField schema={schema} value={{ password_env_var: 'A' }} onChange={() => {}} /></KeysOf.Provider></QueryClientProvider>);
    const { container, unmount } = fields(null);
    expect(container.querySelectorAll('select')).toHaveLength(0);
    expect(container.querySelector('input[type=password]')).toBeTruthy();
    unmount();
    expect(fields({ projectId: '', componentType: 'x.AcmeComponent' }).container.querySelectorAll('select')).toHaveLength(2);
  });
});
