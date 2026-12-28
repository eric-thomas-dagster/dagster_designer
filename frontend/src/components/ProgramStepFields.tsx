import { useQuery } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import type { Step } from '@/lib/agentFlow';
import { libraryProblem } from '@/lib/agentLookups';
import { byTypeSafe, filesOf, PROGRAM_SINCE, PROGRAMS, searchesWeb, toolsOf, TYPESAFE, withFiles, withSearch, withTools, type Files } from '@/lib/programStep';
import { mcpApi } from '@/services/api';
import { Field, INPUT_CLASS } from './AgentFields';
import { AgentLookups } from './AgentLookups';
import { TimesField } from './AgentStepFields';
import { PathBrowseButton } from './PathField';
import { SavedKeyField } from './SavedKeyField';

type Settings = Record<string, any>;
const NOTE = 'text-xs text-gray-600';
const WARN = 'rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900';

function useTooOld() {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const { data } = useQuery({ queryKey: ['library-problem', projectId, PROGRAM_SINCE], queryFn: () => libraryProblem(projectId, PROGRAM_SINCE), enabled: !!projectId, staleTime: 60_000 });
  return data?.message;
}

/** The AI apps on this computer, for whether Codex or Vibe is there. */
export const useAiApps = () => useQuery({ queryKey: ['mcp-connection'], queryFn: mcpApi.connection, staleTime: 30_000, retry: false }).data?.apps;

/** What Codex or Vibe may use for a step, and who it signs in as. */
export function ProgramStepFields({ step, set }: { step: Step; set: (change: Settings) => void }) {
  const p = PROGRAMS[step.op];
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const live = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  const old = useTooOld();
  const app = useAiApps()?.find((a) => a.id === step.op);
  const byKey = step.api_key_env_var !== undefined;
  const files = filesOf(step);

  return (
    <>
      {old && <p role="status" className={WARN}>{old}</p>}
      {app && !app.found && <p role="status" className={WARN}>{p.app} isn’t on this computer. <a href={app.get} target="_blank" rel="noreferrer" className="underline">How to install it</a></p>}
      <Field label="Signing in">
        <select value={byKey ? 'key' : 'plan'} onChange={(e) => set({ api_key_env_var: e.target.value === 'key' ? '' : undefined })} className={INPUT_CLASS}>
          <option value="plan">With my {p.plan} account, on this computer</option>
          <option value="key">With an API key, so it can run on Dagster+</option>
        </select>
      </Field>
      {byKey ? (
        <>
          <SavedKeyField projectId={projectId} componentType={p.keyFrom.toLowerCase()} field="api_key" value={step.api_key_env_var ?? ''} onChange={(api_key_env_var) => set({ api_key_env_var })} canPaste={!live} />
          <p className={NOTE}>Paid per use at {p.keyFrom}. On Dagster+ {p.app} also has to be installed: {step.op === 'codex' ? 'add openai-codex-cli-bin to the project’s packages.' : 'that needs a Docker image with Vibe in it.'}</p>
        </>
      ) : <p className={NOTE}>Runs count toward your plan. Not signed in yet? Run <code>{p.signIn}</code> in a terminal once.</p>}
      <fieldset>
        <legend className="mb-1 text-sm font-medium text-gray-700">What may it use?</legend>
        <label className="flex items-center gap-2 text-sm text-gray-800"><input type="checkbox" checked={searchesWeb(step)} onChange={(e) => set(withSearch(step, e.target.checked))} /> Search {step.op === 'vibe' ? 'and read ' : ''}the web</label>
        <p className="mt-1 text-xs text-gray-500">What you connected to {step.op === 'codex' ? 'ChatGPT, such as Gmail,' : 'Vibe, such as your mail,'} isn’t available here. Use this project’s tools below.</p>
      </fieldset>
      <Field label="Files">
        <select value={files} onChange={(e) => set(withFiles(step, e.target.value as Files))} className={INPUT_CLASS}>
          <option value="none">It gets no folder</option>
          <option value="read">It may read a folder</option>
          <option value="change">It may read and change a folder</option>
        </select>
      </Field>
      {files !== 'none' && (
        <div className="flex gap-1.5">
          <input aria-label="Folder it works in" value={step.working_directory ?? ''} onChange={(e) => set({ working_directory: e.target.value })} placeholder="Folder it works in" className={INPUT_CLASS} />
          <PathBrowseButton name="working_directory" kind="directory" value={step.working_directory} onPicked={(working_directory) => set({ working_directory })} />
        </div>
      )}
      {step.op === 'codex' && <p className={NOTE}>{files === 'change' ? 'Codex can’t change files on Windows unless you set that up in Codex itself. On a Mac or Linux it works as it is.' : 'Codex can run commands that read files anywhere on this computer. It changes nothing.'}</p>}
      <AgentLookups attributes={toolsOf(step)} onChange={(c) => set(withTools(step, c))} />
      <TimesField label="Stop it after this many minutes" value={Math.round((step.timeout_seconds ?? 1800) / 60)} max={240} onChange={(m) => set({ timeout_seconds: m * 60 })} />
    </>
  );
}

/** For a step that checks or chooses: the agent's own model, or TypeSafe. `own` is what the agent uses. */
export function WhoDecides({ step, set, own }: { step: Step; set: (change: Settings) => void; own: { model: string; key?: string } }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const live = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  const old = useTooOld();
  const here = byTypeSafe(step);
  return (
    <div className="space-y-1.5">
      <Field label={step.op === 'verify' ? 'Who checks it?' : 'Who chooses?'}>
        <select value={here ? 'typesafe' : 'agent'} onChange={(e) => set(e.target.value === 'typesafe' ? { model: TYPESAFE, api_key_env_var: 'TYPESAFE_API_KEY' } : { model: own.model, api_key_env_var: own.key || undefined })} className={INPUT_CLASS}>
          <option value="agent">The agent’s own AI model</option>
          <option value="typesafe">TypeSafe, a second opinion for very little</option>
        </select>
      </Field>
      {here && (
        <>
          {old && <p role="status" className={WARN}>{old}</p>}
          <SavedKeyField projectId={projectId} componentType="typesafe" field="api_key" value={step.api_key_env_var ?? ''} onChange={(api_key_env_var) => set({ api_key_env_var })} canPaste={!live} />
          <p className={NOTE}>{step.op === 'verify' ? 'It checks every sentence by itself and names the ones that aren’t backed up.' : 'It says how sure it is, but not why.'} It is weak at sums and dates.</p>
        </>
      )}
    </div>
  );
}
