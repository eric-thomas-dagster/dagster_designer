import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Bookmark, Clapperboard, Contact, Database, Download, FileText, HeartPulse, Image, Megaphone, MessageSquare, Newspaper, Search, Sparkles, Table2, Trash2, TrendingUp, Users } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { useClaudeHere } from '@/hooks/useClaudeHere';
import { useAgentTemplates, usePipelineTemplates } from '@/hooks/useAgentTemplates';
import { categoriesOf, findTemplates, needsOf, takeRequestedTemplate, TEMPLATE_EVENT, TEMPLATES, templatesWith, type Template } from '@/lib/templates';
import { YOURS } from '@/lib/ownTemplates';
import type { PipelineTemplate } from '@/lib/pipelineTemplates';
import { ownTemplatesApi } from '@/services/api';
import { AiStepCards } from './AiStepCards';
import { AgentPipelineBuilder } from './AgentPipelineBuilder';
import { CleanUpData } from './CleanUpData';
import { notify } from './Notifications';
import { PipelineSetup } from './PipelineSetup';
import { SaveTemplateDialog } from './SaveTemplateDialog';
import { TemplateSetup } from './TemplateSetup';

const ICONS: Record<string, typeof Table2> = { [YOURS]: Bookmark, 'News and research': Newspaper, 'Pictures': Image, 'Video and audio': Clapperboard, 'Documents and web pages': FileText, 'Messages and support': MessageSquare, 'Customers': Contact, 'Sales and marketing': Megaphone, 'Predictions and trends': TrendingUp, 'Teams and planning': Users, 'Looking after Dagster': HeartPulse, 'Tables and reports': Table2, 'Copy and sync data': Database };

/** Whole pipelines to start from: search or pick a kind, fill in a few things, and the steps are in the project. */
export function TemplatesPage({ onShowOnMap, onOpenAgents }: { onShowOnMap: () => void; onOpenAgents: () => void }) {
  const project = useProjectStore((s) => s.currentProject);
  const claude = useClaudeHere();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [open, setOpen] = useState<Template | null>(null);
  const agents = useAgentTemplates();
  const pipelines = usePipelineTemplates();
  const { data: own } = useQuery({ queryKey: ['own-templates'], queryFn: ownTemplatesApi.all, retry: false });
  const live = !!project?.is_dagster_plus;
  // These work with files on this computer, which Dagster+ can't reach.
  const all = useMemo(() => templatesWith(agents, own?.length ? [...own, ...pipelines] : pipelines).filter((t) => !live || t.kind === 'agent' || !!t.pipeline), [agents, own, pipelines, live]);
  const categories = useMemo(() => (own?.length ? [YOURS, ...categoriesOf(all).filter((c) => c !== YOURS)] : categoriesOf(all)), [all, own]);
  const [making, setMaking] = useState(false);
  useEffect(() => {
    const take = () => { const id = takeRequestedTemplate(); if (id) setOpen(TEMPLATES.find((t) => t.id === id) ?? null); };
    take();
    window.addEventListener(TEMPLATE_EVENT, take);
    return () => window.removeEventListener(TEMPLATE_EVENT, take);
  }, []);
  if (!project) return null;
  if (open?.pipeline) return <PipelineSetup key={open.id} template={open.pipeline} onBack={() => setOpen(null)} onShowOnMap={onShowOnMap} />;
  if (open?.kind === 'build') return <TemplateSetup template={open} onBack={() => setOpen(null)} onShowOnMap={onShowOnMap} />;

  const found = findTemplates(query, category, all);
  const agent = open?.kind === 'agent' && agents.find((s) => s.id === open.id);
  return (
    <div className="h-full overflow-y-auto bg-gray-50 [scrollbar-gutter:stable]">
      <div className="space-y-5 px-8 py-6">
        <div className="relative">
          <div className="float-right ml-4 flex gap-2">
            <OpenFile />
            {!live && <button type="button" onClick={() => setMaking(true)} className={QUIET}><Bookmark className="h-4 w-4" /> Make one from my steps</button>}
          </div>
          <h2 className="text-lg font-semibold text-gray-900">Templates</h2>
          <p className="mt-1 text-sm text-gray-500">Whole pipelines to start from. Fill in a few things, {live ? 'and it goes to Dagster+ as a pull request' : 'then change any step you like'}. {all.length} so far.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative w-72 max-w-full">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-gray-400" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search templates" placeholder="What do you want to make?" className="w-full rounded-md border border-gray-300 bg-white py-2 pl-8 pr-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </label>
          {[null, ...categories].map((c) => (
            <button key={c ?? 'all'} type="button" aria-pressed={category === c} onClick={() => setCategory(c)} className={`rounded-full border px-3 py-1.5 text-sm ${category === c ? 'border-primary bg-primary/10 text-primary' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'}`}>{c ?? 'All'}</button>
          ))}
        </div>
        {found.length === 0 && <p role="status" className="text-sm text-gray-500">No template for that yet. Try another word, or describe it in the box at the top and AI will build it.</p>}
        {!category && !live && <AiStepCards query={query} onOpenAgents={onOpenAgents} />}
        {categories.filter((c) => found.some((t) => t.category === c)).map((c) => {
          const Icon = ICONS[c] ?? Sparkles;
          return (
            <section key={c} aria-label={c}>
              <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-gray-900"><Icon className="h-4 w-4 text-gray-500" /> {c}</h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {found.filter((t) => t.category === c).map((t) => t.pipeline?.own ? <Mine key={t.id} template={t} onOpen={() => setOpen(t)} /> : (
                  <button key={`${t.kind}-${t.id}`} type="button" onClick={() => setOpen(t)} className="flex flex-col items-start rounded-lg border border-gray-200 bg-white p-4 text-left hover:border-primary hover:shadow-sm">
                    <span className="text-sm font-medium text-gray-900">{t.title}</span>
                    <span className="mt-0.5 text-xs text-gray-500">{t.description}</span>
                    {t.steps && <Steps steps={t.steps} />}
                    <span className="mt-auto pt-3 text-xs text-gray-500">Needs: {needsOf(t, claude.ready && !live)}</span>
                  </button>
                ))}
              </div>
            </section>
          );
        })}
      </div>
      {making && <SaveTemplateDialog onClose={() => setMaking(false)} />}
      {open?.kind === 'clean' && <CleanUpData onClose={() => setOpen(null)} />}
      {agent && <AgentPipelineBuilder startWith={agent} onClose={() => setOpen(null)} onAdded={onShowOnMap} />}
    </div>
  );
}

