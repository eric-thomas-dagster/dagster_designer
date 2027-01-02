import { expect, it } from 'vitest';
import { bringsDataIn, categoriesOf, isFed } from './sources';

const P = 'dagster_community_components.';
const known = categoriesOf([{ id: 'dataframe_from_csv', category: 'source' }, { id: 'duckdb_query_reader', category: 'source' }, { id: 'slack_resource', category: 'resource' }, { id: 'hubspot_ingestion', category: 'ingestion' }, { id: 'fivetran_assets', category: 'integration' }]);

it('a file that is read counts, a connection to Slack does not', () => {
  expect(['DataframeFromCsvComponent', 'HubSpotIngestionComponent', 'FivetranAssetsComponent', 'SlackResourceComponent'].map((c) => bringsDataIn(P + c, known))).toEqual([true, true, true, false]);
});

it('reading a table this project made brings nothing in', () => {
  const c = { id: 'weekly', component_type: `${P}DuckDBQueryReaderComponent`, attributes: {} } as any;
  const graph = { nodes: [{ id: 'weekly' }, { id: 'best' }], edges: [{ source: 'best', target: 'weekly' }] };
  expect([bringsDataIn(c.component_type, known, isFed(c, graph)), bringsDataIn(c.component_type, known, isFed(c, { nodes: [], edges: [] }))]).toEqual([false, true]);
  expect(isFed({ ...c, attributes: { deps: ['best'] } }, { nodes: [], edges: [] })).toBe(true);
});

it('a part the library does not know goes by its name', () => {
  expect([bringsDataIn('mine.components.OrdersIngestComponent', known), bringsDataIn('mine.components.TidyUp', known)]).toEqual([true, false]);
});
