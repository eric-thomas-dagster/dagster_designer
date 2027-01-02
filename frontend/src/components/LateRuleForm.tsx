import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { openDrafts, useLivePlace } from '@/lib/livePlace';
import { runnableSteps } from '@/lib/pipelines';
import { projectsApi, type LateRule } from '@/services/api';
import { BackButton } from './BackButton';
import { LivePlaceField } from './LivePlaceField';
import { notify } from './Notifications';
import { pickId, StepPicker } from './StepPicker';
import { INPUT, Part } from './TemplateForm';

const timezone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

/** Which tables and files should be up to date, and when they count as late. `first`: picked already. `rule`: how it is now. */
export function LateRuleForm({ first = [], rule, place, onDone }: { first?: string[]; rule?: LateRule; /** The project on Dagster+ it is in. */ place?: string; onDone: () => void }) {
  const project = useProjectStore((s) => s.currentProject)!;
  const loadProject = useProjectStore((s) => s.loadProject);
  const cache = useQueryClient();
  const at = useLivePlace({ sandbox: false, first: place });
  const steps = useMemo(() => runnableSteps(at.seen ?? project), [at.seen, project]);
  const [picked, setPicked] = useState(() => new Set(steps.filter((s) => first.includes(s.key)).map(pickId)));
  const days = !rule?.hours || rule.hours % 24 === 0;
  const [way, setWay] = useState<'age' | 'by'>(rule?.by ? 'by' : 'age');
  const [amount, setAmount] = useState(String(rule?.hours ? (days ? rule.hours / 24 : rule.hours) : 1));
  const [unit, setUnit] = useState<'hours' | 'days'>(days ? 'days' : 'hours');
  const [by, setBy] = useState(rule?.by ?? '09:00');
  const [weekdays, setWeekdays] = useState(!!rule?.weekdays);
  const [saving, setSaving] = useState(false);
  const zone = rule?.timezone && rule.by ? rule.timezone : timezone();

  const keys = steps.filter((s) => picked.has(pickId(s))).map((s) => s.key);
  const replaced = keys.filter((k) => !first.includes(k) && (at.live ? (project.graph?.nodes as any[] | undefined)?.some((s) => s.data?.asset_key === k && s.data?.code_location === at.place && s.data?.freshness_policy) : project.asset_field_overrides?.[k]?.late)).length;
  const n = Number(amount);
  const wrong = at.unpicked ? at.unpicked : !keys.length ? 'Pick at least one table or file.' : way === 'age' && !(n > 0) ? 'Say how old it may get.' : way === 'by' && !by ? 'Pick a time.' : null;

  const save = async () => {
    setSaving(true);
    const made: LateRule = way === 'by' ? { by, weekdays, timezone: zone } : { hours: unit === 'days' ? n * 24 : n };
    try {
      if (at.live) {
        await projectsApi.draftLateRule(project.id, at.place, keys, made, first.filter((k) => rule && !keys.includes(k)));
        notify.success('Saved as a draft. Open a pull request to put it on Dagster+.');
        openDrafts();
        onDone();
        return;
      }
      await projectsApi.setLateRule(project.id, keys, made);
      const left = first.filter((k) => rule && !keys.includes(k)); // unticked: the rule moves off it
      if (left.length) await projectsApi.setLateRule(project.id, left, null);
      await loadProject(project.id);
      for (const key of ['primitives', 'home-schedules', 'freshness-primitives']) void cache.invalidateQueries({ queryKey: [key, project.id] });
      notify.success(`${keys.length === 1 ? 'The rule is' : `The rule is on ${keys.length} tables and files`}${keys.length === 1 ? ` on ${keys[0]}` : ''}.`);
      onDone();
    } catch (e) { notify.problem(e, { title: 'The rule wasn’t saved' }); } finally { setSaving(false); }
  };

  return (
    <div className="flex h-full flex-col bg-gray-50">
      <fieldset disabled={saving} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="space-y-4 px-8 py-6">
          <BackButton to="Schedules & triggers" onClick={onDone} />
          <div>
            <h2 className="text-lg font-semibold text-gray-900">{rule ? 'Late-data rule' : 'New late-data rule'}</h2>
            <p className="text-sm text-gray-500">Say what should stay up to date, and when it counts as late. It starts nothing by itself.</p>
          </div>
          {at.live && !rule && <Part title="Where it goes"><LivePlaceField at={at} /></Part>}
          {!at.unpicked && <Part title="Which tables and files">
            <StepPicker assets={steps} picked={picked} onChange={setPicked} label="Search the tables and files" />
            {keys.length > 0 && <p className="text-sm text-gray-700">Picked: <span className="font-medium">{keys.slice(0, 5).join(', ')}</span>{keys.length > 5 && ` and ${keys.length - 5} more`}</p>}
            {replaced > 0 && <p className="text-xs text-gray-600">{replaced === 1 ? 'One of these has a rule already. This one takes its place.' : `${replaced} of these have a rule already. This one takes its place.`}</p>}
          </Part>}
          <Part title="When it is late">
            <label className="flex flex-wrap items-center gap-2 text-sm text-gray-800">
              <input type="radio" name="late-way" checked={way === 'age'} onChange={() => setWay('age')} /> When it is older than
              <input type="number" min={1} step="any" aria-label="How many" value={amount} onFocus={() => setWay('age')} onChange={(e) => { setWay('age'); setAmount(e.target.value); }} className={`${INPUT} !w-20`} />
              <select aria-label="Hours or days" value={unit} onFocus={() => setWay('age')} onChange={(e) => { setWay('age'); setUnit(e.target.value as typeof unit); }} className={`${INPUT} !w-28`}><option value="hours">{n === 1 ? 'hour' : 'hours'}</option><option value="days">{n === 1 ? 'day' : 'days'}</option></select>
            </label>
            <label className="flex flex-wrap items-center gap-2 text-sm text-gray-800">
              <input type="radio" name="late-way" checked={way === 'by'} onChange={() => setWay('by')} /> When it isn’t updated
              <select aria-label="Which days" value={weekdays ? 'weekdays' : 'every'} onFocus={() => setWay('by')} onChange={(e) => { setWay('by'); setWeekdays(e.target.value === 'weekdays'); }} className={`${INPUT} !w-40`}><option value="every">every day</option><option value="weekdays">every weekday</option></select>
              by <input type="time" aria-label="Time" value={by} onFocus={() => setWay('by')} onChange={(e) => { setWay('by'); setBy(e.target.value); }} className={`${INPUT} !w-32`} /> <span className="text-gray-500">{zone.split('/').pop()!.replace(/_/g, ' ')} time</span>
            </label>
            <p className="text-xs text-gray-500">Late ones show on Insights and on this page.</p>
          </Part>
        </div>
      </fieldset>
      <div className="flex items-center justify-end gap-3 border-t border-gray-200 bg-white px-8 py-3">
        {wrong && <span className="text-sm text-gray-600">{wrong}</span>}
        <button type="button" onClick={onDone} disabled={saving} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">Cancel</button>
        <button type="button" onClick={() => void save()} disabled={!!wrong || saving} className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-1.5 text-sm text-white hover:opacity-90 disabled:opacity-50">{saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />} {saving ? (at.live ? 'Saving…' : 'Saving and checking…') : at.live ? 'Save as a draft' : 'Save'}</button>
      </div>
    </div>
  );
}
