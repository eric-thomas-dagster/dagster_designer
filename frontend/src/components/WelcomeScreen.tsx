import { FileSpreadsheet, Plug, ShoppingBag, FolderOpen, Network } from 'lucide-react';

/**
 * What a person sees with no project open. It used to say only "No project selected / Create or open a project to get
 * started" with no button, so a first-timer had to find the Project menu on their own. Each card names a goal in plain
 * words and starts the matching flow (ProjectManager listens for `designer:welcome`).
 */
export type WelcomeAction =
  | { action: 'new'; then?: { addData: string } }
  | { action: 'sample' }
  | { action: 'open' };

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

export function WelcomeScreen() {
  return (
    <div className="w-full max-w-3xl px-6 text-left">
      <div className="text-center mb-8">
        <Network className="w-12 h-12 mx-auto mb-3 text-indigo-500" />
        <h1 className="text-2xl font-semibold text-gray-900">What would you like to do?</h1>
        <p className="mt-2 text-sm text-gray-500">
          Build data pipelines by picking steps and filling in forms. No code needed to get started.
        </p>
      </div>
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
