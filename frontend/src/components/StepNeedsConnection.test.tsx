// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { assetsApi, connectionsApi, type PipelineRecipeStep } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { StepNeedsConnection, stepInTrouble } from './StepNeedsConnection';

const step = (id: string, connection?: string, index = 0) => ({ id, index, connection, source_kind: 'sql', editable: true }) as PipelineRecipeStep;
const EMPTY = "Couldn't read the data step prep starts from: SHOP_DB has no value yet.";
const ready = vi.fn();
const show = (error = EMPTY, s = step('prep', 'shop')) => render(
  <QueryClientProvider client={new QueryClient()}><StepNeedsConnection projectId="p" componentId="load" step={s} error={error} onReady={ready} /></QueryClientProvider>);

beforeEach(() => {
  ready.mockClear();
  const resource = (key: string) => ({ id: key, component_type: 'x.SQLUrlResourceComponent', attributes: { resource_key: key } });
  useProjectStore.setState({ currentProject: { id: 'p', components: [resource('shop'), resource('copy')] } as any, loadProject: vi.fn().mockResolvedValue(undefined) as any });
  vi.spyOn(connectionsApi, 'list').mockResolvedValue({ connections: [{ connection: 'shop', step: 'shop', catalog_id: 'sql_url_resource', keys: [], used_by: [] }] } as any);
  vi.spyOn(connectionsApi, 'form').mockResolvedValue({ fields: [], values: {} } as any);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('a step that has no working connection', () => {
  it('offers to fill in the one it has', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Fill it in' }));
    await waitFor(() => expect(connectionsApi.form).toHaveBeenCalledWith('p', 'sql_url_resource', 'shop', undefined));
  });

  it('takes another one and loads the rows', async () => {
    const use = vi.spyOn(assetsApi, 'useStepConnection').mockResolvedValue({} as any);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Use another connection' }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'copy' } });
    await waitFor(() => expect(ready).toHaveBeenCalled());
    expect(use).toHaveBeenCalledWith('p', 'load', 0, 'copy');
  });

  it('shows the choices at once when the connection is gone', async () => {
    show("Couldn't read the data step prep starts from: this project has no connection named 'old'", step('prep', 'old'));
    expect(await screen.findByText('There is no connection “old” here')).toBeTruthy();
    expect(screen.getByRole('combobox')).toBeTruthy();
  });

  it('only steps in when the connection is the problem', () => {
    const steps = [step('first', 'shop'), step('prep', 'shop', 1), step('file', undefined, 2)];
    expect(stepInTrouble(EMPTY, steps)?.id).toBe('prep');
    expect(stepInTrouble('Step first, which this step reads, failed: SHOP_DB has no value yet.', steps)?.id).toBe('first');
    expect(stepInTrouble('Step first, which this step reads, failed: no column "x"', steps)).toBeUndefined();
    expect(stepInTrouble("Couldn't read the data step file starts from: no such file", steps)).toBeUndefined();
    expect(stepInTrouble(null, steps)).toBeUndefined();
  });
});
