import { WEEKDAYS, describeWhen, isValidCron, type Cadence, type When } from '@/lib/quickSchedule';

const CADENCES: Array<{ id: Cadence; label: string }> = [
  { id: 'hourly', label: 'Every hour' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekdays', label: 'Weekdays' },
  { id: 'weekly', label: 'Every week' },
  { id: 'custom', label: 'Custom' },
];

/** How often, at what time and in which time zone. */
export function WhenPicker({ when, setWhen, timezone, setTimezone }: {
  when: When; setWhen: (next: (w: When) => When) => void; timezone: string;
  /** Leave out when the time zone is decided elsewhere. */
  setTimezone?: (z: string) => void;
}) {
  const cronOk = when.cadence !== 'custom' || isValidCron(when.cron);
  return (
    <>
      <div className="flex flex-wrap gap-1.5 mb-3" role="radiogroup" aria-label="How often">
        {CADENCES.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={when.cadence === c.id}
            onClick={() => setWhen((w) => ({ ...w, cadence: c.id }))}
            className={`px-3 py-1.5 text-sm rounded-md border ${when.cadence === c.id ? 'bg-primary text-white border-primary' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'}`}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
        {when.cadence === 'weekly' && (
          <>
            <span>on</span>
            <select value={when.weekday} onChange={(e) => setWhen((w) => ({ ...w, weekday: Number(e.target.value) }))} className="px-2 py-1.5 border border-gray-300 rounded-md">
              {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
          </>
        )}
        {when.cadence === 'hourly' && (
          <>
            <span>at minute</span>
            <input
              type="number" min={0} max={59}
              value={parseInt(when.time.split(':')[1] || '0', 10)}
              onChange={(e) => setWhen((w) => ({ ...w, time: `00:${String(Math.min(59, Math.max(0, Number(e.target.value) || 0))).padStart(2, '0')}` }))}
              className="w-16 px-2 py-1.5 border border-gray-300 rounded-md"
            />
          </>
        )}
        {(when.cadence === 'daily' || when.cadence === 'weekdays' || when.cadence === 'weekly') && (
          <>
            <span>at</span>
            <input type="time" value={when.time} onChange={(e) => setWhen((w) => ({ ...w, time: e.target.value || '06:00' }))} className="px-2 py-1.5 border border-gray-300 rounded-md" />
          </>
        )}
        {when.cadence === 'custom' && (
          <input
            value={when.cron}
            onChange={(e) => setWhen((w) => ({ ...w, cron: e.target.value }))}
            placeholder="0 6 * * *"
            aria-label="Cron expression"
            className={`w-40 px-2 py-1.5 font-mono border rounded-md ${cronOk ? 'border-gray-300' : 'border-red-400'}`}
          />
        )}
        {when.cadence !== 'hourly' && (
          <span className="text-gray-500">
            in {setTimezone ? <input value={timezone} onChange={(e) => setTimezone(e.target.value)} aria-label="Time zone" className="w-44 px-2 py-1 text-xs border border-gray-300 rounded-md" /> : timezone}
          </span>
        )}
      </div>
      <p className={`mt-2 text-sm ${cronOk ? 'text-gray-900' : 'text-red-700'}`}>{describeWhen(when)}</p>
    </>
  );
}
