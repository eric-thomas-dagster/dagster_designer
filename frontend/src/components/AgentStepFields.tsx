import { useMemo, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Loader2, Plus, X } from 'lucide-react';
import { current } from '@/lib/ingestionCatalog';
import { useLiveAgent } from '@/lib/liveAgent';
import { useProjectStore } from '@/hooks/useProject';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { conditionOf, detailsOf, readable, readsFrom, rulesOf, stepsOf, TESTS, toId, type Rule, type Step } from '@/lib/agentFlow';
import { withServer } from '@/lib/agentCanvas';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi, API_BASE, assetsApi, filesApi, type ComponentSetting } from '@/services/api';
import { Field, INPUT_CLASS, Instructions, LINK } from './AgentFields';
import { asksWhere, canAsk, withAsks } from '@/lib/agentAsks';
import { CHAT_NAMES } from '@/lib/approvalStep';
import { AskInChat } from './AskInChat';
import { LookupPicker } from './LookupPicker';
import { AddAgentTools, ServerToolList, useAgentTools } from './AgentTools';

type Settings = Record<string, any>;
type SetStep = (change: Settings) => void;
const words = (e: any) => friendlyError(e?.response?.data?.detail ?? e?.message ?? String(e)).summary;

/** A whole number between two others, that can be emptied while typing. */
export function TimesField({ label, value, min = 1, max, onChange }: { label: string; value: number; min?: number; max: number; onChange: (n: number) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <Field label={label}>
      <input type="number" min={min} max={max} value={typed ?? value} className={INPUT_CLASS} onBlur={() => setTyped(null)}
        onChange={(e) => { setTyped(e.target.value); const n = Math.round(Number(e.target.value)); if (e.target.value && n >= min && n <= max) onChange(n); }} />
    </Field>
  );
}

/** The outcomes of a decision, and when each is the right one. */
export function OutcomeFields({ value, onChange }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const rows = Object.entries(value);
  const [names, setNames] = useState<Record<number, string>>({});
  const put = (next: [string, string][]) => onChange(Object.fromEntries(next));
  const rename = (i: number) => {
    const name = toId(names[i] ?? '');
    if (name && !rows.some(([n], j) => n === name && j !== i)) put(rows.map(([n, w], j) => [j === i ? name : n, w]));
    setNames({});
  };
  const add = () => { let n = rows.length + 1; while (`outcome_${n}` in value) n++; put([...rows, [`outcome_${n}`, '']]); };
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-xs font-medium text-gray-700">What can it decide?</legend>
      {rows.map(([name, when], i) => (
        <div key={i} className="space-y-1 rounded border border-gray-200 bg-gray-50 p-2">
          <div className="flex gap-1.5">
            <input aria-label={`Outcome ${i + 1}`} value={names[i] ?? readable(name)} onChange={(e) => setNames({ [i]: e.target.value })} onBlur={() => names[i] !== undefined && rename(i)} className={INPUT_CLASS} />
            {rows.length > 2 && <button type="button" onClick={() => put(rows.filter((_, j) => j !== i))} aria-label={`Remove ${readable(name)}`} className="text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>}
          </div>
          <input aria-label={`When to pick ${readable(name)}`} value={when} onChange={(e) => put(rows.map(([n, w], j) => [n, j === i ? e.target.value : w]))} placeholder="When is this the right one?" className={INPUT_CLASS} />
        </div>
      ))}
      <button type="button" onClick={add} className={LINK}><Plus className="h-3.5 w-3.5" /> Add an outcome</button>
    </fieldset>
  );
}

