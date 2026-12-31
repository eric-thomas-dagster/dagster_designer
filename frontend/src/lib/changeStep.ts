import { useProjectStore } from '@/hooks/useProject';
import { notify } from '@/components/Notifications';
import api from '@/services/api';

type Settings = Record<string, any>;

// One after the other: each is checked against the project as the one before it left it.
let last: Promise<unknown> = Promise.resolve();

const show = (projectId: string, id: string, attributes: Settings) => {
  const now = useProjectStore.getState().currentProject;
  if (now?.id !== projectId) return;
  useProjectStore.setState({ currentProject: { ...now, components: now.components.map((c) => (c.id === id ? { ...c, attributes } : c)) } });
};

/** Changes some settings of a step that is in the project. They show at once. Saving them also loads the whole project to see
 *  that it still works, which takes seconds, so that goes on behind; if it doesn't work, the settings go back and it says so. */
export function changeStep(projectId: string, id: string, attributes: Settings, remove: string[] = []): { shown: boolean; saved: Promise<boolean> } {
  const before = useProjectStore.getState().currentProject?.components.find((c) => c.id === id)?.attributes;
  if (before) show(projectId, id, { ...Object.fromEntries(Object.entries(before).filter(([k]) => !remove.includes(k))), ...attributes });
  const saved = last.then(async () => {
    try {
      await api.patch(`/templates/component-instance/${id}/attributes`, { project_id: projectId, attributes, remove });
      await useProjectStore.getState().loadProject(projectId, { silent: true });
      return true;
    } catch (e: any) {
      if (before) show(projectId, id, before);
      notify.problem(e?.response?.data?.detail || e, { title: 'That change wasn’t saved' });
      return false;
    }
  });
  last = saved;
  return { shown: !!before, saved };
}
