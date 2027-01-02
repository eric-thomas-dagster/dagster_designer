import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { ADDING_HINT } from '@/lib/addStep';
import { friendlyError } from '@/lib/friendlyError';
import { installBatch, type BatchInstallItem } from '@/lib/installViaCli';
import { assetsOf } from '@/lib/pipelineTemplates';
import { libraryVersionKey } from '@/lib/libraryVersion';
import { openRunResult } from '@/lib/runResult';
import { projectsApi } from '@/services/api';
import { LiveAgent } from '@/lib/liveAgent';
import { saveLivePipeline } from '@/lib/livePipeline';
import { openDrafts, type LivePlace } from '@/lib/livePlace';
import { BackButton } from './BackButton';
import { LivePlaceField } from './LivePlaceField';
import { notify } from './Notifications';
import { PathBrowseButton } from './PathField';
import { Steps } from './TemplatesPage';

export const INPUT = 'w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm font-normal text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500';

export const Field = ({ label, children, help }: { label: string; children: React.ReactNode; help?: string }) => (
  <div>
    <label className="block space-y-1 text-xs font-medium text-gray-700"><span className="block">{label}</span>{children}</label>
    {help && <p className="mt-1 text-xs text-gray-500">{help}</p>}
  </div>
);
export const Part = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section aria-label={title} className="space-y-3 rounded-lg border border-gray-200 bg-white p-4">
    <h3 className="text-sm font-semibold text-gray-900">{title}</h3>
    {children}
  </section>
);
export const Choice = ({ on, onPick, children }: { on: boolean; onPick: () => void; children: React.ReactNode }) => (
  <button type="button" aria-pressed={on} onClick={onPick} className={`rounded-md border px-3 py-1.5 text-sm ${on ? 'border-primary bg-primary/10 text-primary' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>{children}</button>
);
export const Tick = ({ on, onChange, children }: { on: boolean; onChange: (on: boolean) => void; children: React.ReactNode }) => (
  <label className="flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> {children}</label>
);

export function FolderField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1"><Field label={label}><input value={value} onChange={(e) => onChange(e.target.value)} className={INPUT} /></Field></div>
        <PathBrowseButton name="folder" kind="directory" value={value} onPicked={onChange} />
      </div>
      <p className="mt-1 text-xs text-gray-500">A name on its own is a folder in this project.</p>
    </div>
  );
}

/** A template opened to be filled in: what it is, its questions, and the button that adds all its steps in one go. */
export function TemplateFrame({ title, description, steps, items, show, runLabel, doneTitle, missing: notYet, startsItself, next, runFirst = [], aside, after, at, onBack, onShowOnMap, children }: {
  /** Where it goes, in a project on Dagster+. */
  at: LivePlace;
  title: string; description: string; steps: string[];
  items: BatchInstallItem[];
  /** What to open when it has run. */
  show: string;
  runLabel: string; doneTitle: string;
  missing: string | null;
  /** What opens right after adding, instead of offering to run it all. */
  next?: { label: string; open: () => void };
  /** A file starts it, so there is nothing to press after adding. */
  startsItself?: boolean;
  /** Assets of the project it reads that were never made. */
  runFirst?: string[];
  /** What is left to do once its steps are in, such as copying files along. */
  after?: () => Promise<void>;
  /** Beside the questions, such as what will be sent. Under them where there is no room. */
  aside?: React.ReactNode;
  onBack: () => void; onShowOnMap: () => void;
  children: React.ReactNode;
}) {
  const missing = at.unpicked ?? notYet;
  const project = useProjectStore((s) => s.currentProject)!;
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const runNow = async () => {
    try {
      const r = await projectsApi.materialize(project.id, [...runFirst, ...items.flatMap(assetsOf)]);
      if (!r.success) throw new Error(r.message || r.stderr);
      openRunResult([show], { title: doneTitle, popup: true });
    } catch (e: any) {
      const f = friendlyError(e?.message ?? String(e));
      notify.error(`It didn't finish. ${[f.summary, f.hint].filter(Boolean).join(' ')}`);
    }
  };
  const queryClient = useQueryClient();
  const add = async () => {
    if (missing || saving) return;
    setSaving('Getting ready…');
    setProblem(null);
    try {
      if (at.live) {
        const where = await saveLivePipeline({ projectId: project.id, deployment: project.dagster_plus_deployment, place: at.place, title, items, on: true, say: setSaving });
        notify.success(where === 'draft' ? 'Saved as a draft. Open its pull request when it looks right.' : 'Added to your sandbox.');
        if (where === 'sandbox') { void useProjectStore.getState().loadProject(project.id); onShowOnMap(); }
        else { onBack(); openDrafts(); }
        return;
      }
      const done = await installBatch(project.id, items, setSaving);
      void queryClient.invalidateQueries({ queryKey: libraryVersionKey(project.id) }); // adding may have updated the library
      const failed = done.results.find((r) => !r.ok);
      if (done.rolled_back || failed) throw new Error(done.error || failed?.error || done.validation_error || "Dagster couldn't load it.");
      if (done.project) useProjectStore.getState().setCurrentProject(done.project);
      else await useProjectStore.getState().loadProject(project.id);
      if (after) {
        setSaving('Copying your files into the project…');
        try { await after(); } catch (e) { notify.problem(e, { title: 'Its files weren’t copied into the project', kind: 'warning' }); }
      }
      if (done.warnings.length) notify.problem(done.warnings.join('\n'), { title: 'Added, but not ready to run', kind: 'warning' });
      else if (next) notify.success(`Added ${items.length} step${items.length === 1 ? '' : 's'}.`);
      else if (startsItself) notify.success(`Added ${items.length} step${items.length === 1 ? '' : 's'}. It starts by itself in about half a minute.`, { durationMs: 20_000 });
      else notify.success(`Added ${items.length} step${items.length === 1 ? '' : 's'}.`, { durationMs: 20_000, action: { label: runLabel, onClick: () => void runNow() } });
      onShowOnMap();
      if (!done.warnings.length) next?.open();
    } catch (e: any) {
      const f = friendlyError(e?.message ?? String(e));
      setProblem([f.summary, f.hint].filter(Boolean).join(' '));
      setSaving(null);
    }
  };
  return (
    <div className="flex h-full flex-col bg-gray-50">
      <fieldset disabled={!!saving} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className={aside ? 'px-8 py-6 xl:flex xl:items-start xl:gap-6' : ''}>
        <div className={`max-w-3xl space-y-4 ${aside ? 'min-w-0 flex-1' : 'px-8 py-6'}`}>
          <BackButton to="All templates" onClick={onBack} />
          <div>
            <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
            <p className="text-sm text-gray-500">{description}</p>
            <Steps steps={steps} />
          </div>
          {at.live && <Part title="Where it goes"><LivePlaceField at={at} /></Part>}
          <LiveAgent.Provider value={at.live ? at.place : null}>{children}</LiveAgent.Provider>
        </div>
        {aside && <div className="mt-4 max-w-3xl xl:sticky xl:top-6 xl:mt-0 xl:w-[26rem] xl:flex-shrink-0">{aside}</div>}
        </div>
      </fieldset>
      <div className="flex items-center justify-end gap-3 border-t border-gray-200 bg-white px-8 py-4">
        {problem ? <span role="alert" className="mr-auto text-xs text-red-700">It wasn't added. {problem}</span>
          : <span role="status" className="mr-auto text-xs text-gray-500">{saving ? /first time/i.test(saving) ? saving : `${saving} ${ADDING_HINT}` : missing}</span>}
        <button type="button" onClick={add} disabled={!!missing || !!saving} className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
          {saving ? <><Loader2 className="h-4 w-4 animate-spin" /> Adding…</> : <><Check className="h-4 w-4" /> {at.byPullRequest ? 'Save as a draft' : next?.label ?? 'Add to my project'}</>}
        </button>
      </div>
    </div>
  );
}