export function ApprovalFields({ attributes, step, set, onChange }: { attributes: Settings; step: Step; set: SetStep; onChange?: (next: Settings) => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const where = asksWhere(attributes);
  if (step.asks && where) {
    const people: string[] = step.asks.people ?? [];
    const pick = (next: string[]) => set({ asks: { people: next } });
    const connection = where.at.resource_key, app = CHAT_NAMES[where.chat];
    return (
      <>
        <p className="text-xs text-gray-600">When the agent is done, it shows its answer in the {app} conversation and asks for a yes there. After a yes the answer is posted. After a no it isn’t. Nothing waits in between, so people can go on asking.</p>
        <div><span className="block text-xs font-medium text-gray-700">Who may say yes or no</span>
          {where.chat === 'slack_approval_gate' && connection
            ? <LookupPicker projectId={projectId} lookup={{ what: 'slack_people', noun: 'person', connection, keep: 'id', many: true }} label="Who may say yes or no" value={people} read={idsFrom} onChange={pick} />
            : <PeopleIds value={people} onChange={pick} />}
          <span className="mt-0.5 block text-[11px] text-gray-500">{where.chat === 'slack_approval_gate' ? 'Anyone else’s reaction is ignored.' : 'Their Microsoft user IDs, with a comma between them. An admin finds them in Microsoft Entra under Users, as Object ID.'}</span>
        </div>
      </>
    );
  }
  return (
    <>
      {onChange && canAsk(attributes, step) && (
        <div className="rounded border border-violet-200 bg-violet-50 p-2 text-xs text-gray-700">
          Nothing comes after this, so the agent doesn’t have to stop for it. <button type="button" className="font-medium text-primary hover:underline" onClick={() => onChange(withAsks(attributes, step.id, { people: [] }))}>Ask in the {CHAT_NAMES[where!.chat]} conversation instead</button>
        </div>
      )}
      <Instructions rows={2} label="What should they know before they decide? (optional)" value={step.summary} onChange={(v) => set({ summary: v || undefined })} />
      <p className="text-xs text-gray-500">The agent stops here. The question shows up on the Agents page with what this step reads. After a yes it carries on by itself.</p>
      <AskInChat step={step} />
    </>
  );
}

const idsFrom = (text: string): string[] => [...new Set(text.split(/[\s,]+/).filter(Boolean))];
function PeopleIds({ value, onChange }: { value: string[]; onChange: (next: string[]) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  return <input aria-label="Who may say yes or no" value={typed ?? value.join(', ')} onChange={(e) => { setTyped(e.target.value); onChange(idsFrom(e.target.value)); }} onBlur={() => setTyped(null)} className={INPUT_CLASS} />;
}

/** The columns a step may find in what it reads, as far as they are known. */
function useColumns(attributes: Settings, step: Step): string[] {
  const projectId = useProjectStore((s) => s.currentProject?.id);
  const { data } = useQuery({ queryKey: ['known-schemas', projectId], queryFn: () => assetsApi.knownSchemas(projectId!), enabled: !!projectId, staleTime: 60_000 });
  return useMemo(() => {
    const steps = stepsOf(attributes);
    // Rows keep their columns through the steps that only pick or arrange them.
    for (let at: Step | undefined = step, turns = 0; at && turns <= steps.length; turns++) {
      const from: string = readsFrom(at)[0];
      const before = steps.find((s) => s.id === from);
      if (!before) return data?.[attributes.source?.upstream_asset_key]?.columns ?? [];
      if (before.op === 'extract') return detailsOf(before.output_schema).map((d) => d.name);
      if (!['filter', 'approve'].includes(before.op)) return [];
      at = before;
    }
    return [];
  }, [attributes, step, data]);
}

/** Which rows to keep, or what to group them by. */
export function RuleFields({ attributes, step, set, grouping = false }: { attributes: Settings; step: Step; set: SetStep; grouping?: boolean }) {
  const columns = useColumns(attributes, step);
  const list = `columns-${step.id}`;
  const known = <datalist id={list}>{columns.map((c) => <option key={c} value={c} />)}</datalist>;
  const read = rulesOf(step.condition);
  // A rule without a column yet isn't written down, so it's kept here.
  const [draft, setDraft] = useState<{ rules: Rule[]; any: boolean } | null>(null);
  if (grouping) {
    return (
      <Field label="Put together the rows with the same" help="The name of a column.">
        <input list={list} value={step.key ?? ''} onChange={(e) => set({ key: e.target.value })} placeholder="customer" className={INPUT_CLASS} />{known}
      </Field>
    );
  }
  if (!read && !draft) return <Field label="Keep rows where" help="Written as a pandas query."><input value={step.condition ?? ''} onChange={(e) => set({ condition: e.target.value })} className={`${INPUT_CLASS} font-mono !text-xs`} /></Field>;
  const now = draft ?? read!;
  const rules = now.rules.length ? now.rules : [{ column: '', test: '==', value: '' }];
  const put = (next: Rule[], any = now.any) => { setDraft({ rules: next, any }); set({ condition: conditionOf(next, any) }); };
  const change = (i: number, c: Partial<Rule>) => put(rules.map((r, j) => (j === i ? { ...r, ...c } : r)));
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-xs font-medium text-gray-700">Keep rows where</legend>
      {known}
      {rules.map((r, i) => (
        <div key={i} className="space-y-1 rounded border border-gray-200 bg-gray-50 p-2">
          <div className="flex gap-1.5">
            <input aria-label="Column" list={list} value={r.column} onChange={(e) => change(i, { column: e.target.value })} placeholder="Column" className={INPUT_CLASS} />
            {rules.length > 1 && <button type="button" onClick={() => put(rules.filter((_, j) => j !== i))} aria-label="Remove this rule" className="text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>}
          </div>
          <div className="flex gap-1.5">
            <select aria-label="How to compare" value={r.test} onChange={(e) => change(i, { test: e.target.value })} className={INPUT_CLASS}>{Object.entries(TESTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
            <input aria-label="Value" value={r.value} onChange={(e) => change(i, { value: e.target.value })} placeholder="Value" className={INPUT_CLASS} />
          </div>
        </div>
      ))}
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => put([...rules, { column: '', test: '==', value: '' }])} className={LINK}><Plus className="h-3.5 w-3.5" /> Add a rule</button>
        {rules.length > 1 && (
          <select aria-label="How many rules have to fit" value={now.any ? 'any' : 'all'} onChange={(e) => put(rules, e.target.value === 'any')} className="rounded border border-gray-300 bg-white px-1.5 py-0.5 text-xs">
            <option value="all">All of them have to fit</option><option value="any">One of them is enough</option>
          </select>
        )}
      </div>
    </fieldset>
  );
}

const START = `def run(text: str) -> dict:
    """Gets what comes into this step, and gives back its result."""
    result = text.strip()
    return {"result": result}
`;
/** Code of the person's own. It's a file of the project, so it goes along to GitHub and Dagster+. */
export function PythonFields({ attributes, step, set }: { attributes: Settings; step: Step; set: SetStep }) {
  const project = useProjectStore((s) => s.currentProject);
  const live = useLiveAgent();
  const isDark = useIsDarkMode();
  const root = project?.root_module || project?.directory_name;
  const module = String(step.entry_module || `${root}.agent_code.${attributes.asset_name_prefix || 'agent'}_${step.id}`);
  const path = `src/${module.replace(/\./g, '/')}.py`;
  const ours = !!root && module.startsWith(`${root}.`);
  const { data: saved, isLoading } = useQuery({
    queryKey: ['agent-code', project?.id, path], enabled: !!project && ours && !!step.entry_module, retry: false, staleTime: Infinity,
    queryFn: async () => (await filesApi.read(project!.id, path)).content,
  });
  const [typed, setTyped] = useState<string | null>(null);
  const [state, setState] = useState<'saving' | 'saved' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const code = typed ?? saved ?? START;
  const now = useRef({ code, set });
  now.current = { code, set };
  if (!project) return null;
  if (live) return <p className="text-xs text-gray-600">Runs <code>{step.entry_callable}</code> in <code>{module}</code>. Its code is changed in the repository.</p>;
  if (!ours) return <p className="text-xs text-gray-600">Runs <code>{step.entry_callable}</code> in <code>{module}</code>. Change it under “Everything about this step”.</p>;
  const save = async () => {
    const writing = now.current.code;
    setState('saving');
    setProblem(null);
    try {
      await filesApi.write(project.id, path, writing);
      if (!step.entry_module) now.current.set({ entry_module: module });
      setState('saved');
    } catch (e) { setState(null); setProblem(words(e)); }
  };
  return (
    <div>
      <p className="mb-1 text-xs font-medium text-gray-700">Your code</p>
      <div className="overflow-hidden rounded-md border border-gray-300">
        {isLoading ? <p role="status" className="p-2 text-xs text-gray-500">Opening the file…</p> : (
          <Editor height="240px" language="python" value={code} theme={isDark ? 'vs-dark' : 'vs-light'} onChange={(v) => { setTyped(v ?? ''); setState(null); }}
            onMount={(editor) => editor.onDidBlurEditorText(() => { if (now.current.code !== START) void save(); })}
            options={{ minimap: { enabled: false }, fontSize: 12, scrollBeyondLastLine: false, wordWrap: 'on', lineNumbers: 'off', folding: false }} />
        )}
      </div>
      <div className="mt-1.5 flex items-center gap-2 text-xs">
        <button type="button" onClick={save} disabled={state === 'saving'} className="rounded-md border border-gray-300 bg-white px-2.5 py-1 text-gray-700 hover:bg-gray-50 disabled:opacity-50">{state === 'saving' ? 'Saving…' : 'Save the code'}</button>
        {state === 'saved' && <span role="status" className="text-green-700">Saved</span>}
      </div>
      <p className="mt-1.5 break-words text-[11px] text-gray-500">Kept in <code>{path}</code>. Keep the name <code>{step.entry_callable}</code>, and give back <code>{'{"result": …}'}</code>. A package it needs can be added under Project.</p>
      {problem && <p role="alert" className="mt-1 text-xs text-red-700">{problem}</p>}
    </div>
  );
}

/** A library component that changes rows, with its own settings. */
export function ComponentFields({ step, set }: { step: Step; set: SetStep }) {
  const [search, setSearch] = useState('');
  const [choosing, setChoosing] = useState(!step.component_type);
  const { data: manifest, isLoading } = useQuery({
    queryKey: ['community-templates-manifest'], staleTime: 15 * 60_000,
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/templates/manifest`);
      if (!res.ok) throw new Error('The list of components could not be loaded.');
      return res.json() as Promise<{ components: { id: string; name: string; category: string; description?: string; component_type?: string }[] }>;
    },
  });
  const all = useMemo(() => current(manifest?.components).filter((c) => c.category === 'transformation' && c.component_type), [manifest]);
  const chosen = all.find((c) => c.component_type === step.component_type);
  const { data: form, isFetching, error } = useQuery({ queryKey: ['component-in-agent', chosen?.id], queryFn: () => agentsApi.componentForm(chosen!.id), enabled: !!chosen, staleTime: 15 * 60_000, retry: false });
  const found = all.filter((c) => `${c.name} ${c.description ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()));
  const settings: Settings = step.attributes ?? {};
  const put = (name: string, value: unknown) => {
    const next = { ...settings };
    if (value === undefined || value === '') delete next[name]; else next[name] = value;
    set({ attributes: next });
  };
  if (choosing) {
    return (
      <div>
        <Field label="Which component?"><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search, such as “sort” or “duplicates”" className={INPUT_CLASS} /></Field>
        {isLoading && <p role="status" className="mt-1 text-xs text-gray-500">Loading the list…</p>}
        <ul className="mt-1.5 max-h-64 overflow-y-auto rounded-md border border-gray-200">
          {found.slice(0, 60).map((c) => (
            <li key={c.id}>
              <button type="button" className="block w-full border-b border-gray-100 px-2.5 py-1.5 text-left hover:bg-gray-50" onClick={() => { if (c.component_type !== step.component_type) set({ component_type: c.component_type, attributes: {} }); setChoosing(false); }}>
                <span className="block text-sm text-gray-900">{c.name}</span><span className="line-clamp-2 block text-xs text-gray-500">{c.description}</span>
              </button>
            </li>
          ))}
          {!isLoading && !found.length && <li className="p-2 text-xs text-gray-500">Nothing in the library matches that.</li>}
        </ul>
      </div>
    );
  }
  const show = (f: ComponentSetting) => <Setting key={`${step.component_type}:${f.name}`} field={f} value={settings[f.name]} onChange={(v) => put(f.name, v)} />;
  const fields = form?.fields ?? [];
  const rest = fields.filter((f) => !f.required);
  return (
    <div className="space-y-3">
      <button type="button" onClick={() => setChoosing(true)} className="flex w-full items-center justify-between rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-left text-sm">
        <span className="truncate">{chosen?.name ?? String(step.component_type).split('.').pop()}</span><ChevronDown className="h-4 w-4 flex-shrink-0 text-gray-400" />
      </button>
      {chosen?.description && <p className="text-xs text-gray-500">{chosen.description}</p>}
      {isFetching && <p role="status" className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading its settings…</p>}
      {(form?.problem || error) && <p role="alert" className="text-xs text-red-700">{form?.problem ?? words(error)}</p>}
      {fields.filter((f) => f.required).map(show)}
      {rest.length > 0 && (
        <details className="text-xs" open={rest.length === fields.length || undefined}><summary className="cursor-pointer select-none text-gray-500 hover:text-gray-700">{rest.length === fields.length ? 'Settings' : 'More settings'}</summary><div className="mt-2 space-y-3">{rest.map(show)}</div></details>
      )}
    </div>
  );
}

function Setting({ field: f, value, onChange }: { field: ComponentSetting; value: unknown; onChange: (v: unknown) => void }) {
  const label = f.required ? f.label : `${f.label} (optional)`;
  const written = f.type === 'array' && f.text_items ? (Array.isArray(value) ? value.join(', ') : '') : f.type === 'object' || f.type === 'array' ? (value === undefined ? '' : JSON.stringify(value)) : String(value ?? '');
  const [typed, setTyped] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  if (f.options || f.type === 'boolean') {
    const options = f.options ?? ['true', 'false'];
    return (
      <Field label={label} help={f.help}>
        <select value={written} onChange={(e) => onChange(f.type === 'boolean' && e.target.value ? e.target.value === 'true' : e.target.value)} className={INPUT_CLASS}>
          <option value="">{f.default === null || f.default === undefined ? 'Choose' : `As usual (${f.type === 'boolean' ? (f.default ? 'yes' : 'no') : f.default})`}</option>
          {options.map((o) => <option key={o} value={o}>{f.type === 'boolean' ? (o === 'true' ? 'Yes' : 'No') : o}</option>)}
        </select>
      </Field>
    );
  }
  const take = (text: string) => {
    setTyped(text);
    setBad(false);
    if (!text.trim()) return onChange(undefined);
    if (f.type === 'integer' || f.type === 'number') { const n = Number(text); return Number.isFinite(n) ? onChange(n) : setBad(true); }
    if (f.type === 'array' && f.text_items) return onChange(text.split(',').map((s) => s.trim()).filter(Boolean));
    if (f.type === 'array' || f.type === 'object') { try { onChange(JSON.parse(text)); } catch { setBad(true); } return; }
    onChange(text);
  };
  return (
    <Field label={label} help={`${f.help}${f.type === 'array' && f.text_items ? ' Separate them with commas.' : ''}`}>
      <input value={typed ?? written} onChange={(e) => take(e.target.value)} onBlur={() => { if (!bad) setTyped(null); }} placeholder={f.default === null || f.default === undefined ? (f.type === 'object' ? '{"column": "sum"}' : '') : String(f.default)} className={INPUT_CLASS} />
      {bad && <span className="mt-0.5 block text-[11px] text-red-700">{f.type === 'integer' || f.type === 'number' ? 'This has to be a number.' : "This isn't valid JSON yet."}</span>}
    </Field>
  );
}

/** What a tool gets for one of its settings. What is typed stays as it is until the field is left: "0." is on its way to 0.5. */
function ToolValue({ value, yesNo, onChange }: { value: unknown; yesNo: boolean; onChange: (v: string) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const written = typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  if (yesNo && ['', 'true', 'false'].includes(written)) {
    return <select value={written} onChange={(e) => onChange(e.target.value)} className={INPUT_CLASS}><option value="">Choose</option><option value="true">Yes</option><option value="false">No</option></select>;
  }
  return <input value={typed ?? written} onChange={(e) => { setTyped(e.target.value); onChange(e.target.value); }} onBlur={() => setTyped(null)} className={INPUT_CLASS} />;
}

/** One tool of a service, and what to give it. */
export function ToolFields({ step, set }: { step: Step; set: SetStep }) {
  const project = useProjectStore((s) => s.currentProject);
  const { data: registered } = useAgentTools(project);
  const live = useLiveAgent();
  const [adding, setAdding] = useState(false);
  if (!project) return null;
  const key: string = step.server?.server_resource_key ?? '';
  const servers = registered?.servers ?? [];
  const server = servers.find((s) => s.name === key);
  const change = (name: string) => set(withServer(step, name || null));
  const args: Settings = step.tool_args ?? {};
  const put = (name: string, value: string, type?: string) => {
    const next = { ...args };
    if (value === '') delete next[name];
    else if (/\{(text|item)/.test(value)) next[name] = value;
    else if ((type === 'integer' || type === 'number') && Number.isFinite(Number(value))) next[name] = Number(value);
    else if (type === 'boolean') next[name] = value === 'true';
    else if (type === 'array' || type === 'object') { try { next[name] = JSON.parse(value); } catch { next[name] = value; } }
    else next[name] = value;
    set({ tool_args: next });
  };
  return (
    <div className="space-y-3">
      {servers.length > 0 || key ? (
        <Field label="Which service?">
          <select value={key} onChange={(e) => change(e.target.value)} className={INPUT_CLASS}>
            <option value="">Choose</option>
            {[...new Set([...servers.map((s) => s.name), ...(key ? [key] : [])])].map((n) => <option key={n}>{n}</option>)}
          </select>
        </Field>
      ) : <p className="text-xs text-gray-600">This project has no services with tools yet.</p>}
      {live ? key && (
        <>
          <Field label="Which tool?"><input value={step.mcp_tool_name ?? ''} onChange={(e) => set({ mcp_tool_name: e.target.value })} className={INPUT_CLASS} /></Field>
          {Object.keys(args).map((name) => <Field key={name} label={readable(name)}><ToolValue key={`${step.mcp_tool_name}:${name}`} value={args[name]} yesNo={typeof args[name] === 'boolean'} onChange={(v) => put(name, v, Array.isArray(args[name]) ? 'array' : typeof args[name])} /></Field>)}
        </>
      ) : <button type="button" onClick={() => setAdding(true)} disabled={!registered} className={LINK}><Plus className="h-3.5 w-3.5" /> Add a service</button>}
      {adding && registered && <AddAgentTools project={project} offered={registered.offered} servers={registered.servers} onClose={() => setAdding(false)} onAdded={(name) => { setAdding(false); change(name); }} />}
      {server && !live && (
        <ServerToolList projectId={project.id} server={server}>
          {(tools) => {
            const tool = tools.find((t) => t.name === step.mcp_tool_name);
            const takes = Object.entries<any>(tool?.inputs?.properties ?? {});
            const needs: string[] = tool?.inputs?.required ?? [];
            takes.sort(([a], [b]) => Number(needs.includes(b)) - Number(needs.includes(a)));
            return (
              <div className="space-y-3">
                <Field label="Which tool?" help={tool?.description.split('\n')[0].slice(0, 200)}>
                  <select value={step.mcp_tool_name ?? ''} onChange={(e) => {
                    const picked = tools.find((t) => t.name === e.target.value);
                    const first = (picked?.inputs?.required ?? []).find((n: string) => (picked?.inputs?.properties?.[n]?.type ?? 'string') === 'string');
                    set({ mcp_tool_name: e.target.value, tool_args: first ? { [first]: '{text}' } : {} });
                  }} className={INPUT_CLASS}>
                    <option value="">Choose</option>
                    {tools.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
                  </select>
                </Field>
                {takes.length > 0 && <p className="text-xs text-gray-500">Write <code>{step.per_item ? '{item}' : '{text}'}</code> where {step.per_item ? 'the item' : 'what this step reads'} should go.</p>}
                {takes.map(([name, spec]) => (
                  <Field key={name} label={`${readable(name)}${needs.includes(name) ? '' : ' (optional)'}`} help={String(spec?.description ?? '').split('\n')[0].slice(0, 160)}>
                    <ToolValue key={`${step.mcp_tool_name}:${name}`} value={args[name]} yesNo={spec?.type === 'boolean'} onChange={(v) => put(name, v, spec?.type)} />
                  </Field>
                ))}
              </div>
            );
          }}
        </ServerToolList>
      )}
      <label className="flex items-center gap-2 text-sm text-gray-800">
        <input type="checkbox" checked={!!step.per_item} onChange={(e) => set({
          per_item: e.target.checked || undefined,
          tool_args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' ? (e.target.checked ? v.replace('{text}', '{item}') : v.replace(/\{item[^}]*\}/g, '{text}')) : v])),
        })} />
        Do it once for each line or row
      </label>
    </div>
  );
}
