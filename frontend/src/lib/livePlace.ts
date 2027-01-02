import { createContext, useMemo, useState } from 'react';
import { useProjectStore } from '@/hooks/useProject';
import { inPlace, placesOf } from './pipelines';
import { SANDBOX_LOCATION } from './quickSchedule';

/** Something new for Dagster+ is being set up: what starts it and where its answer goes can be chosen, because they are made along with it. */
export const NewOnPlus = createContext(false);

/** Shows what waits to become a pull request. */
export const openDrafts = () => window.dispatchEvent(new CustomEvent('designer:open-drafts'));
export const placeName = (place: string) => (place === SANDBOX_LOCATION ? 'Sandbox on this computer' : place);

/** Which project of the deployment something new goes in. `live` is false in a project on this computer, where there is nothing to pick. */
export function useLivePlace() {
  const project = useProjectStore((s) => s.currentProject);
  const live = !!project?.is_dagster_plus;
  const places = useMemo(() => (live && project ? [...placesOf(project), SANDBOX_LOCATION] : []), [live, project]);
  const [picked, setPlace] = useState('');
  const place = picked || places[0] || '';
  /** The project as that place sees it: only what is there can be read. */
  const seen = useMemo(() => (live && project ? inPlace(project, place) : project), [live, project, place]);
  return { live, places, place, setPlace, seen, byPullRequest: live && place !== SANDBOX_LOCATION };
}
export type LivePlace = ReturnType<typeof useLivePlace>;
