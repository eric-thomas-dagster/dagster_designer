import { useState } from 'react';
import { Loader2, Pencil, Trash2 } from 'lucide-react';
import { authoredApi, connectionsApi, SANDBOX_LOCATION_NAME, type LiveKind, type LiveThing } from '@/services/api';
import { formFor } from '@/lib/liveChange';
import type { ConfigureAuthoringPayload } from './AddComponentModal';
import { confirmDialog, notify } from './Notifications';
import { openSettings } from './SettingsDialog';

/** App opens the form for what is sent with it. */
export const EDIT_LIVE_EVENT = 'designer:edit-live';

const plain = 'rounded p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:opacity-50';
const framed = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50';

/** Edit and Remove for something live on Dagster+. Both make a draft, which becomes a pull request. */
export function LiveChange({ projectId, deployment, location, name, kind, asset, icons, only }: {
  projectId: string; deployment?: string | null; location?: string | null; name: string; kind: LiveKind; asset?: string;
  /** Small buttons without words, for a row in a list. */
  icons?: boolean;
  only?: 'remove';
}) {
  const [busy, setBusy] = useState<'' | 'edit' | 'remove'>('');
  const [problem, setProblem] = useState('');
  if (!location || location === SANDBOX_LOCATION_NAME) return null;
  const thing: LiveThing = { code_location: location, name, kind, asset };
  const doing = async (what: 'edit' | 'remove', act: () => Promise<void>) => {
    setBusy(what);
    setProblem('');
    try { await act(); } catch (e: any) { setProblem(e?.response?.data?.detail || 'Its settings could not be read. Try again.'); } finally { setBusy(''); }
  };
  const edit = () => doing('edit', async () => {
    const now = await connectionsApi.liveSettings(projectId, thing);
    const form = now.component ? await authoredApi.libraryType(projectId, now.component) : { type: now.type, schema: formFor(now.attributes) };
    const agent = now.component === 'agentic_pipeline' && typeof now.attributes.asset_name_prefix === 'string' ? now.attributes.asset_name_prefix : '';
    const change: ConfigureAuthoringPayload = {
      componentType: form.type, displayName: agent || name, changes: agent || name, isAgent: !!agent, live: thing, initialAttributes: now.attributes, location, deployment: deployment ?? null, target: 'cloud_draft',
      schema: { type: form.type, name, module: '', description: '', category: 'custom', attributes: {}, schema: form.schema } as unknown as ConfigureAuthoringPayload['schema'],
      availableAssets: [], availableJobs: [], availableSchedules: [], availableSensors: [],
    };
    window.dispatchEvent(new CustomEvent(EDIT_LIVE_EVENT, { detail: change }));
  });
  const remove = () => doing('remove', async () => {
    const now = await connectionsApi.liveSettings(projectId, thing);
    const said = [
      now.used_by.length ? `Still used by ${now.used_by.slice(0, 5).join(', ')}${now.used_by.length > 5 ? ` and ${now.used_by.length - 5} more` : ''}. Change those too, or they stop working.` : '',
      now.together ? `Everything else that ${now.path.split('/').slice(-2)[0]} sets up goes with it.` : '',
      `This makes a draft. "${name}" stays on Dagster+ until you send the draft and its pull request is merged${kind === 'asset' ? ', and the data it made stays where it is' : ''}.`,
    ];
    if (!(await confirmDialog(said.filter(Boolean).join('\n\n'), { title: `Remove "${name}"?`, confirmLabel: 'Make the draft', destructive: true }))) return;
    await connectionsApi.removeLive(projectId, thing);
    notify.success('Saved as a draft. It goes away on Dagster+ once its pull request is merged.');
    window.dispatchEvent(new Event('designer:open-drafts'));
  });
  const button = (what: 'edit' | 'remove', word: string, Icon: typeof Pencil, act: () => void) => (
    <button type="button" onClick={act} disabled={!!busy} aria-label={`${word} ${name}`} title={`${word}. ${what === 'edit' ? 'The change' : 'It'} becomes a pull request.`}
      className={icons ? `${plain} ${what === 'remove' ? 'hover:!bg-red-50 hover:!text-red-600' : ''}` : framed}>
      {busy === what ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Icon className="h-4 w-4" aria-hidden />}{!icons && ` ${word}`}
    </button>
  );
  return (
    <div className="relative inline-flex items-center gap-1.5">
      {only !== 'remove' && button('edit', 'Edit', Pencil, () => void edit())}
      {button('remove', 'Remove', Trash2, () => void remove())}
      {problem && !busy && (
        <div role="alert" className="absolute right-0 top-full z-20 mt-1 w-72 rounded-md border border-amber-300 bg-amber-50 p-3 text-left text-xs text-amber-900 shadow-lg">
          <p className="break-words">{problem.replace(' (Settings, GitHub)', '').split(/(https:\/\/\S+)/).map((t, i) => (i % 2 ? <a key={i} href={t} target="_blank" rel="noreferrer" className="break-all underline">{t.replace('https://github.com/', '')}</a> : t))}</p>
          <p className="mt-2 flex gap-3">
            {/sign in to github/i.test(problem) && <button type="button" onClick={() => openSettings('github')} className="font-medium text-primary underline">Sign in to GitHub</button>}
            <button type="button" onClick={() => setProblem('')} className="text-primary underline">Close</button>
          </p>
        </div>
      )}
    </div>
  );
}
