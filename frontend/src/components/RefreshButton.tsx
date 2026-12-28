import { RefreshCw } from 'lucide-react';

/** Look again. The same small button on every page that can. */
export function RefreshButton({ onClick, busy }: { onClick: () => void; busy?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={busy} title="Refresh" aria-label="Refresh" className="inline-flex flex-shrink-0 items-center rounded-md border border-gray-300 bg-white p-2 text-gray-700 hover:bg-gray-50 disabled:opacity-50">
      <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} />
    </button>
  );
}
