import { describe, it, expect } from 'vitest';
import { DOCUMENT_SOURCES, buildSource, freeName, initialValues, knownColumns, parseRepo, sourceProblem, takenNames, visibleFields } from './documentSources';

const src = (id: string) => DOCUMENT_SOURCES.find((s) => s.id === id)!;
const make = (id: string, v: Record<string, string>, taken: string[] = []) => buildSource(src(id), { ...initialValues(src(id)), ...v }, new Set(taken));

describe('names for new steps', () => {
  const project = { components: [{ id: 'x1', attributes: { asset_name: 'docs_graph' } }], graph: { nodes: [{ id: 'n', data: { asset_key: 'docs_graph_2' } }] } };
  it('never suggests one that would replace another step', () => {
    expect(freeName('docs_graph', takenNames(project))).toBe('docs_graph_3');
    expect(freeName('docs_kb', takenNames(project))).toBe('docs_kb');
  });
});

describe('document sources', () => {
  it('crawls from a page, or reads a sitemap', () => {
    expect(make('website', { url: 'docs.example.com/guide' })).toEqual({
      name: 'docs_example_com_pages', asset_name: 'docs_example_com_pages', group_name: 'knowledge', start_urls: 'https://docs.example.com/guide', max_pages: 100, strip_boilerplate: true,
    });
    expect(make('website', { url: 'https://example.com/sitemap.xml', include: '/docs/' })).toMatchObject({ sitemap_url: 'https://example.com/sitemap.xml', include_patterns: '/docs/' });
    expect(make('website', { url: 'https://example.com/sitemap.xml' })).not.toHaveProperty('start_urls');
  });

  it('reads a repository from its name or address', () => {
    for (const t of ['dagster-io/dagster', 'https://github.com/dagster-io/dagster', 'github.com/dagster-io/dagster.git', 'https://github.com/dagster-io/dagster/tree/master/docs']) {
      expect(parseRepo(t)).toEqual({ owner: 'dagster-io', repo: 'dagster' });
    }
    expect(parseRepo('dagster')).toBeNull();
    expect(sourceProblem(src('github'), { ...initialValues(src('github')), repo: 'dagster' })).toMatch(/owner\/name/);
    expect(make('github', { repo: 'a/b' })).toMatchObject({ owner: 'a', repo: 'b', resources: 'files', files_source: 'archive' });
    expect(make('github', { repo: 'a/b', what: 'issues,prs' })).not.toHaveProperty('files_source');
  });

  it('uses a connection in place of a login', () => {
    const notion = src('notion');
    expect(make('notion', {})).toMatchObject({ search_shared: true, api_key_env_var: 'NOTION_API_KEY' });
    const picked = make('notion', { connection: 'notion', database: 'db1' });
    expect(picked).toMatchObject({ resource_key: 'notion', database_id: 'db1' });
    expect(picked).not.toHaveProperty('api_key_env_var');
    expect(picked).not.toHaveProperty('search_shared');
    expect(visibleFields(notion, { connection: 'notion' }).map((f) => f.key)).toEqual(['connection', 'database']);
    expect(sourceProblem(notion, { connection: 'notion', token: '' })).toBeNull();
  });

  it('takes a Drive or Confluence address as pasted', () => {
    expect(make('google_drive', { folder: 'https://drive.google.com/drive/folders/1AbC-d_9?usp=sharing', key: 'k.json' })).toMatchObject({ drive_folder_id: '1AbC-d_9' });
    expect(make('confluence', { site: 'acme.atlassian.net/wiki/spaces/ENG', space: 'ENG' })).toMatchObject({ base_url: 'https://acme.atlassian.net', asset_name: 'eng_pages' });
  });

  it('gives every new source its own name', () => {
    expect(make('csv', { path: 'C:\\data\\2024 tickets.csv' }, ['source_2024_tickets']).asset_name).toBe('source_2024_tickets_2');
  });

  it('knows the columns before the step has run', () => {
    expect(knownColumns('dagster_community_components.SitemapCrawlerIngestionComponent')).toEqual(['doc_id', 'content', 'title', 'url']);
    expect(knownColumns('dagster_community_components.DataframeFromCsvComponent')).toEqual([]);
    expect(knownColumns(null)).toEqual([]);
  });
});
