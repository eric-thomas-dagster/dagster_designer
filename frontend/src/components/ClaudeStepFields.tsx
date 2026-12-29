import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { libraryProblem } from '@/lib/agentLookups';
import type { Step } from '@/lib/agentFlow';
import { asLooker, chosenOf, claudeStepSince, fromLooker, goneFrom, inFolder, lookingOnly, usesWeb, withChosen, withFolder, withWeb, type InFolder } from '@/lib/claudeStep';
import { claudeTasksApi, type ClaudeConnector } from '@/services/api';
import { Field, INPUT_CLASS } from './AgentFields';
import { AgentLookups } from './AgentLookups';
import { accountIn, ClaudeAccountPicker, useClaudeAccounts } from './ClaudeAccountPicker';
import { TimesField } from './AgentStepFields';
import { WorkPlace } from './WorkPlace';

type Settings = Record<string, any>;
const LEGEND = 'mb-1 text-sm font-medium text-gray-700';

/** What the person's own Claude may use for a step, and where it runs. */
export function ClaudeStepFields({ step, set }: { step: Step; set: (change: Settings) => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const since = claudeStepSince(step.claude_account_folder);
  const { data: old } = useQuery({ queryKey: ['library-problem', projectId, since], queryFn: () => libraryProblem(projectId, since), enabled: !!projectId, staleTime: 60_000 });
  const folder: string | undefined = step.claude_account_folder;
  const account = accountIn(useClaudeAccounts().data, folder);
  const { data: connectors, isLoading, isFetching, error, refetch } = useQuery({ queryKey: ['claude-connectors', account?.id ?? ''], queryFn: () => claudeTasksApi.connectors(account?.id), enabled: !folder || !!account?.signed_in, staleTime: 10 * 60_000, retry: false });
  const ready = connectors?.filter((c) => c.state === 'ready') ?? [];
  const waiting = connectors?.filter((c) => c.state === 'signed_out') ?? [];
  const late = connectors?.filter((c) => c.state === 'late') ?? [];
  const gone = connectors ? goneFrom(step, [...ready, ...late]) : [];
  const may = inFolder(step);
  const token = 'claude_token_env_var' in step && step.claude_token_env_var !== undefined;

  return (
    <>
      {old && <p role="status" className="rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">{old.message}</p>}
      <ClaudeAccountPicker label="Claude account" folder={folder} onChange={(f) => set({ claude_account_folder: f, claude_token_env_var: undefined })}
        extra={{ label: 'With a token, so it can run on Dagster+', chosen: token, onChoose: () => set({ claude_token_env_var: 'CLAUDE_CODE_OAUTH_TOKEN', claude_account_folder: undefined }) }} />
      {token && (
        <p className="text-xs text-gray-600">Run <code>claude setup-token</code> in a terminal and save what it shows as the key <code>{step.claude_token_env_var}</code>. It works for a year. Your Claude connectors don’t work with it: use this project’s tools below. Dagster+ also needs a Docker image with Claude Code in it.</p>
      )}
      <fieldset>
        <legend className={LEGEND}>What may it use?</legend>
        <label className="flex items-center gap-2 text-sm text-gray-800"><input type="checkbox" checked={usesWeb(step)} onChange={(e) => set(withWeb(step, e.target.checked))} /> Search and read the web</label>
        {!token && (
          <div className="mt-1 space-y-1">
            {ready.map((c) => <Connector key={c.id} connector={c} chosen={chosenOf(step, c)} onChange={(tools) => set(withChosen(step, c, tools))} />)}
            {isLoading && <p className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="h-3 w-3 animate-spin" /> Asking Claude what is connected to it…</p>}
            {error && <p className="text-xs text-gray-600">What is connected to your Claude couldn’t be read. Is Claude Code signed in on this computer?</p>}
            {waiting.length > 0 && <p className="text-xs text-gray-500">Not signed in, so not listed: {waiting.map((c) => c.name).join(', ')}. Connect them in Claude’s own settings.</p>}
            {late.length > 0 && <p className="text-xs text-gray-500">Didn’t answer just now: {late.map((c) => c.name).join(', ')}. <button type="button" disabled={isFetching} onClick={() => void refetch()} className="text-primary hover:underline disabled:opacity-60">{isFetching ? 'Asking…' : 'Ask again'}</button></p>}
            {gone.length > 0 && <p role="alert" className="text-xs text-amber-700">Not connected to your Claude any more: {gone.join(', ')}.</p>}
          </div>
        )}
      </fieldset>
      <Field label="Files">
        <select value={may} onChange={(e) => set(withFolder(step, e.target.value as InFolder))} className={INPUT_CLASS}>
          <option value="none">It can’t see any files</option>
          <option value="look">It may read files</option>
          <option value="change">It may read and change files</option>
          <option value="git">It may change files and use git itself</option>
        </select>
      </Field>
      {may !== 'none' && <WorkPlace step={step} set={set} changes={may !== 'look'} />}
      {may !== 'none' && (
        <label className="flex items-start gap-2 text-sm text-gray-800"><input type="checkbox" className="mt-1" checked={!!step.use_project_settings} onChange={(e) => set({ use_project_settings: e.target.checked || undefined })} />
          <span>Follow the folder’s own CLAUDE.md and Claude settings<span className="block text-xs text-gray-500">As Claude does when it works in that folder. Only for a folder you trust: its settings can start programs.</span></span>
        </label>
      )}
      <AgentLookups attributes={asLooker(step)} onChange={(c) => set(fromLooker(step, c))} />
      <Field label="Claude model">
        <select value={step.model ?? ''} onChange={(e) => set({ model: e.target.value || undefined })} className={INPUT_CLASS}>
          <option value="">The one Claude picks</option>
          {[...new Set(['opus', 'sonnet', 'haiku', ...(step.model ? [step.model] : [])])].map((m) => <option key={m} value={m}>{m[0].toUpperCase() + m.slice(1)}</option>)}
        </select>
      </Field>
      <TimesField label="Stop it after this many minutes" value={Math.round((step.timeout_seconds ?? 1800) / 60)} max={240} onChange={(m) => set({ timeout_seconds: m * 60 })} />
    </>
  );
}

/** One thing connected to the person's Claude. Ticking it gives the tools that only look; the rest is a choice. */
function Connector({ connector: c, chosen, onChange }: { connector: ClaudeConnector; chosen: string[]; onChange: (tools: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const looking = lookingOnly(c);
  const start = looking.length ? looking : c.tools;
  const more = chosen.filter((t) => !looking.includes(t)).length;
  return (
    <div>
      <label className="flex items-center gap-2 text-sm text-gray-800">
        <input type="checkbox" checked={chosen.length > 0} onChange={(e) => onChange(e.target.checked ? start : [])} />
        <span className="flex-1 truncate">{c.name}</span><span className="text-xs text-gray-500">Your Claude</span>
      </label>
      {chosen.length > 0 && (
        <div className="mb-1 ml-6 text-xs text-gray-600">
          {more ? `It can change things: ${more} of the ${chosen.length} tools it may use do more than look.` : 'It only looks, and changes nothing.'}{' '}
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="text-primary hover:underline">{open ? 'Done' : 'Choose'}</button>
          {open && (
            <div className="mt-1.5 rounded border border-gray-200 p-2">
              <div className="mb-1.5 flex gap-3">
                {looking.length > 0 && <button type="button" onClick={() => onChange(looking)} className="text-primary hover:underline">Only looking</button>}
                <button type="button" onClick={() => onChange(c.tools)} className="text-primary hover:underline">Everything</button>
              </div>
              <ul className="max-h-56 space-y-1 overflow-y-auto">
                {c.tools.map((t) => (
                  <li key={t}><label className="flex items-center gap-2 text-gray-900"><input type="checkbox" checked={chosen.includes(t)} disabled={chosen.length === 1 && chosen[0] === t} onChange={(e) => onChange(e.target.checked ? [...chosen, t] : chosen.filter((x) => x !== t))} /> {t.replace(/_/g, ' ')}</label></li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
