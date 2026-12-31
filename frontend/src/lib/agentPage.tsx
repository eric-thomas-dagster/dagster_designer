import { Fragment } from 'react';
import type { AgentLastRun } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { Answer } from '@/components/AgentAnswerView';
import { readAnswer } from './agentAnswer';
import { toolsOn } from './agentCanvas';
import { flowPicture, INPUT, linesOf, mainLines, branchName, readable, readsFrom, STEP_KINDS, stepLabel, stepsOf, type Step } from './agentFlow';
import { howLong, money, totalsOf, type AgentRun } from './agentHistory';
import { outOf, type Rated } from './agentReceipts';
import { approvalsOf, onComputer, rulesOf } from './agentRules';

type Settings = Record<string, any>;
export interface Include { numbers: boolean; answers: boolean; instructions: boolean }
export interface PageOf {
  name: string; attributes: Settings; components: ComponentInstance[];
  /** False when its limits aren't known, as for one that runs on Dagster+. */
  limits: boolean;
  runs: AgentRun[]; days: number; rated?: Rated; last: AgentLastRun | null; include: Include;
}

const STYLE = `*{box-sizing:border-box}body{margin:0;background:#f8fafc;color:#1f2937;font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:920px;margin:0 auto;padding:40px 20px}
h1{font-size:28px;line-height:1.2;margin:0 0 4px}h2{font-size:17px;margin:0 0 12px}h3,h4,h5{font-size:15px;margin:14px 0 4px}p{margin:0 0 8px}.quiet{color:#5b6472;font-size:13px}section{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:20px;margin-top:16px;overflow-wrap:anywhere}
.numbers{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}.numbers b{display:block;font-size:24px;line-height:1.3}.wide{overflow-x:auto}.wide svg{display:block;margin:0 auto;height:auto}
ol.steps{list-style:none;margin:16px 0 0;padding:0}ol.steps li{padding:10px 0;border-top:1px solid #e9edf2}.words{white-space:pre-wrap;background:#f8fafc;border-radius:6px;padding:10px;margin:6px 0 0;font-size:13px}
dl.rules{display:grid;grid-template-columns:minmax(130px,240px) 1fr;gap:8px 16px;margin:0}dl.rules dt{color:#5b6472}dl.rules dd{margin:0}details{border-top:1px solid #e9edf2;padding:10px 0}summary{cursor:pointer;font-weight:600}.said{padding-top:6px}.said dd{margin:0 0 6px}.said ul{padding-left:20px}
table{border-collapse:collapse;font-size:13px}th,td{border:1px solid #e2e8f0;padding:4px 8px;text-align:left}pre{overflow-x:auto;background:#f8fafc;padding:10px;border-radius:6px}@media print{body{background:#fff}section{break-inside:avoid}}`;

const [W, H, X, Y] = [176, 58, 236, 82];
const short = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);
/** A name people gave it, not a command or an address: those can hold a key or somebody's folder. */
const plain = (name: string) => !/[/\\:@=]|\s-/.test(name);

/** For somebody who didn't make it: STEP_KINDS talks to the one who does. */
const DOES: Record<string, string> = {
  tool_use_loop: 'It searches the places it was given, as often as it needs to, then answers.', classify: 'Picks one of a list of categories, and says why.', extract: 'Finds certain details and returns them as fields.',
  claude_code: 'Claude does it, with the tools and files it was given.', claude_cloud_task: 'Starts a task in Claude’s cloud, and waits for the file it saves.', codex: 'Codex, OpenAI’s own agent, does it.', vibe: 'Mistral’s own agent does it.', hermes: 'Hermes Agent, by Nous Research, does it.',
  decide: 'Picks one of a list of outcomes, and says why. Each outcome has its own way on.', approve: 'Stops here until a person approves or rejects it. Then it carries on.', handoff: 'Runs a piece of Python code.',
};
const KIND: Record<string, string> = { claude_code: 'Done by Claude', claude_cloud_task: 'Done by Claude', codex: 'Done by Codex', vibe: 'Done by Mistral Vibe', hermes: 'Done by Hermes', handoff: 'Runs Python code' };
const kind = (op: string) => KIND[op] ?? stepLabel(op);

