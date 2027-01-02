import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, ExternalLink, Loader2, Package, Plus, Search, X } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { cardText, findComponents, groupOf, groupsOf, commonFirst, isCommon, plainData, setUpOn } from '@/lib/componentGroups';
import { API_BASE } from '@/services/api';
import { addLive } from '../lib/addLive';
import { installViaCli } from '../lib/installViaCli';
import { componentVersionNote, useLibraryVersion, type LibraryVersionStatus } from '../lib/libraryVersion';
import { fieldWords } from '../lib/stepForm';
import { CardIcon, GroupIcon, type PickableCard } from './ComponentCards';
import { ComponentIcon } from './ComponentIcon';
import { LibraryVersionBadge, LibraryVersionBar, LibraryVersionNotice } from './LibraryVersionBar';
import { notify } from './Notifications';
import { OfflineCatalogNotice } from './OfflineCatalogNotice';
import { SimpleMarkdown } from './SimpleMarkdown';

interface LibraryItem extends PickableCard {
  category: string;
  description: string;
  version: string;
  author: string;
  tags: string[];
  vendor?: string | null;
  deprecated?: unknown;
  dependencies: { pip: string[] };
  component_url: string;
}
interface Manifest { repository: string; components: LibraryItem[] }
interface Details { readme: string; schema: any; example: string }

const FEW = 6;
const PAGE = 60;
const APPS = 8;

const ABOUT: Record<string, string> = {
  'Bring in data': 'From files, apps and databases',
  'Clean and reshape': 'Filter, join, group and tidy up tables',
  'AI and agents': 'Let a model read, write, sort and decide',
  Analyze: 'Forecasts, segments, scores and trends',
  'Check data': 'Be told when something looks wrong',
  'Send data out': 'To the apps your team works in',
  'Run and react': 'Start work on a schedule or when something happens',
  'Connections and storage': 'Sign in once and use it in every step',
  More: 'Everything else',
};

