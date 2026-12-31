import { useQuery } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import type { Step } from '@/lib/agentFlow';
import { libraryProblem } from '@/lib/agentLookups';
import { byTypeSafe, filesOf, HERMES_PROVIDERS, HERMES_SINCE, hermesWay, PROGRAM_SINCE, PROGRAMS, runsCommandsIn, searchesWeb, toolsOf, TYPESAFE, withCommandsIn, withFiles, withHermes, withSearch, withTools, type Files, type HermesWay } from '@/lib/programStep';
import { mcpApi } from '@/services/api';
import { Field, INPUT_CLASS } from './AgentFields';
import { AgentLookups } from './AgentLookups';
import { AgentEnvironment } from './AgentEnvironment';
import { WorkPlace } from './WorkPlace';
import { SavedKeyField } from './SavedKeyField';

type Settings = Record<string, any>;
const NOTE = 'text-xs text-gray-600';
const WARN = 'rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900';

function useTooOld(since = PROGRAM_SINCE) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const { data } = useQuery({ queryKey: ['library-problem', projectId, since], queryFn: () => libraryProblem(projectId, since), enabled: !!projectId, staleTime: 60_000 });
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
          <option value="none">It gets no files</option>
          <option value="read">It may read files</option>
          <option value="change">It may read and change files</option>
        </select>
      </Field>
      {files !== 'none' && <WorkPlace step={step} set={set} changes={files === 'change'} />}
      {step.op === 'codex' && <p className={NOTE}>{files === 'change' ? 'Codex can’t change files on Windows unless you set that up in Codex itself. On a Mac or Linux it works as it is.' : 'Codex can run commands that read files anywhere on this computer. It changes nothing.'}</p>}
      <AgentLookups attributes={toolsOf(step)} onChange={(c) => set(withTools(step, c))} />
      <AgentEnvironment key={step.id} step={step} set={set} app={p.app} />
    </>
  );
}

/** Which Hermes does a step, and what it may use there. */
export function HermesStepFields({ step, set }: { step: Step; set: (change: Settings) => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const live = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  const old = useTooOld(HERMES_SINCE);
  const app = useAiApps()?.find((a) => a.id === 'hermes');
  const way = hermesWay(step);
  const files = filesOf(step), commands = runsCommandsIn(step);
  const provider = HERMES_PROVIDERS[step.provider ?? ''];
  return (
    <>
      {old && <p role="status" className={WARN}>{old}</p>}
      {way !== 'server' && app && !app.found && <p role="status" className={WARN}>Hermes isn’t on this computer. <a href={app.get} target="_blank" rel="noreferrer" className="underline">How to install it</a></p>}
      <Field label="Which Hermes">
        <select value={way} onChange={(e) => set(withHermes(step, e.target.value as HermesWay))} className={INPUT_CLASS}>
          <option value="plan">Mine, as it is set up on this computer</option>
          <option value="key">A fresh one for this step, with an API key</option>
          <option value="server">One on a server, so it can run on Dagster+</option>
        </select>
      </Field>
      {way === 'plan' && <p className={NOTE}>It uses the AI your Hermes is set to. Not set up yet? Run <code>hermes model</code> in a terminal once. If you stop a run halfway, your Hermes still finishes what it was doing.</p>}
      {way === 'key' && !step.api_base_env_var && (
        <>
          <Field label="AI">
            <select value={step.provider ?? ''} onChange={(e) => set({ provider: e.target.value, model: HERMES_PROVIDERS[e.target.value].like, api_key_env_var: '' })} className={INPUT_CLASS}>
              {!provider && <option value={step.provider ?? ''}>{step.provider || 'Choose one…'}</option>}
              {Object.entries(HERMES_PROVIDERS).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
            </select>
          </Field>
          <Field label="Model" help="Its name, as this AI’s own site writes it.">
            <input value={step.model ?? ''} spellCheck={false} onChange={(e) => set({ model: e.target.value })} className={INPUT_CLASS} />
          </Field>
          <Field label="API key"><SavedKeyField key={step.provider} projectId={projectId} componentType={provider?.keyFrom ?? 'hermes'} field="api_key" value={step.api_key_env_var ?? ''} onChange={(api_key_env_var) => set({ api_key_env_var })} canPaste={!live} /></Field>
        </>
      )}
      {way === 'key' && <p className={NOTE}>It knows nothing of your own Hermes and is gone afterwards. On Dagster+, Hermes also has to be installed: that needs a Docker image with Hermes in it.</p>}
      {way === 'server' ? (
        <>
          <Field label="Address of the server"><SavedKeyField projectId={projectId} componentType="hermes" field="server_url" value={step.server_url_env_var ?? ''} onChange={(server_url_env_var) => set({ server_url_env_var })} canPaste={!live} /></Field>
          <Field label="Its key"><SavedKeyField projectId={projectId} componentType="hermes" field="server_key" value={step.server_key_env_var ?? ''} onChange={(server_key_env_var) => set({ server_key_env_var })} canPaste={!live} /></Field>
          <p className={NOTE}>It works with the tools, files and AI it has there. Turn on its API server there first, with a key you make up. <a href="https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server" target="_blank" rel="noreferrer" className="underline">How to</a></p>
        </>
      ) : (
        <>
          <fieldset>
            <legend className="mb-1 text-sm font-medium text-gray-700">What may it use?</legend>
            <label className="flex items-center gap-2 text-sm text-gray-800"><input type="checkbox" checked={searchesWeb(step)} onChange={(e) => set(withSearch(step, e.target.checked))} /> Search and read the web</label>
            <label className="mt-1 flex items-center gap-2 text-sm text-gray-800"><input type="checkbox" checked={files === 'change'} onChange={(e) => set(withFiles(step, e.target.checked ? 'change' : 'none'))} /> Read and change files</label>
            <label className="mt-1 flex items-center gap-2 text-sm text-gray-800"><input type="checkbox" checked={commands} onChange={(e) => set(withCommandsIn(step, e.target.checked))} /> Run commands</label>
          </fieldset>
          {(commands || files === 'change') && <p className={WARN}>{commands ? 'It can then do what you can do on the computer it runs on, also outside its folder.' : 'It can also read files outside its folder.'} For work with text from strangers, such as emails, use one on a server of its own.</p>}
          {files !== 'none' && <WorkPlace step={step} set={set} changes />}
          {way === 'plan' ? <p className={NOTE}>To let it use this project’s tools, pick a fresh one with an API key above.</p> : (
            <>
              <AgentLookups attributes={toolsOf(step)} onChange={(c) => set(withTools(step, c))} />
              <AgentEnvironment key={step.id} step={step} set={set} app="Hermes" />
            </>
          )}
        </>
      )}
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
