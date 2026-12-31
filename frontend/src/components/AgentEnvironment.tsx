import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { libraryProblem } from '@/lib/agentLookups';
import type { Step } from '@/lib/agentFlow';
import { commandsOf, ENVIRONMENT_SINCE, inShort, listed, needsEnvironment, PACKAGE_SITES, runsCommands, siteName, withCommands } from '@/lib/agentEnvironment';
import { connectionsApi } from '@/services/api';
import { Field, INPUT_CLASS } from './AgentFields';
import { TimesField } from './AgentStepFields';
import { KeyFromPlus } from './KeyFromPlus';

type Settings = Record<string, any>;
const NOTE = 'text-xs text-gray-500';
const WARN = 'rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900';
const onWindows = () => /Windows/i.test(navigator.userAgent);

/** What the agent gets to work with on the computer it runs on. */
export function AgentEnvironment({ step, set, app }: { step: Step; set: (change: Settings) => void; /** Claude, Codex, … */ app: string }) {
  const claude = step.op === 'claude_code';
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const [open, setOpen] = useState(() => needsEnvironment(step) || (claude && commandsOf(step).length > 0));
  const uses = needsEnvironment(step);
  const { data: old } = useQuery({ queryKey: ['library-problem', projectId, ENVIRONMENT_SINCE], queryFn: () => libraryProblem(projectId, ENVIRONMENT_SINCE), enabled: !!projectId && uses, staleTime: 60_000 });
  const Arrow = open ? ChevronDown : ChevronRight;
  return (
    <section aria-label="Environment" className="rounded-md border border-gray-200">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2 text-left">
        <Arrow className="h-4 w-4 shrink-0 text-gray-500" />
        <span className="text-sm font-medium text-gray-800">Environment</span>
        {!open && <span className="truncate text-xs text-gray-500">{inShort(step, claude)}</span>}
      </button>
      {open && (
        <div className="space-y-3 border-t border-gray-200 p-3">
          {uses && old && <p role="status" className={WARN}>{old.message}</p>}
          <Keys step={step} set={set} projectId={projectId} app={app} />
          {claude && <Commands step={step} set={set} />}
          {claude && <Websites step={step} set={set} />}
          <Field label="Run this before it starts" help="In the folder it works in. When it fails, the agent isn’t started.">
            <textarea rows={2} spellCheck={false} value={step.setup_command ?? ''} onChange={(e) => set({ setup_command: e.target.value || undefined })} placeholder="uv sync" className={`${INPUT_CLASS} font-mono`} />
          </Field>
          <TimesField label="Stop it after this many minutes" value={Math.round((step.timeout_seconds ?? 1800) / 60)} max={350} onChange={(m) => set({ timeout_seconds: m * 60 })} />
          <p className={NOTE}>All of this is on the computer that runs it: this one now, and once published, wherever your Dagster code runs. On Dagster+ Serverless each run gets 4 CPUs and 16 GB of memory. On your own servers, you decide.</p>
        </div>
      )}
    </section>
  );
}

function Keys({ step, set, projectId, app }: { step: Step; set: (change: Settings) => void; projectId: string; app: string }) {
  const { data } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId });
  const [typed, setTyped] = useState('');
  const chosen: string[] | undefined = step.env_vars;
  const saved = data?.keys ?? [];
  const names = [...new Set([...saved.map((k) => k.name), ...(chosen ?? [])])].sort();
  const empty = data ? (chosen ?? []).filter((n) => !saved.find((k) => k.name === n)?.filled_in) : [];
  const add = () => {
    const name = typed.trim();
    if (/^[A-Za-z_]\w*$/.test(name)) { set({ env_vars: [...new Set([...(chosen ?? []), name])] }); setTyped(''); }
  };
  return (
    <div className="space-y-1.5">
      <Field label="Keys it can use">
        <select value={chosen ? 'some' : 'all'} onChange={(e) => set({ env_vars: e.target.value === 'some' ? [] : undefined })} className={INPUT_CLASS}>
          <option value="all">All of this project’s keys</option>
          <option value="some">Only the ones I pick</option>
        </select>
      </Field>
      {chosen && (
        <>
          <ul className="max-h-44 space-y-1 overflow-y-auto rounded border border-gray-200 p-2">
            {names.map((n) => (
              <li key={n}><label className="flex items-center gap-2 font-mono text-xs text-gray-900">
                <input type="checkbox" checked={chosen.includes(n)} onChange={(e) => set({ env_vars: e.target.checked ? [...chosen, n] : chosen.filter((x) => x !== n) })} /> <span className="break-all">{n}</span>
              </label></li>
            ))}
            {!names.length && <li className={NOTE}>This project has no saved keys.</li>}
          </ul>
          <div className="flex gap-1.5">
            <input aria-label="Name of another key" value={typed} spellCheck={false} autoComplete="off" onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} placeholder="Name of another key" className={`${INPUT_CLASS} font-mono`} />
            <button type="button" onClick={add} disabled={!/^[A-Za-z_]\w*$/.test(typed.trim())} className="shrink-0 rounded-md border border-gray-300 px-3 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">Add</button>
          </div>
          {empty.length > 0 && <p role="alert" className={WARN}>No value saved yet for {empty.join(', ')}. Save it on the Connections page, under Saved keys, or untick it: without it the agent doesn’t start.</p>}
          {empty.map((n) => <KeyFromPlus key={n} projectId={projectId} names={[n]} sayName />)}
        </>
      )}
      <p className={NOTE}>{app} can read the keys it gets, so give it ones that can do no more than it should. How it signs in itself, and to GitHub, is set above and always works.</p>
    </div>
  );
}

