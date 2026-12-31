import { useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import {
  BadgeCheck, Blocks, CloudCog, Code2, Combine, Filter, GitFork, Hammer, ListChecks, Loader2, type LucideIcon, MessageSquare, PenLine, Plus, Repeat, Rows3, Scale, Search, ShieldCheck, Shrink, Signpost, Sparkles, Split, TableProperties, Terminal, Trophy, UserCheck, Users, Wrench, Zap,
} from 'lucide-react';
import { COMMON_STEPS, STEP_GROUPS, STEP_KINDS } from '@/lib/agentFlow';
import { findPieces, pieceHelp, pieceName, type Piece } from '@/lib/agentPalette';
import { FoldedPanel, HidePanel, useFolded } from './SidePanel';

const ICONS: Record<string, LucideIcon> = {
  llm_call: PenLine, tool_use_loop: Search, claude_code: Sparkles, claude_cloud_task: CloudCog, codex: Terminal, vibe: Terminal, hermes: Terminal, plan: ListChecks, extract: TableProperties, synthesize: Combine,
  route: Signpost, delegate: Users, classify: Split, decide: GitFork, approve: UserCheck,
  critique_loop: BadgeCheck, verify: ShieldCheck, best_of_n: Trophy, debate: Scale,
  map: Repeat, reduce: Shrink, filter: Filter, group: Rows3,
  handoff: Code2, invoke_component: Blocks, mcp_call: Hammer,
};
const TABS = ['Steps', 'Start & end', 'Tools'] as const;
const HEADING = 'px-2 pt-1 text-[11px] font-medium leading-[14px] text-gray-500';
/** Shorter on a low screen, so that all steps are in view: 318px is everything else, the headings included. */
const ROW_HEIGHT = `clamp(20px, calc((100vh - 318px) / ${STEP_GROUPS.flatMap((g) => g.ops).length}), 28px)`;

/** What can be put on the canvas: a few kinds at a time, so nothing has to be scrolled for. Typing looks through all of them. */
export function AgentPalette({ starts, ends, tools, answers, busy, button, onAddTools }: {
  starts: Piece[];
  ends: Piece[];
  tools: Piece[];
  /** Where the answer goes already, in words. */
  answers?: string;
  busy: string | null;
  button: (piece: Piece) => ButtonHTMLAttributes<HTMLButtonElement>;
  onAddTools?: () => void;
}) {
  const [folded, setFolded] = useFolded('agentCanvas.palette.folded');
  const [all, setAll] = useFolded('agentSteps.all');
  const [tab, setTab] = useState<(typeof TABS)[number]>('Steps');
  const [typed, setTyped] = useState('');
  const [over, setOver] = useState<Piece | null>(null);
  const steps = STEP_GROUPS.flatMap((g) => g.ops.map((op): Piece => ({ kind: 'step', op })));
  const found = typed.trim() ? findPieces([...steps, ...starts, ...ends, ...tools], typed) : null;

  const row = (piece: Piece, explained = false) => {
    const name = pieceName(piece);
    const step = piece.kind === 'step';
    const tool = piece.kind === 'tool' || piece.kind === 'lookup';
    const Icon = busy === name ? Loader2 : step ? ICONS[piece.op] ?? PenLine : tool ? Wrench : piece.kind === 'slack' && piece.way === 'out' ? MessageSquare : Zap;
    return (
      <button key={`${piece.kind}:${step ? piece.op : name}`} type="button" title={pieceHelp(piece)} style={explained ? undefined : { height: ROW_HEIGHT }} {...button(piece)} onPointerEnter={() => setOver(piece)} onPointerLeave={() => setOver(null)} onFocus={() => setOver(piece)} onBlur={() => setOver(null)}
        className={`flex w-full cursor-grab touch-none gap-2 rounded px-2 text-left ${explained ? 'items-start py-2' : 'items-center'} text-xs text-gray-900 hover:bg-violet-50 focus-visible:bg-violet-50 disabled:cursor-default disabled:opacity-60`}>
        <Icon aria-hidden className={`h-3.5 w-3.5 flex-shrink-0 ${busy === name ? 'animate-spin' : ''} ${step || tool ? 'text-violet-600' : 'text-emerald-600'}`} />
        {explained ? <span><span className="block font-medium">{name}</span><span className="block text-[11px] leading-snug text-gray-600">{pieceHelp(piece)}</span></span> : <span className="truncate">{name}</span>}
      </button>
    );
  };
  const group = (title: string, children: ReactNode) => <div key={title} role="group" aria-label={title}><h3 className={HEADING}>{title}</h3>{children}</div>;
  const quiet = (text: string) => <p className="px-2 py-1 text-xs text-gray-500">{text}</p>;
  const addTools = onAddTools && <button type="button" onClick={onAddTools} className="mt-1 inline-flex items-center gap-1 px-2 text-xs text-primary hover:underline"><Plus className="h-3 w-3" /> Add other tools</button>;

  if (folded) return <FoldedPanel name="What you can add" onClick={() => setFolded(false)} />;
  return (
    <aside aria-label="What you can add" className="flex w-72 flex-shrink-0 select-none flex-col border-r border-gray-200">
      <div className="flex flex-shrink-0 items-center gap-1 border-b border-gray-200 bg-gray-50 px-2 py-1.5">
        <div role="tablist" aria-label="Kinds" className="flex gap-1">
          {TABS.map((t) => <button key={t} type="button" role="tab" aria-selected={!found && tab === t} onClick={() => { setTab(t); setTyped(''); }} className={`whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs font-medium ${!found && tab === t ? 'bg-white text-gray-900 shadow-sm ring-1 ring-gray-200' : 'text-gray-600 hover:text-gray-900'}`}>{t}</button>)}
        </div>
        <HidePanel className="ml-auto" onClick={() => setFolded(true)} />
      </div>
      <div className="px-2 py-1.5">
        <label className="relative block">
          <Search aria-hidden className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
          <input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Find, such as loop or email" aria-label="Find something to add" autoComplete="off"
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.stopPropagation(); setTyped(''); }
              if (e.key === 'Enter' && found?.length && !busy) { button(found[0]).onClick?.(e as never); setTyped(''); }
            }}
            className="h-7 w-full rounded-md border border-gray-300 pl-7 pr-2 text-xs text-gray-900 focus:border-violet-500 focus:outline-none" />
        </label>
      </div>
      <div role={found ? undefined : 'tabpanel'} aria-label={found ? undefined : tab} className="min-h-0 flex-1 overflow-y-auto px-1 pb-1">
        {found ? (
          <div className="pt-1.5">{found.length ? found.map((p) => row(p)) : quiet(`Nothing here does "${typed.trim()}". "Write or answer" can do most things you put into words.`)}</div>
        ) : tab === 'Steps' ? <>
          {all ? STEP_GROUPS.map((g) => group(g.title, g.ops.map((op) => row({ kind: 'step', op })))) : COMMON_STEPS.map((op) => row({ kind: 'step', op }, true))}
          <button type="button" onClick={() => setAll(!all)} className="mt-1 px-2 py-1 text-xs text-primary hover:underline">{all ? 'Show fewer' : `${Object.keys(STEP_KINDS).length - COMMON_STEPS.length} more kinds of steps`}</button>
        </>
          : tab === 'Start & end' ? <>{group('What starts it', starts.map((p) => row(p)))}{group('Where the answer goes', ends.length ? ends.map((p) => row(p)) : answers && quiet(answers))}</>
          : <>{group('Things a step can use', tools.map((p) => row(p)))}{addTools}</>}
      </div>
      <p className="flex h-12 flex-shrink-0 items-center border-t border-gray-200 px-3 text-[11px] leading-snug text-gray-600"><span className="line-clamp-3">{over && !(tab === 'Steps' && !all && !found) ? pieceHelp(over) : 'Drag one onto the canvas, or click it to add it after what you picked.'}</span></p>
    </aside>
  );
}
