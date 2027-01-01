// Simple mode: plain words and a shorter, grouped sidebar for people who have never used Dagster, Python or dbt.
// It only changes wording and layout. Routes, tab ids and everything sent to the backend stay the same.

export const SIMPLE_MODE_KEY = 'designer:simple-mode';
export const SHOW_ADVANCED_KEY = 'designer:show-advanced';
export const SIMPLE_MODE_EVENT = 'designer-simple-mode-changed';

/** Keys an earlier version of Designer writes on first use. If any is already there, this person used Designer before
 *  Simple mode existed, so they keep the view they know. */
const EXISTING_USER_KEYS = [
  'designer:last-seen-version',
  'designer:settings-tab',
  'nav.collapsed',
  'componentsSidebar.collapsed',
  'addComponentBanner.collapsed',
  'runsPanel.topPct',
];

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function storage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Whether Simple mode is on. The first time this runs it decides once (on for new people, off for anyone who used
 *  Designer before) and saves that, so the answer never flips later when other keys get written. */
export function resolveSimpleMode(s: StorageLike | null = storage()): boolean {
  if (!s) return true;
  try {
    const raw = s.getItem(SIMPLE_MODE_KEY);
    if (raw === '1') return true;
    if (raw === '0') return false;
    const existing = EXISTING_USER_KEYS.some((k) => s.getItem(k) !== null);
    const on = !existing;
    s.setItem(SIMPLE_MODE_KEY, on ? '1' : '0');
    return on;
  } catch {
    return true;
  }
}

export function setSimpleMode(on: boolean, s: StorageLike | null = storage()): void {
  try {
    s?.setItem(SIMPLE_MODE_KEY, on ? '1' : '0');
  } catch {
    // Still applies for this session.
  }
  notify();
}

/** Whether the advanced tabs (Code, dbt, Dagster+ deployment controls) show while in Simple mode. Off by default. */
export function getShowAdvanced(s: StorageLike | null = storage()): boolean {
  try {
    return s?.getItem(SHOW_ADVANCED_KEY) === '1';
  } catch {
    return false;
  }
}

export function setShowAdvanced(on: boolean, s: StorageLike | null = storage()): void {
  try {
    s?.setItem(SHOW_ADVANCED_KEY, on ? '1' : '0');
  } catch {
    // Still applies for this session.
  }
  notify();
}

function notify() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SIMPLE_MODE_EVENT));
}

// ---- Wording ----------------------------------------------------------------------------------------------------

/** The Dagster word and the plain word Simple mode shows instead. Only for labels people read; never for ids. */
const PLAIN_WORDS: Record<string, string> = {
  Materialize: 'Run',
  'Materialize all': 'Run all',
  'Materialize selected': 'Run selected',
  Materializing: 'Running',
  Materialized: 'Built',
  'Last materialized': 'Last run',
  'Never materialized': 'Never run',
  Asset: 'Table or file',
  Assets: 'Tables & files',
  asset: 'table or file',
  assets: 'tables and files',
};

/** What a component is, in words: "x.DataframeFromCsvComponent" -> "Dataframe from csv". Used under a step's own name. */
export function componentTypeWords(type: string): string {
  const cls = (type.split('.').pop() || type).replace(/Component$/, '');
  const words = cls.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').trim();
  return words ? words[0].toUpperCase() + words.slice(1).split(' ').map((w) => (/^[A-Z0-9]{2,}$/.test(w) ? w : w.toLowerCase())).join(' ') : type;
}

const CATEGORY_WORDS: Record<string, string> = {
  io_manager: 'IO Managers', ai: 'AI', ml: 'Machine learning', dlt: 'dlt', dbt: 'dbt', reverse_etl: 'Send data out', sink: 'Save data',
  sinks: 'Save data', etl: 'ETL', transformation: 'Clean & reshape', transforms: 'Clean & reshape', integration: 'Apps & services', iot: 'IoT',
};