const QUIET = 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50';
const ICON = 'rounded p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-800';

/** One somebody made: it can be given to a colleague as a file, or deleted. */
function Mine({ template, onOpen }: { template: Template; onOpen: () => void }) {
  const refresh = useQueryClient();
  const [sure, setSure] = useState(false);
  const download = () => {
    const { id: _, ...rest } = template.pipeline!;
    const at = URL.createObjectURL(new Blob([JSON.stringify(rest, null, 1)], { type: 'application/json' }));
    Object.assign(document.createElement('a'), { href: at, download: `${template.pipeline!.name}.template.json` }).click();
    setTimeout(() => URL.revokeObjectURL(at), 10_000);
  };
  const remove = async () => {
    try { await ownTemplatesApi.remove(template.id); } catch (e) { notify.problem(e, { title: 'Could not delete that' }); }
    void refresh.invalidateQueries({ queryKey: ['own-templates'] });
  };
  return (
    <div className="relative flex flex-col rounded-lg border border-gray-200 bg-white hover:border-primary hover:shadow-sm">
      <button type="button" onClick={onOpen} className="flex flex-1 flex-col items-start p-4 text-left">
        <span className="pr-16 text-sm font-medium text-gray-900">{template.title}</span>
        {template.description && <span className="mt-0.5 text-xs text-gray-500">{template.description}</span>}
        {template.steps && <Steps steps={template.steps} />}
        <span className="mt-auto pt-3 text-xs text-gray-500">Needs: {template.needs}</span>
      </button>
      <span className="absolute right-2 top-2 flex">
        <button type="button" onClick={download} aria-label={`Save ${template.title} as a file`} title="Save as a file, to give to somebody" className={ICON}><Download className="h-4 w-4" /></button>
        <button type="button" onClick={() => setSure(true)} aria-label={`Delete ${template.title}`} title="Delete" className={ICON}><Trash2 className="h-4 w-4" /></button>
      </span>
      {sure && (
        <div role="alertdialog" aria-label={`Delete ${template.title}?`} className="flex flex-wrap items-center gap-2 border-t border-gray-200 px-4 py-2 text-xs text-gray-700">
          <span className="mr-auto">Delete this template? Steps made with it stay.</span>
          <button type="button" onClick={() => setSure(false)} className="rounded border border-gray-300 px-2 py-1">Keep it</button>
          <button type="button" onClick={() => void remove()} className="rounded bg-red-600 px-2 py-1 text-white">Delete</button>
        </div>
      )}
    </div>
  );
}

/** A template somebody gave you. */
function OpenFile() {
  const refresh = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const read = async (file?: File) => {
    if (!file) return;
    try {
      const saved = await ownTemplatesApi.save(JSON.parse(await file.text()) as PipelineTemplate);
      void refresh.invalidateQueries({ queryKey: ['own-templates'] });
      notify.success(`Added “${saved.template.title}” to your templates.`);
    } catch { notify.error('That file isn’t a template saved from Designer.'); }
    if (input.current) input.current.value = '';
  };
  return (
    <>
      <input ref={input} type="file" accept=".json" aria-label="Template file" className="hidden" onChange={(e) => void read(e.target.files?.[0])} />
      <button type="button" onClick={() => input.current?.click()} className={QUIET}>Open a template file</button>
    </>
  );
}

export function Steps({ steps }: { steps: string[] }) {
  return (
    <span className="mt-2 flex flex-wrap items-center gap-1 text-xs text-primary">
      {steps.map((s, i) => <span key={s} className="inline-flex items-center gap-1">{i > 0 && <ArrowRight className="h-3 w-3 text-gray-400" />}{s}</span>)}
    </span>
  );
}
