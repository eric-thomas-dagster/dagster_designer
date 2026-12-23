import { FileSpreadsheet, Plug, ShoppingBag, FolderOpen, Network, TrendingUp, Sparkles, CalendarClock, Combine, Cloud, History } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { lastProject } from '@/lib/lastProject';

/**
 * What a person sees with no project open. It used to say only "No project selected / Create or open a project to get
 * started" with no button, so a first-timer had to find the Project menu on their own. Each card names a goal in plain
 * words and starts the matching flow (ProjectManager listens for `designer:welcome`).
 */
export type WelcomeAction =
  | { action: 'new'; then?: { addData: string } }
  | { action: 'sample' }
  | { action: 'starter'; id: string }
  | { action: 'open' }
  | { action: 'continue'; id: string };

export function startWelcomeAction(detail: WelcomeAction) {
  window.dispatchEvent(new CustomEvent<WelcomeAction>('designer:welcome', { detail }));
}

const CARDS: { title: string; body: string; icon: typeof Network; detail: WelcomeAction }[] = [
  {
    title: 'Load a spreadsheet or CSV',
    body: 'Start with a file you already have, then clean it up, summarize it and refresh it on a schedule.',
    icon: FileSpreadsheet,
    detail: { action: 'new', then: { addData: 'csv' } },
  },
  {
    title: 'Pull data from an app',
    body: 'Salesforce, HubSpot, Shopify, Postgres and 300+ more. Pick one and fill in a short form.',
    icon: Plug,
    detail: { action: 'new', then: { addData: '' } },
  },
  {
    title: 'Explore a sample shop',
    body: 'A ready-made example with customers and orders. Nothing to set up, no accounts needed.',
    icon: ShoppingBag,
    detail: { action: 'sample' },
  },
];

// Ready-made projects named by what they produce. Ids match backend/app/services/starter_templates_service.py. Each one
// reads its sample data from a public URL (not a file on this computer), so it runs here and deploys to Dagster+ as is.
const STARTERS: { id: string; title: string; body: string; icon: typeof Network }[] = [
  { id: 'daily_sales_summary', title: 'Daily sales summary', body: 'Orders, units and revenue per day, refreshed every morning.', icon: TrendingUp },
  { id: 'clean_spreadsheet', title: 'Clean up a spreadsheet', body: 'Trim spaces, fix capitals, remove duplicates and blank rows.', icon: Sparkles },
  { id: 'weekly_report', title: 'Weekly report from a Google Sheet or URL', body: 'Totals for each week from any CSV link, rebuilt every Monday.', icon: CalendarClock },
  { id: 'combine_files', title: 'Combine two files', body: 'Match orders to customers and get one combined table.', icon: Combine },
];

export function WelcomeScreen() {
  // Offer the last project only if it still exists (it may have been deleted since).
  const projects = useProjectStore((s) => s.projects);
  const last = lastProject();
  const resume = last && projects.some((p) => p.id === last.id) ? last : null;
  return (
    <div className="w-full max-w-3xl px-6 text-left">
      <div className="text-center mb-8">
        <Network className="w-12 h-12 mx-auto mb-3 text-indigo-500" />
        <h1 className="text-2xl font-semibold text-gray-900">What would you like to do?</h1>
        <p className="mt-2 text-sm text-gray-500">
          Build data pipelines by picking steps and filling in forms. No code needed to get started.
        </p>
      </div>
      {resume && (
        <button
          type="button"
          onClick={() => startWelcomeAction({ action: 'continue', id: resume.id })}
          className="mb-4 flex w-full items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-left transition hover:border-indigo-300 hover:bg-indigo-100 focus:outline-none focus:ring-2 focus:ring-indigo-400"
        >
          <span className="flex items-center gap-2 text-sm text-indigo-900">
            <History className="h-4 w-4" /> Continue with <span className="font-semibold">{resume.name}</span>
          </span>
          <span className="text-xs text-indigo-700">Pick up where you left off →</span>
        </button>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {CARDS.map(({ title, body, icon: Icon, detail }) => (
          <button
            key={title}
            type="button"
            onClick={() => startWelcomeAction(detail)}
            className="group flex flex-col items-start gap-2 rounded-xl border border-gray-200 bg-white p-4 text-left shadow-sm transition hover:border-indigo-300 hover:shadow-md focus:outline-none focus:ring-2 focus:ring-indigo-400"
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 group-hover:bg-indigo-100">
              <Icon className="h-5 w-5" />
            </span>
            <span className="text-sm font-semibold text-gray-900">{title}</span>
            <span className="text-xs leading-relaxed text-gray-500">{body}</span>
          </button>
        ))}
      </div>
      <div className="mt-8">
        <h2 className="text-sm font-semibold text-gray-900">Or start from a ready-made project</h2>
        <p className="mt-1 flex items-center gap-1.5 text-xs text-gray-500">
          <Cloud className="h-3.5 w-3.5" /> Comes with sample data and runs right away, on your computer or in Dagster+.
        </p>
        <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {STARTERS.map(({ id, title, body, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => startWelcomeAction({ action: 'starter', id })}
              className="group flex flex-col items-start gap-1.5 rounded-lg border border-gray-200 bg-white p-3 text-left transition hover:border-indigo-300 hover:shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-400"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-gray-900">
                <Icon className="h-4 w-4 flex-shrink-0 text-indigo-500" /> {title}
              </span>
              <span className="text-xs leading-relaxed text-gray-500">{body}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="mt-6 text-center">
        <button
          type="button"
          onClick={() => startWelcomeAction({ action: 'open' })}
          className="inline-flex items-center gap-1.5 text-sm text-gray-600 hover:text-gray-900 hover:underline"
        >
          <FolderOpen className="h-4 w-4" /> Open an existing project
        </button>
      </div>
    </div>
  );
}

// "Load a spreadsheet" creates a project first, then opens Add data with a search filled in. The canvas that owns the
// Add data dialog may mount after the project is created, so the request waits here until it is taken.
let pendingAddData: string | null = null;

export function requestAddData(query: string) {
  pendingAddData = query;
  window.dispatchEvent(new Event('designer:open-add-data'));
}

export function takePendingAddData(): string | null {
  const q = pendingAddData;
  pendingAddData = null;
  return q;
}
