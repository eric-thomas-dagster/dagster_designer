import { ExternalLink } from 'lucide-react';
import { API_BASE } from '@/services/api';
import { openExternalUrl } from '@/services/tauri';

/** The website a step made, as visitors will see it. It is walled off: its scripts can't reach Designer. */
export function SiteView({ address, name, madeAt }: { address: string; name: string; madeAt?: string }) {
  const url = new URL(API_BASE + address, window.location.href).href;
  return (
    <div className="flex flex-col gap-2 p-2">
      <div className="flex items-center justify-between text-xs text-gray-600">
        <span>The site as it is on this computer. Nobody else sees it until you publish it.</span>
        <button type="button" onClick={() => void openExternalUrl(url)} className="inline-flex shrink-0 items-center gap-1.5 rounded border border-gray-300 bg-white px-2.5 py-1 font-medium text-gray-700 hover:bg-gray-50">
          <ExternalLink className="h-3.5 w-3.5" /> Open the site
        </button>
      </div>
      <iframe key={madeAt} src={url} title={`The site made by ${name}`} sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-downloads" className="h-[60vh] min-h-[320px] w-full rounded border border-gray-200 bg-white" />
    </div>
  );
}