function Commands({ step, set }: { step: Step; set: (change: Settings) => void }) {
  const commands = commandsOf(step);
  const [some, setSome] = useState(commands !== 'any' && commands.length > 0);
  const kind = commands === 'any' ? 'any' : some ? 'some' : 'none';
  return (
    <div className="space-y-1.5">
      <Field label="Commands it may run">
        <select value={kind} onChange={(e) => { setSome(e.target.value === 'some'); set(withCommands(step, e.target.value === 'any' ? 'any' : [])); }} className={INPUT_CLASS}>
          <option value="none">None</option>
          <option value="some">Only these</option>
          <option value="any">Any command</option>
        </select>
      </Field>
      {kind === 'some' && <Lines label="Commands" value={commands as string[]} onChange={(c) => set(withCommands(step, c))} placeholder={'uv *\n./scripts/*'} help="One on each line. A * stands for whatever comes after it." />}
      {kind === 'any' && <p className={WARN}>It can then do anything you can do on the computer it runs on: read, change and delete files, also outside its folder.</p>}
    </div>
  );
}

function Websites({ step, set }: { step: Step; set: (change: Settings) => void }) {
  const sites: string[] | undefined = step.allowed_domains;
  return (
    <div className="space-y-1.5">
      <Field label="Websites it can reach">
        <select value={sites ? 'some' : 'any'} onChange={(e) => set({ allowed_domains: e.target.value === 'some' ? [] : undefined })} className={INPUT_CLASS}>
          <option value="any">Any website</option>
          <option value="some">Only these</option>
        </select>
      </Field>
      {sites && (
        <>
          <Lines label="Websites" value={sites} onChange={(d) => set({ allowed_domains: [...new Set(d.map(siteName))] })} placeholder={'docs.dagster.io\n*.dagster.cloud'} help="One on each line. *. in front stands for everything under it. Searching the web, and the tools you give it, aren’t limited by this." />
          {PACKAGE_SITES.some((s) => !sites.includes(s)) && <button type="button" onClick={() => set({ allowed_domains: [...new Set([...sites, ...PACKAGE_SITES])] })} className="text-xs text-primary hover:underline">Add the sites packages come from</button>}
          {runsCommands(step) && (onWindows()
            ? <p role="alert" className={WARN}>On Windows nothing can keep its commands to these websites, so it won’t start on this computer. A Mac can, and a Linux server that is set up for it. To run it here, choose any website or no commands{step.allowed_tools?.includes('Bash(git *)') ? ' (git is one too)' : ''}.</p>
            : <p className={NOTE}>For its commands, Claude Code’s own protection does this. On Linux it needs bubblewrap and socat, and a server that allows them. Where it can’t work, the step stops and says so.</p>)}
        </>
      )}
    </div>
  );
}

/** A list, one on each line. What is typed stays as typed until the field is left. */
function Lines({ label, value, onChange, placeholder, help }: { label: string; value: string[]; onChange: (lines: string[]) => void; placeholder: string; help: string }) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <div>
      <textarea aria-label={label} rows={3} spellCheck={false} value={typed ?? value.join('\n')} placeholder={placeholder} className={`${INPUT_CLASS} font-mono`}
        onChange={(e) => { setTyped(e.target.value); onChange(listed(e.target.value)); }} onBlur={() => setTyped(null)} />
      <p className={NOTE}>{help}</p>
    </div>
  );
}