function Picture({ steps }: { steps: Step[] }) {
  const boxes = [{ id: INPUT, column: 0, row: 0 }, ...flowPicture(steps)];
  const rows = (c: number) => boxes.filter((b) => b.column === c).length;
  const tall = Math.max(...boxes.map((b) => rows(b.column)));
  const at = new Map(boxes.map((b) => [b.id, { x: 8 + b.column * X, y: 8 + (b.row + (tall - rows(b.column)) / 2) * Y }]));
  const width = 16 + Math.max(...boxes.map((b) => b.column)) * X + W;
  const height = 16 + (tall - 1) * Y + H;
  return (
    <div className="wide">
      <svg viewBox={`0 0 ${width} ${height}`} width={width} style={{ maxWidth: '100%', minWidth: Math.min(width, 640) }} role="img" aria-label="Its steps, from left to right">
        {mainLines(linesOf(steps)).map((l) => {
          const [a, b] = [at.get(l.from), at.get(l.to)];
          if (!a || !b) return null;
          const [x1, y1, x2, y2] = [a.x + W, a.y + H / 2, b.x, b.y + H / 2];
          const name = l.branch !== undefined ? branchName(steps.find((s) => s.id === l.from), l.branch) : '';
          return (
            <Fragment key={`${l.id} ${l.branch ?? ''}`}>
              <path d={`M${x1} ${y1}C${x1 + 30} ${y1} ${x2 - 30} ${y2} ${x2} ${y2}`} fill="none" stroke="#94a3b8" strokeWidth="1.5" />
              {name && <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 5} textAnchor="middle" fontSize="11" fill="#5b21b6">{short(name, 9)}</text>}
            </Fragment>
          );
        })}
        {boxes.map(({ id }) => {
          const { x, y } = at.get(id)!;
          const s = steps.find((o) => o.id === id);
          return (
            <g key={id}>
              <rect x={x} y={y} width={W} height={H} rx="8" fill={s?.op === 'approve' ? '#fffbeb' : s ? '#fff' : '#f1f5f9'} stroke={s?.op === 'approve' ? '#d97706' : s ? '#8b5cf6' : '#94a3b8'} />
              <text x={x + 12} y={y + 25} fontSize="13" fontWeight="600" fill="#111827">{short(s ? readable(s.id) : 'What goes in', 22)}</text>
              <text x={x + 12} y={y + 43} fontSize="11" fill="#5b6472">{s ? short(kind(s.op), 28) : ''}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function Page({ name, attributes, components, limits, runs, days, rated, last, include }: PageOf) {
  const steps = stepsOf(attributes);
  const totals = totalsOf(runs);
  const people = approvalsOf(attributes);
  const tools = [...new Set(steps.flatMap((s) => toolsOn(components, s).map((t) => t.name)))].filter(plain).map(readable);
  const can = [...onComputer(attributes).map((c) => (c.startsWith('Run only') ? 'Run only the commands it was given' : c)), ...tools];
  const rules = rulesOf(attributes);
  const said = include.answers && last ? steps.filter((s) => s.op !== 'approve' && last.steps[s.id]?.text) : [];
  // What nothing else reads is what it was all for.
  const end = [...said].reverse().find((s) => !said.some((o) => readsFrom(o).includes(s.id))) ?? said[said.length - 1];
  return (
    <main>
      <h1>{name}</h1>
      <p className="quiet">An AI agent with {steps.length} step{steps.length === 1 ? '' : 's'}. This page was made on {new Date().toLocaleDateString([], { dateStyle: 'long' })} and doesn’t update by itself.</p>
      {include.numbers && runs.length > 0 && (
        <section>
          <h2>How it did in the last {days} days</h2>
          <div className="numbers">
            <div><b>{totals.runs}</b>run{totals.runs === 1 ? '' : 's'}, {totals.failed ? `${totals.failed} failed` : 'none failed'}</div>
            {totals.usualCost !== null && <div><b>{money(totals.usualCost)}</b>usual cost of a run</div>}
            {totals.seconds !== null && <div><b>{howLong(totals.seconds)}</b>usual time</div>}
            {!!rated?.of && <div><b>{outOf(rated)}</b>rated answers were good</div>}
          </div>
        </section>
      )}
      <section>
        <h2>How it works</h2>
        <Picture steps={steps} />
        <ol className="steps">
          {steps.map((s) => (
            <li key={s.id}><b>{readable(s.id)}</b>: {DOES[s.op] ?? STEP_KINDS[s.op]?.help ?? kind(s.op)}{include.instructions && typeof s.system_prompt === 'string' && s.system_prompt.trim() && <div className="words">{s.system_prompt.trim()}</div>}</li>
          ))}
        </ol>
      </section>
      <section>
        <h2>What it’s allowed to do</h2>
        <dl className="rules">
          <dt>A person has to approve</dt><dd>{people.length ? people.map((p) => (p.before.length ? `${p.before.join(', ')}, at “${p.name}”` : p.name)).join('; ') : 'Nothing'}</dd>
          <dt>What it can do and use</dt><dd>{can.length ? can.join('. ') : 'It only reads what goes in, and answers'}</dd>
          {limits && <><dt>Most one run may spend</dt><dd>{rules.spend !== undefined ? money(rules.spend) : 'No limit'}</dd></>}
          {limits && <><dt>Most times it may ask an AI</dt><dd>{rules.asks ?? 'No limit'}</dd></>}
        </dl>
      </section>
      {end && last && (
        <section>
          <h2>What it said last</h2>
          <p className="quiet">On {new Date(last.at * 1000).toLocaleString([], { dateStyle: 'long', timeStyle: 'short' })}</p>
          {[end, ...said.filter((s) => s !== end)].map((s) => (
            <details key={s.id} open={s === end}>
              <summary>{readable(s.id)}</summary>
              <div className="said"><Answer answer={readAnswer(last.steps[s.id].text!, last.steps[s.id].cut)} />{last.steps[s.id].cut && <p className="quiet">This is only the start of it.</p>}</div>
            </details>
          ))}
        </section>
      )}
    </main>
  );
}

/** The agent as one file that opens in any browser. It loads nothing from anywhere, and runs no code. */
export async function agentPage(of: PageOf): Promise<string> {
  const { renderToStaticMarkup } = await import('react-dom/server');
  // React asks for a picture in an answer before anything else on the page. Nothing here may be fetched, so pictures are left out.
  const body = renderToStaticMarkup(<Page {...of} />).replace(/<(?:link|img)\b[^>]*>/g, '');
  const title = renderToStaticMarkup(<title>{of.name}</title>);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width, initial-scale=1">${title}<style>${STYLE}</style></head><body>${body}</body></html>`;
}
