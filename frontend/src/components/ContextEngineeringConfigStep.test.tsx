// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { ContextEngineeringConfigStep } from './ContextEngineeringConfigStep';

vi.mock('./TextSamplePreviewPanel', () => ({ TextSamplePreviewPanel: () => null }));
vi.mock('./DocumentSourcePicker', () => ({ DocumentSourcePicker: ({ onPick }: { onPick: (key: string) => void }) => <button onClick={() => onPick('site')}>Pick the site</button> }));
afterEach(cleanup);
const show = (type: string) => {
  useProjectStore.setState({ currentProject: { id: 'p', components: [], graph: { nodes: [{ id: 'site', data: { asset_key: 'site', component_type: type } }], edges: [] } } as any });
  render(<QueryClientProvider client={new QueryClient()}><ContextEngineeringConfigStep componentType="context_engineering_pipeline" onDone={() => {}} onClose={() => {}} /></QueryClientProvider>);
};
const build = () => screen.getByRole('button', { name: 'Build knowledge base' }) as HTMLButtonElement;

it('first only asks where the text is, and fills in the rest', () => {
  show('sitemap_crawler_ingestion');
  expect(screen.queryByText('More options')).toBeNull();
  screen.getByText('Pick where the text comes from.');
  fireEvent.click(screen.getByText('Pick the site'));
  screen.getByText(/Repeats are left out\. Kept in this project\./);
  expect(screen.getByText('ID column').closest('details')).toBeTruthy();
  expect(build().disabled).toBe(false);
});

it('asks for the columns of a table, and says what is missing under More options', () => {
  show('dataframe_from_csv');
  fireEvent.click(screen.getByText('Pick the site'));
  expect(screen.getByText('ID column').closest('details')).toBeNull();
  screen.getByText('Pick the text column and the ID column.');
  fireEvent.change(screen.getByPlaceholderText('ticket_id'), { target: { value: 'id' } });
  fireEvent.change(screen.getByPlaceholderText('body'), { target: { value: 'text' } });
  expect(build().disabled).toBe(false);
  fireEvent.click(screen.getByLabelText('Sort passages into categories'));
  screen.getByText(/It is under More options/);
  expect(build().disabled).toBe(true);
});
