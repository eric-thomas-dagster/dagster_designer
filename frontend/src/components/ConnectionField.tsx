import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { communityTemplatesApi, connectionsApi } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { connectionName, connectTitle } from '@/lib/connectionTypes';
import { connectionsIn, fits, liveFits, typesToSetUp } from '@/lib/connectionChoices';
import { useLiveAgent } from '@/lib/liveAgent';
import { placeName } from '@/lib/livePlace';
import { ConnectionForm } from './ConnectionForm';
import { ConnectionTypePicker } from './ConnectionTypePicker';
import { CloseOnEsc } from './CloseOnEsc';

/** Everything in the library that is a connection. */
export function useConnectionCatalog() {
  const { data } = useQuery({
    queryKey: ['community-templates-manifest'],
    queryFn: () => communityTemplatesApi.manifest(),
    staleTime: 5 * 60 * 1000,
  });
  return (data?.components ?? []) as Array<{ id: string; name: string; description?: string; category?: string; component_type?: string }>;
}

/** Pick one of the project's connections that fits this step, or set one up here. `wanted` undefined: the step doesn't say, so all of them. */
export function ConnectionField({ value, onChange, wanted, service, hideSelect = false }: {
  value: string;
  onChange: (key: string) => void;
  wanted?: string[];
  /** For a step that takes a general login: the service it has to be for. */
  service?: string;
  /** Only the "set up" button, where the choices are shown another way. */
  hideSelect?: boolean;
}) {
  const project = useProjectStore((s) => s.currentProject);
  const catalog = useConnectionCatalog().filter((c) => c.category === 'resource');
  const [everything, setEverything] = useState(false);
  const [settingUp, setSettingUp] = useState<{ componentId: string; title: string; service?: string } | 'choose' | null>(null);
  const [justAdded, setJustAdded] = useState<string | null>(null);

  const all = connectionsIn((project?.components ?? []) as any[], wanted);
  const fitting = wanted ? all.filter((c) => fits(c, wanted, service)) : all;
  const shown = everything ? all : fitting;
  const addable = typesToSetUp(catalog, wanted);
  const only = wanted && addable.length === 1 ? addable[0] : null;
  const kind = service ? `${service} connection` : only ? (/\bconnection\b/i.test(connectionName(only.name)) ? connectionName(only.name).replace(/\bConnection\b/, 'connection') : `${connectionName(only.name)} connection`) : 'connection';
  const live = !!project?.is_dagster_plus;
  const { data: there } = useQuery({ queryKey: ['live-connections', project?.id], queryFn: () => connectionsApi.live(project!.id), enabled: live, staleTime: 5 * 60_000, retry: false });
  const known = all.some((c) => c.key === value) || value === justAdded;

  const place = useLiveAgent();
  const [typing, setTyping] = useState(false);
  const here = place ? (there?.connections ?? []).filter((c) => c.code_location === place && !c.for_agents && c.service) : [];
  const right = here.filter((c) => liveFits(c, wanted, service)), others = here.filter((c) => !right.includes(c));

  // It is known which project it goes in, so its own connections are the choices.
  if (live && !hideSelect && right.length > 0 && !typing) return (
    <div className="space-y-1">
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={kind} className="w-full rounded-md border border-gray-300 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
        <option value="">{`Choose ${/^[aeiou]/i.test(kind) ? 'an' : 'a'} ${kind}…`}</option>
        {value && !here.some((c) => c.name === value) && <option value={value}>{`${value} (not found in ${place})`}</option>}
        {right.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
        {others.length > 0 && <optgroup label="Others in this project">{others.map((c) => <option key={c.name} value={c.name}>{`${c.name} (${c.service})`}</option>)}</optgroup>}
      </select>
      <button type="button" onClick={() => setTyping(true)} className="text-xs text-blue-600 hover:text-blue-700">Type its name instead</button>
    </div>
  );
  // Connections of a Dagster+ project are in its code: it is named here, and a new one is a change of its own.
  if (live && !hideSelect) return (
    <div className="space-y-1">
      <input list={`connections-${kind}`} value={value} onChange={(e) => onChange(e.target.value)} aria-label={kind} placeholder="The connection's name" className="w-full rounded-md border border-gray-300 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
      <datalist id={`connections-${kind}`}>{(there?.connections ?? []).map((c) => <option key={`${c.code_location}/${c.name}`} value={c.name}>{`${c.service}, in ${c.code_location}`}</option>)}</datalist>
      <p className="text-xs text-gray-500">{place && there && right.length === 0 ? `${placeName(place)} has no ${kind} yet. Add one on the Connections page first, and give its name here.` : 'It has to be in the same project. The Connections page shows them, and can add one.'}</p>
    </div>
  );

  return (
    <div className="space-y-1.5">
      {!hideSelect && (shown.length > 0 || value) && (
        <select
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label={kind}
          className="w-full px-3 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          <option value="">{`Choose ${/^[aeiou]/i.test(kind) ? 'an' : 'a'} ${kind}…`}</option>
          {value && !shown.some((c) => c.key === value) && <option value={value}>{known ? value : `${value} (not found in project)`}</option>}
          {shown.map((c) => <option key={c.key} value={c.key}>{c.key}</option>)}
        </select>
      )}
      {!hideSelect && shown.length === 0 && !value && <p className="text-xs text-gray-500">{`No ${kind} in this project yet.`}</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {addable.length > 0 && (
          <button
            type="button"
            onClick={() => setSettingUp(only ? { componentId: only.id, title: `Connect ${service ?? connectionName(only.name)}` } : 'choose')}
            className="inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700"
          >
            <Plus className="w-3 h-3" />
            {`Set up a new ${kind}`}
          </button>
        )}
        {!hideSelect && wanted && all.length > fitting.length && (
          <button type="button" onClick={() => setEverything((e) => !e)} className="text-xs text-gray-500 hover:text-gray-700">
            {everything ? 'Show only the ones that fit' : 'Show all connections'}
          </button>
        )}
      </div>

      {settingUp === 'choose' && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4">
          <CloseOnEsc onClose={() => setSettingUp(null)} />
          <div role="dialog" aria-modal="true" aria-label="Set up a new connection" className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-lg bg-white shadow-xl">
            <h3 className="px-5 pt-4 text-base font-semibold text-gray-900">Set up a new connection</h3>
            <div className="overflow-y-auto px-5 py-3">
              <ConnectionTypePicker
                only={wanted ? addable.map((c) => c.id) : undefined}
                onPick={(c) => setSettingUp({ componentId: c.id, title: connectTitle(c.name), service: c.service })}
              />
            </div>
            <div className="flex justify-end border-t border-gray-200 px-5 py-3">
              <button type="button" onClick={() => setSettingUp(null)} className="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100">Cancel</button>
            </div>
          </div>
        </div>
      )}
      {settingUp && settingUp !== 'choose' && project && (
        <ConnectionForm
          projectId={project.id}
          {...settingUp}
          service={service ?? settingUp.service}
          onClose={() => setSettingUp(null)}
          onSaved={(key) => { setJustAdded(key); onChange(key); setSettingUp(null); }}
        />
      )}
    </div>
  );
}