function Card({ item, status, adding, disabled, onOpen, onAdd }: {
  item: LibraryItem; status?: LibraryVersionStatus | null; adding: boolean; disabled: boolean; onOpen: () => void; onAdd: () => void;
}) {
  return (
    <div className="group relative flex rounded-lg border border-gray-200 bg-white hover:border-primary/40 hover:shadow-sm">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-start gap-3 rounded-lg p-3.5 pr-14 text-left">
        <CardIcon card={item} />
        <span className="min-w-0">
          <span className="block text-sm font-medium text-gray-900">{item.name}</span>
          <span className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-gray-500">{cardText(item)}</span>
          <span className="mt-1 block empty:hidden"><LibraryVersionBadge status={status} componentId={item.id} /></span>
        </span>
      </button>
      <button type="button" onClick={onAdd} disabled={disabled} aria-label={`Add ${item.name}`} title="Add to my project"
        className={`absolute right-3 top-3.5 inline-flex h-7 w-7 items-center justify-center rounded-md border border-gray-200 bg-white text-gray-600 hover:border-primary hover:bg-primary hover:text-white focus:opacity-100 disabled:cursor-not-allowed ${adding ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
        {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
      </button>
    </div>
  );
}

function Detail({ item, like, status, adding, disabled, onAdd, onOpen, onClose }: {
  item: LibraryItem; like: LibraryItem[]; status?: LibraryVersionStatus | null; adding: boolean; disabled: boolean;
  onAdd: () => void; onOpen: (item: LibraryItem) => void; onClose: () => void;
}) {
  const { data: details, isLoading } = useQuery({
    queryKey: ['component-details', item.id],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/templates/component/${item.id}`);
      if (!response.ok) throw new Error('Failed to fetch component details');
      return response.json() as Promise<Details>;
    },
    staleTime: 15 * 60_000,
  });
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.scrollTo?.({ top: 0 }); }, [item.id]);
  const fields = Object.entries<any>(details?.schema?.attributes ?? details?.schema?.properties ?? {});
  const asked = fields.filter(([, f]) => f?.required === true)
    .map(([name, f]) => fieldWords(name, f, true).label);
  const text = plainData((item.description ?? '').replace(/`/g, ''));
  const upgrade = componentVersionNote(status, item.id)?.kind === 'upgrade';
  const heading = 'text-xs font-semibold text-gray-900';

  return (
    <aside ref={panel} aria-label={item.name} className="flex w-[380px] flex-shrink-0 flex-col overflow-y-auto border-l border-gray-200 bg-white">
      <div className="sticky top-0 z-10 border-b border-gray-100 bg-white p-5">
        <div className="flex items-start gap-3">
          <CardIcon card={item} />
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold leading-snug text-gray-900">{item.name}</h2>
            <p className="mt-0.5 text-xs text-gray-500">{groupOf(item)}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600"><X className="h-4 w-4" /></button>
        </div>
        <button type="button" onClick={onAdd} disabled={disabled}
          className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
          {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
          {adding ? 'Opening its form…' : upgrade ? 'Update the library and add' : 'Add to my project'}
        </button>
        <p className="mt-2 text-center text-xs text-gray-500">Its form opens next. Nothing is added until you save it.</p>
      </div>

      <div className="space-y-5 p-5">
        <LibraryVersionNotice status={status} componentId={item.id} />
        <p className="text-sm leading-relaxed text-gray-700">{cardText(item)}</p>
        {(isLoading || asked.length > 0) && (
          <section>
            <h3 className={heading}>What you'll fill in</h3>
            {isLoading ? <div className="mt-2 h-4 w-40 animate-pulse rounded bg-gray-100" /> : (
              <ul className="mt-1.5 space-y-1 text-sm text-gray-600">{asked.map((a) => <li key={a}>{a}</li>)}</ul>
            )}
            {!isLoading && fields.length > asked.length && <p className="mt-1.5 text-xs text-gray-500">The other settings are optional.</p>}
          </section>
        )}
        {like.length > 0 && (
          <section>
            <h3 className={heading}>Also for {item.vendor}</h3>
            <ul className="-mx-2 mt-1">
              {like.map((l) => (
                <li key={l.id}>
                  <button type="button" onClick={() => onOpen(l)} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-gray-700 hover:bg-gray-50">
                    <span className="min-w-0 flex-1 truncate">{l.name}</span><ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-gray-400" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <details className="border-t border-gray-100 pt-4">
          <summary className="cursor-pointer text-xs font-medium text-gray-600 hover:text-gray-900">Technical details</summary>
          <div className="mt-3 space-y-4 text-xs text-gray-600">
            {text && text !== cardText(item) && <p className="leading-relaxed">{text}</p>}
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-gray-500">Name in code</dt><dd className="break-all font-mono">{item.id}</dd>
              <dt className="text-gray-500">Version</dt><dd>{item.version}</dd>
              <dt className="text-gray-500">Author</dt><dd>{item.author}</dd>
              {item.dependencies?.pip?.length > 0 && <><dt className="text-gray-500">Packages</dt><dd className="break-words">{item.dependencies.pip.join(', ')}</dd></>}
            </dl>
            {details?.example && (
              <div>
                <h4 className="font-medium text-gray-700">Example</h4>
                <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-gray-50 p-3 font-mono text-[11px] leading-relaxed">{details.example}</pre>
              </div>
            )}
            {details?.readme && (
              <details>
                <summary className="cursor-pointer font-medium text-gray-700">Full documentation</summary>
                <div className="mt-2 overflow-x-auto"><SimpleMarkdown text={details.readme} /></div>
              </details>
            )}
            <a href={item.component_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
              <ExternalLink className="h-3.5 w-3.5" /> See its code
            </a>
          </div>
        </details>
      </div>
    </aside>
  );
}

/** The Library page: everything that can be added, by what it is for. `onComponentInstalled` opens the picked one's form. */
export function CommunityTemplates({ onComponentInstalled }: { onComponentInstalled?: (componentType: string) => void } = {}) {
  const { currentProject } = useProjectStore();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<string | null>(null);
  const [app, setApp] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [wide, setWide] = useState(false);
  const { data: versionStatus } = useLibraryVersion(currentProject?.id);

  const { data: manifest, isLoading, error, refetch } = useQuery({
    queryKey: ['community-templates-manifest'],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/templates/manifest`);
      if (!response.ok) throw new Error('Failed to load community manifest');
      return response.json() as Promise<Manifest>;
    },
    staleTime: 15 * 60 * 1000,
  });

  const add = useMutation({
    mutationFn: async (item: LibraryItem) => {
      if (!currentProject) throw new Error('Open a project first.');
      if (currentProject.is_dagster_plus) { addLive(item.id); return null; }
      const response = await installViaCli(item.id, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Nothing lands on the map until its form is saved.
        body: JSON.stringify({ project_id: currentProject.id, config: {}, template_only: true }),
      }, { versionStatus, componentName: item.name, openFirst: !!onComponentInstalled });
      const body = await response.json().catch(() => ({} as any));
      if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'It could not be added.');
      return body as { component_type: string };
    },
    onSuccess: (data, item) => {
      if (!data) return;
      if (onComponentInstalled) onComponentInstalled(data.component_type);
      else notify.success(`${item.name} is ready to use in this project.`);
      void queryClient.invalidateQueries({ queryKey: ['installed-components', currentProject?.id] });
      void queryClient.invalidateQueries({ queryKey: ['library-version', currentProject?.id] });
    },
    onError: (e: Error, item) => notify.error(`${item.name} could not be added: ${e.message}`),
  });

  // Without the ones that only wrap a function in your own code: there is nothing to add.
  const all = useMemo(() => (manifest?.components ?? []).filter((c) => setUpOn(c) !== 'code' && !c.deprecated), [manifest]);
  const searching = !!query.trim();
  const close = useMemo(() => findComponents(all, query), [all, query]);
  const loose = useMemo(() => (searching ? findComponents(all, query, true) : close), [all, query, close, searching]);
  const found = wide ? loose : close;
  const groups = useMemo(() => groupsOf(found), [found]);
  const here = group && groups.some((g) => g.title === group) ? group : null;
  const inGroup = useMemo(() => (here ? found.filter((c) => groupOf(c) === here) : found), [found, here]);
  const apps = useMemo(() => {
    const count = new Map<string, { name: string; n: number; icon?: string | null }>();
    for (const c of inGroup) {
      if (!c.vendor) continue;
      const a = count.get(c.vendor) ?? { name: c.vendor, n: 0, icon: null };
      a.n += 1;
      a.icon ??= /^(si|favicon):/.test(c.icon ?? '') ? c.icon : null;
      count.set(c.vendor, a);
    }
    return [...count.values()].sort((a, b) => b.n - a.n);
  }, [inGroup]);
  const appHere = app && apps.some((a) => a.name === app) ? app : null;
  const items = useMemo(() => {
    const list = appHere ? inGroup.filter((c) => c.vendor === appHere) : inGroup;
    return searching ? list : commonFirst(list);
  }, [inGroup, appHere, searching]);
  const overview = !searching && !here && !appHere;

  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { setShown(PAGE); list.current?.scrollTo?.({ top: 0 }); }, [query, here, appHere]);

  const open = all.find((c) => c.id === openId);
  const like = useMemo(() => (open?.vendor ? commonFirst(all.filter((c) => c.vendor === open.vendor && c.id !== open.id)).slice(0, 5) : []), [all, open]);
  const cantAdd = (c: LibraryItem) => add.isPending || !currentProject || componentVersionNote(versionStatus, c.id)?.kind === 'unreleased';
  const pick = (title: string | null) => { setGroup(title); setApp(null); };
  const grid = (cards: LibraryItem[]) => (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(270px,1fr))] gap-3">
      {cards.map((c) => (
        <Card key={c.id} item={c} status={versionStatus} adding={add.isPending && add.variables?.id === c.id} disabled={cantAdd(c)} onOpen={() => setOpenId(c.id)} onAdd={() => add.mutate(c)} />
      ))}
    </div>
  );
  const more = 'mt-4 w-full rounded-md border border-gray-200 bg-white py-2 text-sm text-gray-700 hover:bg-gray-50';
  const rail = (on: boolean) => `flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm ${on ? 'bg-primary/10 font-medium text-primary' : 'text-gray-700 hover:bg-gray-100'}`;

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-8 text-center">
        <Package className="mb-3 h-10 w-10 text-gray-300" />
        <h3 className="text-base font-semibold text-gray-900">The library couldn't be loaded</h3>
        <p className="mt-1 max-w-sm text-sm text-gray-600">It is read from the internet. Check your connection and try again.</p>
        <button type="button" onClick={() => void refetch()} className="mt-4 rounded-md border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-50">Try again</button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-gray-50">
      <div className="flex-shrink-0 space-y-2 border-b border-gray-200 bg-white px-6 py-4">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex min-w-[280px] max-w-2xl flex-1 items-center gap-2 rounded-lg border border-gray-300 px-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20">
            <Search className="h-4 w-4 flex-shrink-0 text-gray-400" aria-hidden />
            <input value={query} onChange={(e) => { if (!searching) pick(null); setQuery(e.target.value); setWide(false); }} aria-label="Search the library"
              placeholder="What do you want to do? Try “Slack”, “remove duplicates” or “forecast”" className="min-w-0 flex-1 bg-transparent py-2.5 text-sm outline-none" />
            {query && <button type="button" onClick={() => setQuery('')} aria-label="Clear the search" className="rounded p-0.5 text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>}
          </div>
          <LibraryVersionBar compact className="ml-auto" components={manifest?.components} onSelectComponent={setOpenId} />
        </div>
        <OfflineCatalogNotice />
      </div>

      <div className="flex min-h-0 flex-1">
        <nav aria-label="Kinds" className="w-60 flex-shrink-0 space-y-0.5 overflow-y-auto border-r border-gray-200 bg-white p-3">
          <button type="button" aria-pressed={!here} onClick={() => pick(null)} className={rail(!here)}>
            <GroupIcon group="" /> <span className="flex-1">Everything</span>
            <span className="text-xs font-normal tabular-nums text-gray-500">{isLoading ? '' : found.length.toLocaleString()}</span>
          </button>
          {groups.map((g) => (
            <button key={g.title} type="button" aria-pressed={here === g.title} onClick={() => pick(g.title)} className={rail(here === g.title)}>
              <GroupIcon group={g.title} /> <span className="flex-1">{g.title}</span>
              <span className="text-xs font-normal tabular-nums text-gray-500">{g.count.toLocaleString()}</span>
            </button>
          ))}
        </nav>

        <div ref={list} className="min-w-0 flex-1 overflow-y-auto px-6 py-5">
          {isLoading ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(270px,1fr))] gap-3">
              {Array.from({ length: 12 }, (_, i) => <div key={i} className="h-20 animate-pulse rounded-lg bg-gray-200/60" />)}
            </div>
          ) : (
            <>
              {(here || searching) && (
                <div className="mb-3">
                  <h2 className="text-lg font-semibold text-gray-900">{here ?? `Results for “${query.trim()}”`}</h2>
                  {here && !searching && <p className="text-sm text-gray-500">{ABOUT[here]}</p>}
                </div>
              )}
              {apps.length > 1 && (
                <div className="mb-5 flex flex-wrap gap-1.5" role="group" aria-label="Apps">
                  {[...apps.slice(0, APPS), ...apps.slice(APPS).filter((a) => a.name === appHere)].map((a) => (
                    <button key={a.name} type="button" aria-pressed={appHere === a.name} onClick={() => setApp(appHere === a.name ? null : a.name)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${appHere === a.name ? 'border-primary bg-primary/10 font-medium text-primary' : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300'}`}>
                      {a.icon && <ComponentIcon icon={a.icon} title={a.name} size={13} />} {a.name}
                      {appHere === a.name && <X className="h-3 w-3" />}
                    </button>
                  ))}
                </div>
              )}
              {overview ? (
                <div className="space-y-8">
                  {groups.map((g) => {
                    const its = commonFirst(all.filter((c) => groupOf(c) === g.title));
                    return (
                      <section key={g.title} aria-label={g.title}>
                        <div className="mb-2.5 flex items-end justify-between gap-4">
                          <div>
                            <h2 className="text-base font-semibold text-gray-900">{g.title}</h2>
                            <p className="text-sm text-gray-500">{ABOUT[g.title]}</p>
                          </div>
                          {g.count > FEW && <button type="button" onClick={() => pick(g.title)} className="flex-shrink-0 text-sm text-primary hover:underline">See all {g.count.toLocaleString()}</button>}
                        </div>
                        {grid(its.slice(0, FEW))}
                      </section>
                    );
                  })}
                </div>
              ) : items.length === 0 ? (
                <div className="py-16 text-center">
                  <p className="text-sm text-gray-700">Nothing matches “{query.trim()}”.</p>
                  <p className="mt-1 text-sm text-gray-500">Try the name of an app, or what you want to happen to your data.</p>
                </div>
              ) : searching || appHere || !items.some(isCommon) ? grid(items.slice(0, shown)) : (
                <>
                  <h3 className="mb-2 text-xs font-medium text-gray-500">Common</h3>
                  {grid(items.filter(isCommon))}
                  {items.some((c) => !isCommon(c)) && <h3 className="mb-2 mt-7 text-xs font-medium text-gray-500">All the others</h3>}
                  {grid(items.filter((c) => !isCommon(c)).slice(0, shown))}
                </>
              )}
              {!overview && items.length > shown && <button type="button" onClick={() => setShown((n) => n + PAGE)} className={more}>Show more</button>}
              {searching && !here && !appHere && items.length <= shown && loose.length > found.length && (
                <button type="button" onClick={() => setWide(true)} className={more}>Show {loose.length - found.length} more that only mention it</button>
              )}
            </>
          )}
        </div>

        {open && (
          <Detail item={open} like={like} status={versionStatus} adding={add.isPending && add.variables?.id === open.id} disabled={cantAdd(open)}
            onAdd={() => add.mutate(open)} onOpen={(c) => setOpenId(c.id)} onClose={() => setOpenId(null)} />
        )}
      </div>
    </div>
  );
}
