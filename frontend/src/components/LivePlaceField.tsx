import { placeName, type LivePlace } from '@/lib/livePlace';

/** Asks which project on Dagster+ it goes in. Nothing in a project on this computer. */
export function LivePlaceField({ at }: { at: LivePlace }) {
  if (!at.live) return null;
  return (
    <div className="max-w-md text-xs">
    <label className="block font-semibold text-gray-700">Which project
      <select value={at.place} onChange={(e) => at.setPlace(e.target.value)} className="mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm font-normal text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500">
        {!at.place && <option value="">Choose…</option>}
        {at.places.map((p) => <option key={p} value={p}>{placeName(p)}</option>)}
      </select>
    </label>
      <p className="mt-1 text-gray-500">{at.unpicked ? 'Pick where it goes first.' : at.byPullRequest ? 'It becomes a pull request. Nothing changes on Dagster+ until that is merged.' : 'Only on this computer, to try it first.'}</p>
    </div>
  );
}
