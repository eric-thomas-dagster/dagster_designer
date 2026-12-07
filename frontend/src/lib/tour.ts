// The guided tour: a narrated walk through the high-value parts of Designer. The app drives itself (switching tabs, typing into
// the Dagster AI bar) while a caption card shows the narration and the macOS voice reads it. Steps navigate through the same
// menu-action ids the keyboard shortcuts use (see lib/shortcuts.ts), plus a few `tour:*` ones App.tsx and the Dagster AI bar handle.

export interface TourStep {
  id: string;
  title: string;
  /** Spoken and shown. Plain sentences: it is read aloud, so no symbols, code or abbreviations that sound odd. */
  narration: string;
  /** Menu-action ids to fire when the step starts, in order. */
  actions?: string[];
  /** Text typed into the Dagster AI bar, character by character, for the Genie steps. */
  typeIntoGenie?: string;
  /** Extra pause after the narration ends, before the next step starts by itself. */
  pauseAfterMs?: number;
}

export const TOUR_STEPS: TourStep[] = [
  {
    id: 'welcome',
    title: 'Dagster Designer',
    actions: ['tour:close-asset', 'view:assets', 'tour:view-graph'],
    narration:
      'This is Dagster Designer. It is a single download: open the disk image, drag the app to Applications, and double click. ' +
      'It brings its own Python and everything else it needs, so there is nothing to install and nothing to configure first. ' +
      'You never need to know Python to use it. Let me show you around.',
  },
  {
    id: 'genie',
    title: 'Dagster AI: describe it, get a pipeline',
    actions: ['ai:focus'],
    typeIntoGenie: 'Pull orders from Stripe, join them with customers, and show monthly revenue by region',
    narration:
      'The most important part of the app is the Dagster AI bar. You describe what you want in plain English, like this. ' +
      'Dagster AI looks at your real project, your actual assets and their real columns, and picks from more than a thousand ready made components. ' +
      'It shows you its plan and what it had to assume before anything is added, so you stay in control. ' +
      'And if you have Claude Code installed, Dagster AI can use that instead, with no API key at all.',
    pauseAfterMs: 1500,
  },
  {
    id: 'lineage',
    title: 'Lineage',
    actions: ['tour:close-asset', 'view:assets', 'tour:view-graph'],
    narration:
      'Everything lands on this graph. Each box is a data asset, and the lines show where data comes from and where it goes. ' +
      'This is your lineage: you can see at a glance what feeds what, and what would be affected if something changes.',
  },
  {
    id: 'asset',
    title: 'Data previews and profiles',
    actions: ['tour:select-asset'],
    narration:
      'Select any asset and the side panel opens. From here you can preview the actual data, look at a profile of every column, ' +
      'and edit how the asset is built, without writing code. Business users can see their data, not just the plumbing.',
  },
  {
    id: 'add',
    title: 'Adding new assets',
    actions: ['tour:close-asset', 'tour:view-catalog'],
    narration:
      'Adding something new starts from the component library. There are ingestions from hundreds of sources, transformations, ' +
      'machine learning, and destinations. Pick one, fill in a guided form, and Designer writes the configuration for you.',
  },
  {
    id: 'ingestions',
    title: 'Ingestions',
    actions: ['tour:view-graph', 'view:ingestions'],
    narration:
      'Ingestions bring data in from the tools your business already uses. Each one shows its source, the kind of asset it makes, ' +
      'and a trend line of its recent runs, so you can tell right away if a feed is healthy.',
  },
  {
    id: 'dbt',
    title: 'dbt',
    actions: ['view:dbt'],
    narration:
      'If your team uses dbt, it is built in. Your models and tests show up alongside everything else, and you can add a new model, ' +
      'including having the AI write the SQL, without leaving the app.',
  },
  {
    id: 'monitors',
    title: 'Monitors',
    actions: ['view:monitors'],
    narration:
      'Monitors watch your data for you. Checks for freshness, volume, and quality each show a trend of recent results, ' +
      'when they last ran, and which assets they protect, and you can ask the AI to suggest the right monitors.',
  },
  {
    id: 'agents',
    title: 'Agentic pipelines',
    actions: ['view:assets', 'tour:view-graph', 'ai:focus'],
    typeIntoGenie: 'Build an agent that reads support tickets, classifies how urgent they are, and drafts a reply',
    narration:
      'And now the part I find most exciting. Dagster AI can build agentic pipelines too. Describe an agent, one that reads support tickets, ' +
      'decides how urgent each one is, and drafts a reply, and it assembles the whole thing, with models, steps, and guardrails, ' +
      'as an ordinary pipeline you can inspect, schedule, and monitor like any other.',
    pauseAfterMs: 1500,
  },
  {
    id: 'outro',
    title: 'That is Dagster Designer',
    actions: [],
    narration:
      'That is Dagster Designer. Describe what you need, see your data, trust your pipelines, all from one app you download and open. Thanks for watching.',
  },
];

/** How long to show a step when there is no voice to wait for: reading time plus a breath. */
export function dwellMs(text: string): number {
  return Math.max(4000, Math.round(text.length * 62) + 1500);
}

/** The most natural-sounding English voice available. macOS ships "premium" and "enhanced" voices some people install. */
export function pickVoiceName(voices: Array<{ name: string; lang: string }>): string | null {
  const en = voices.filter((v) => /^en[-_]/i.test(v.lang));
  const prefer = [/premium/i, /enhanced/i, /^(Samantha|Ava|Allison|Zoe|Evan|Nathan)\b/i];
  for (const rx of prefer) {
    const hit = en.find((v) => rx.test(v.name));
    if (hit) return hit.name;
  }
  return (en.find((v) => /^en[-_]US/i.test(v.lang)) ?? en[0])?.name ?? null;
}

/** The asset the tour opens: the best-connected asset node, since that shows the most of the graph. */
export function pickTourAsset(
  nodes: Array<{ id: string; type?: string }>,
  edges: Array<{ source: string; target: string }>,
): string | null {
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const pool = nodes.filter((n) => n.type === 'asset');
  const candidates = pool.length ? pool : nodes;
  let best: string | null = null;
  let bestDeg = -1;
  for (const n of candidates) {
    const d = degree.get(n.id) ?? 0;
    if (d > bestDeg) { best = n.id; bestDeg = d; }
  }
  return best;
}
