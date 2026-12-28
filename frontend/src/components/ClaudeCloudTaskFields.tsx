import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { CLOUD_TASK, type Step } from '@/lib/agentFlow';
import { libraryProblem } from '@/lib/agentLookups';
import { CLOUD_SINCE } from '@/lib/claudeStep';
import { claudeTasksApi } from '@/services/api';
import { Field, INPUT_CLASS } from './AgentFields';
import { TimesField } from './AgentStepFields';
import { ConnectionField } from './ConnectionField';
import { SavedKeyField } from './SavedKeyField';

type Settings = Record<string, any>;
const TASKS_PAGE = 'https://claude.ai/code/routines';
const LABEL = 'text-xs font-medium text-gray-700';
const OTHER = '__other__';

/** A task in Claude's own cloud: which one, what starts it, and where its result is found. */
export function ClaudeCloudTaskFields({ step, set }: { step: Step; set: (change: Settings) => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const live = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  const { data: old } = useQuery({ queryKey: ['library-problem', projectId, CLOUD_SINCE], queryFn: () => libraryProblem(projectId, CLOUD_SINCE), enabled: !!projectId, staleTime: 60_000 });
  const { data: tasks } = useQuery({ queryKey: ['claude-tasks'], queryFn: claudeTasksApi.list, staleTime: 60_000, retry: 1 });
  const cloud = (tasks ?? []).filter((t) => t.cloud_id);
  const id = CLOUD_TASK.exec(step.task_id ?? '')?.[1];
  const task = cloud.find((t) => t.cloud_id === id);
  const [typing, setTyping] = useState(false);
  const byHand = typing || !cloud.length || (!!step.task_id && !task);
  const [waits, setWaits] = useState(!!(step.result_repo || step.result_path) || step.result_repo === undefined);
  const byConnection = step.github_resource_key !== undefined;
  const anyBranch = step.result_branch === 'claude/*';

  return (
    <>
      {old && <p role="status" className="rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">{old.message}</p>}
      <Field label="Which task?">
        {cloud.length > 0 && (
          <select value={byHand ? OTHER : id ?? ''} onChange={(e) => { setTyping(e.target.value === OTHER); if (e.target.value !== OTHER) set({ task_id: e.target.value }); }} className={INPUT_CLASS}>
            <option value="" disabled>Choose a task…</option>
            {cloud.map((t) => <option key={t.cloud_id} value={t.cloud_id!}>{t.name}</option>)}
            <option value={OTHER}>Another one</option>
          </select>
        )}
        {byHand && <input aria-label="The task's id or address" value={step.task_id ?? ''} onChange={(e) => set({ task_id: e.target.value.trim() })} placeholder="trig_…, or the address from the box below" className={`${INPUT_CLASS} mt-1`} />}
      </Field>

      <div className="rounded-md border border-gray-200 bg-gray-50 p-3 text-xs text-gray-700">
        <p className="font-medium text-gray-900">Do this once in Claude</p>
        <ol className="mt-1 list-decimal space-y-1 pl-4">
          <li><a href={TASKS_PAGE} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">Open your tasks <ExternalLink className="h-3 w-3" /></a>, open {task ? <b>{task.name}</b> : 'the task'} and choose Edit.</li>
          <li>Under its triggers add <b>API</b>, and make a token. {task?.has_token ? 'This task has one already, but Claude shows a token only once: without it, make a new one. The old one then stops working.' : 'Claude shows it only once.'}</li>
          <li>Save the token here:</li>
        </ol>
        <div className="mt-1.5"><SavedKeyField projectId={projectId} componentType="claude_task" field="start_token" value={step.token_env_var ?? ''} onChange={(token_env_var) => set({ token_env_var })} canPaste={!live} /></div>
        <p className="mt-2">When the schedule here is on, take the schedule away in Claude, or it runs twice. Leave the task itself switched on: Claude doesn’t start one that is paused.</p>
      </div>

      <fieldset className="space-y-2">
        <legend className={LABEL}>Its result</legend>
        <label className="flex items-start gap-2 text-sm text-gray-800"><input type="checkbox" className="mt-0.5" checked={waits} onChange={(e) => { setWaits(e.target.checked); if (!e.target.checked) set({ result_repo: undefined, result_path: undefined, result_branch: undefined }); }} />
          <span>Wait for the file it saves in GitHub<span className="block text-xs text-gray-500">{waits ? 'Its content becomes the answer, and the run fails when no file comes.' : 'Without it, Dagster only knows that the task started: Claude doesn’t tell how it ended.'}</span></span></label>
        {waits && (
          <>
            <Field label="Repository"><input value={step.result_repo ?? ''} onChange={(e) => set({ result_repo: e.target.value.trim().replace(/^https:\/\/github\.com\//, '').replace(/(\.git)?\/?$/, '') || undefined })} placeholder="my-company/briefs" className={INPUT_CLASS} /></Field>
            <Field label="File" help="A * stands for any name. The first one that is new or changed after the start counts."><input value={step.result_path ?? ''} onChange={(e) => set({ result_path: e.target.value || undefined })} placeholder="briefs/*.md" className={INPUT_CLASS} /></Field>
            <Field label="Where does it save?">
              <select value={anyBranch ? 'claude' : step.result_branch ? 'one' : ''} onChange={(e) => set({ result_branch: e.target.value === 'claude' ? 'claude/*' : e.target.value === 'one' ? step.result_branch || 'main' : undefined })} className={INPUT_CLASS}>
                <option value="">On the main branch</option>
                <option value="claude">On a branch of its own (claude/…)</option>
                <option value="one">On a branch I name</option>
              </select>
            </Field>
            {step.result_branch !== undefined && !anyBranch && <input aria-label="Branch" value={step.result_branch} onChange={(e) => set({ result_branch: e.target.value.trim() })} className={INPUT_CLASS} />}
            <div className="space-y-1">
              <span className={LABEL}>Signing in to GitHub</span>
              <select aria-label="Signing in to GitHub" value={byConnection ? 'connection' : 'token'} onChange={(e) => set(e.target.value === 'connection' ? { github_resource_key: '', github_token_env_var: undefined } : { github_resource_key: undefined })} className={INPUT_CLASS}>
                <option value="token">With a token (not needed for a public repository)</option>
                <option value="connection">With a connection of this project</option>
              </select>
              {byConnection ? <ConnectionField value={step.github_resource_key ?? ''} wanted={['GitHubResource', 'GithubResource']} onChange={(github_resource_key) => set({ github_resource_key })} />
                : <SavedKeyField projectId={projectId} componentType="github" field="github_token" value={step.github_token_env_var ?? ''} onChange={(v) => set({ github_token_env_var: v || undefined })} canPaste={!live} />}
            </div>
            <TimesField label="Wait at most this many minutes" value={Math.round((step.timeout_seconds ?? 3600) / 60)} max={600} onChange={(m) => set({ timeout_seconds: m * 60 })} />
            <label className="flex items-center gap-2 text-sm text-gray-800"><input type="checkbox" checked={step.on_no_result === 'continue'} onChange={(e) => set({ on_no_result: e.target.checked ? 'continue' : undefined })} /> No file is fine: it may have nothing to do</label>
          </>
        )}
      </fieldset>
      <p className="text-xs text-gray-600">Its instructions stay in Claude. What goes into this step, such as the day, is sent along when it starts. Add a line to them like: “The message that starts this run says which day to work on.”</p>
    </>
  );
}