/** A component category as people would say it: "reverse_etl" -> "Send data out" ("Reverse ETL" outside Simple mode). */
export function categoryLabel(category: string, simple: boolean): string {
  const key = category.toLowerCase().replace(/-/g, '_');
  if (simple && CATEGORY_WORDS[key]) return CATEGORY_WORDS[key];
  if (key === 'io_manager') return 'IO Managers';
  return category.split(/[_-]/).map((w) => (/^(ai|ml|etl|elt|io|api|iot|sql)$/i.test(w) ? w.toUpperCase() : /^(dlt|dbt)$/i.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
}

/** The label to show: the plain word in Simple mode, the Dagster word otherwise. Unknown labels come back unchanged. */
export function plainLabel(label: string, simple: boolean): string {
  if (!simple) return label;
  return PLAIN_WORDS[label] ?? label;
}

// ---- Sidebar ----------------------------------------------------------------------------------------------------

export type NavGroupId = 'top' | 'sources' | 'steps' | 'outputs' | 'schedule' | 'checks' | 'runs' | 'advanced';

export const NAV_GROUP_LABELS: Record<NavGroupId, string> = {
  top: '',
  sources: 'Sources',
  steps: 'Steps',
  outputs: 'Outputs',
  schedule: 'Schedule',
  checks: 'Checks & alerts',
  runs: 'Run history',
  advanced: 'Advanced',
};

interface NavMeta {
  /** Label in the normal view. */
  label: string;
  /** Label in Simple mode, if different. */
  simpleLabel?: string;
  /** One line, shown on hover in both views. */
  description: string;
  group: NavGroupId;
}

/** Every sidebar tab, keyed by its (unchanged) tab id. */
export const NAV_META: Record<string, NavMeta> = {
  home: {
    label: 'Today',
    description: 'What happened in this project, what waits for you, and what needs a look.',
    group: 'top',
  },
  assets: {
    label: 'Assets',
    simpleLabel: 'Map',
    description: 'A map of every table, file and model in this project and how each one feeds the next.',
    group: 'top',
  },
  catalog: {
    label: 'Catalog',
    description: 'Every table, file and model in one list to search, sort and open, including the ones in databases you watch.',
    group: 'top',
  },
  templates: {
    label: 'Templates',
    description: 'Whole pipelines to start from, like making shorts from a video. Fill in a few things and it is yours.',
    group: 'top',
  },
  ingestions: {
    label: 'Ingestions',
    description: 'Bring data in from apps, databases, files and APIs.',
    group: 'sources',
  },
  agents: {
    label: 'Agents',
    description: 'AI that works something out by itself, or an agentic pipeline: AI steps in the order you choose.',
    group: 'steps',
  },
  library: {
    label: 'Library',
    description: 'Browse ready-made building blocks and add them to the project.',
    group: 'advanced',
  },
  dbt: {
    label: 'dbt',
    description: 'SQL models, tests and sources from a dbt project.',
    group: 'advanced',
  },
  activate: {
    label: 'Activate',
    description: 'Send finished data out to other tools: CRMs, ad platforms, spreadsheets, email.',
    group: 'outputs',
  },
  branding: {
    label: 'Branding',
    description: 'Your colors, logo, font and templates, set once for every email, page, chart and slide.',
    group: 'outputs',
  },
  apps: {
    label: 'Apps',
    description: 'Pages this project puts online for people to use: report apps, dashboards and chats.',
    group: 'outputs',
  },
  primitives: {
    label: 'Automation',
    simpleLabel: 'Schedules & triggers',
    description: 'Pipelines, and the schedules and triggers that start them.',
    group: 'schedule',
  },
  monitors: {
    label: 'Monitors',
    description: 'Watch data for problems like late updates, missing rows or bad values, even in a database nothing here fills.',
    group: 'checks',
  },
  alerts: {
    label: 'Alerts',
    description: 'Get told by email, Slack or elsewhere when something fails or a monitor trips.',
    group: 'checks',
  },
  runs: {
    label: 'Runs',
    description: 'Every time something ran: what ran, when, and whether it worked.',
    group: 'runs',
  },
  insights: {
    label: 'Usage',
    description: 'Cost, usage and reliability over time, from Dagster+.',
    group: 'advanced',
  },
  code: {
    label: 'Code',
    description: 'The project files Designer writes for you, if you want to read or edit them directly.',
    group: 'advanced',
  },
  resources: {
    label: 'Connections',
    description: 'Accounts and databases, like Slack or Snowflake: set each up once and use it in any step.',
    group: 'sources',
  },
};

const GROUP_ORDER: NavGroupId[] = ['top', 'sources', 'steps', 'outputs', 'schedule', 'checks', 'runs', 'advanced'];

export interface NavItemLike {
  value: string;
  label: string;
}

export interface NavGroup<T extends NavItemLike> {
  id: NavGroupId;
  /** Empty for the ungrouped view and the top group. */
  heading: string;
  items: T[];
}

/** The sidebar as groups. Outside Simple mode it is today's flat list, in today's order, as one unlabelled group.
 *  In Simple mode tabs get plain labels and headings, and the advanced ones show only when `showAdvanced` is on (dbt also when the project has some). */
export function buildNavGroups<T extends NavItemLike>(
  items: T[],
  opts: { simple: boolean; showAdvanced: boolean; hasDbt?: boolean },
): NavGroup<T>[] {
  if (!opts.simple) {
    return [{ id: 'top', heading: '', items: items.map((i) => ({ ...i, label: NAV_META[i.value]?.label ?? i.label })) }];
  }
  const groups = new Map<NavGroupId, T[]>();
  for (const item of items) {
    const meta = NAV_META[item.value];
    // Somebody whose project has dbt in it looks for that page first; to anybody else the word says nothing.
    const group: NavGroupId = item.value === 'dbt' && opts.hasDbt ? 'top' : meta?.group ?? 'steps';
    if (group === 'advanced' && !opts.showAdvanced) continue;
    const label = meta?.simpleLabel ?? meta?.label ?? item.label;
    groups.set(group, [...(groups.get(group) ?? []), { ...item, label }]);
  }
  return GROUP_ORDER.filter((g) => groups.has(g)).map((g) => ({ id: g, heading: NAV_GROUP_LABELS[g], items: groups.get(g)! }));
}

export function navDescription(value: string): string | undefined {
  return NAV_META[value]?.description;
}
