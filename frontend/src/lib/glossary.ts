// Plain-words explanations of the Dagster, Python and dbt terms Designer shows most. Used by <Term> for hover tooltips.
// Write each one for an analyst who has never used Dagster: one or two short sentences, no other jargon.

export interface GlossaryEntry {
  /** The word as shown in the app. */
  term: string;
  /** What it means, in plain words. */
  plain: string;
}

export const GLOSSARY = {
  asset: {
    term: 'Asset',
    plain: 'A table, file, report or model that this project makes and keeps up to date. Each box on the graph is one.',
  },
  materialize: {
    term: 'Materialize',
    plain: 'Run the steps that build a table or file, so it holds fresh data. Simple mode calls this Run.',
  },
  run: {
    term: 'Run',
    plain: 'One go at building one or more tables or files. Each run has a log showing what happened and whether it worked.',
  },
  partition: {
    term: 'Partition',
    plain: 'A slice of a table, usually one day, month or region, that can be built or rebuilt on its own instead of all at once.',
  },
  backfill: {
    term: 'Backfill',
    plain: 'Building many past slices (partitions) in one go, for example every day of last year.',
  },
  schedule: {
    term: 'Schedule',
    plain: 'Runs something automatically at set times, like every morning at 6.',
  },
  sensor: {
    term: 'Sensor',
    plain: 'A trigger that watches for something, like a new file or an upstream change, and starts a run when it happens.',
  },
  job: {
    term: 'Job',
    plain: 'A named set of steps that run together, which a schedule or trigger can start.',
  },
  asset_check: {
    term: 'Asset check',
    plain: 'A test on a table or file, like no empty values or at least 100 rows, that runs after it is built.',
  },
  resource: {
    term: 'Resource',
    plain: 'A shared connection or setting, like a database login, that many steps reuse so you only set it up once.',
  },
  component: {
    term: 'Component',
    plain: 'A ready-made building block, like a Stripe import or a join, that you configure with a form instead of code.',
  },
  lineage: {
    term: 'Lineage',
    plain: 'Where data comes from and where it goes: the lines between boxes on the graph.',
  },
  upstream: {
    term: 'Upstream',
    plain: 'The tables or files something is built from. Downstream is everything built from it.',
  },
  freshness: {
    term: 'Freshness',
    plain: 'How recently a table or file was updated, and whether that is recent enough.',
  },
  code_location: {
    term: 'Code location',
    plain: 'One deployable project in Dagster. Most people only ever have one, and Designer manages it for you.',
  },
  yaml: {
    term: 'YAML',
    plain: 'A plain-text settings file format. Designer writes these files for you from the forms you fill in.',
  },
  dbt: {
    term: 'dbt',
    plain: 'A popular tool for writing data transformations as SQL. Designer can show and run dbt models alongside everything else.',
  },
} satisfies Record<string, GlossaryEntry>;

export type GlossaryKey = keyof typeof GLOSSARY;

export function isGlossaryKey(name: string): name is GlossaryKey {
  return Object.prototype.hasOwnProperty.call(GLOSSARY, name);
}

/** The entry for a term, or undefined if it is not in the glossary. Accepts the key or the displayed word, any case. */
export function lookupTerm(name: string): GlossaryEntry | undefined {
  const key = name.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (isGlossaryKey(key)) return GLOSSARY[key];
  const singular = key.endsWith('s') ? key.slice(0, -1) : key;
  if (isGlossaryKey(singular)) return GLOSSARY[singular];
  return undefined;
}
