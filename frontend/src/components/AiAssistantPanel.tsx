import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { aiApi } from '@/services/api';
import { takeAskAi } from '@/lib/askAi';
import { emitMenuAction } from '@/services/tauri';
import {
  Sparkles, Loader2, Send, MessageSquare, Lightbulb, ChevronRight,
  AlertTriangle, Radio,
} from 'lucide-react';
import { lazyComponent } from '../lib/lazyComponent';
// Loaded the first time it is shown, not at startup.
const SimpleMarkdown = lazyComponent(() => import('./SimpleMarkdown'), 'SimpleMarkdown');

/**
 * Reusable page-level AI Assistant callout — the same UX as the fleet
 * assistant on the Monitors index but pluggable per surface.
 *
 * It is the first thing on its page, above the page's own buttons and numbers, so it is always in the same place.
 * Each page (dbt, Ingestions, Activate, Monitors, Automation, Pipelines) provides:
 *   • a subtitle
 *   • an `insightsFetcher` that returns { summary, insights }
 *   • an `asker` that turns a question into an answer
 *   • suggestion chips
 *   • optional link resolvers for insight-referenced entities
 *
 * It is hidden while no AI is set up.
 */

export interface AiInsight {
  kind: string;                     // 'concern' | 'suggestion' | 'observation'
  title: string;
  detail: string;
  action: string | null;
  refs?: string[];                  // generic references (asset keys, model names)
}

export interface AiInsightsResponse {
  summary: string;
  insights: AiInsight[];
}

interface AiAskResult {
  answer: string;
  /** Live Dagster+ MCP tools the assistant called while answering (e.g.
   *  ["list_runs", "get_asset"]) -- cloud projects only. Undefined/empty
   *  means the answer came entirely from the page's own context. */
  toolsUsed?: string[];
}

interface AiAssistantPanelProps {
  subtitle: string;
  suggestions: string[];
  fetchInsights: () => Promise<AiInsightsResponse>;
  ask: (question: string, history: Array<{ role: 'user' | 'assistant'; content: string }>) => Promise<AiAskResult>;
  onOpenRef?: (ref: string) => void;   // click a chip → open the entity
  refIcon?: any;                       // icon for ref chips
  refLabel?: (ref: string) => string;  // what a chip says, when not the ref itself
  /** "Ask Dagster AI" from the search box and the keyboard ends here. */
  takesAsks?: boolean;
}

export function AiAssistantPanel({
  subtitle, suggestions, fetchInsights, ask, onOpenRef, refIcon, refLabel = (r) => r, takesAsks = false,
}: AiAssistantPanelProps) {
  const [insights, setInsights] = useState<AiInsightsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<'insights' | 'chat'>('insights');
  // Closed at first, and the AI is only asked once it is opened: asking takes seconds and costs money, and most visits to a
  // page aren't for this.
  const [collapsed, setCollapsed] = useState(true);
  const [turns, setTurns] = useState<Array<{ role: 'user' | 'assistant'; content: string; toolsUsed?: string[] }>>([]);
  const [input, setInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);

  const [asked, setAsked] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!takesAsks) return;
    const open = (words: string | null) => { setAsked(true); setCollapsed(false); setMode('chat'); if (words) setInput(words); setTimeout(() => box.current?.focus(), 0); };
    const words = takeAskAi();
    if (words) open(words);
    const onFocus = () => open(takeAskAi());
    window.addEventListener('designer:focus-ai', onFocus);
    return () => window.removeEventListener('designer:focus-ai', onFocus);
  }, [takesAsks]);

  const { data: ai } = useQuery({ queryKey: ['ai-providers'], queryFn: () => aiApi.providers(), staleTime: 30_000 });

  const wanted = !collapsed && mode === 'insights' && !insights && !failed;
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    setLoading(true);
    fetchInsights()
      .then((r) => { if (!cancelled) { setInsights(r); setLoading(false); } })
      .catch(() => { if (!cancelled) { setFailed(true); setLoading(false); } });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);

  // Without an AI there is nothing it could say.
  if (ai && !ai.any_available) return asked ? (
    <p role="status" className="px-8 pb-2 text-sm text-gray-700">To ask questions, set up an AI first. <button type="button" onClick={() => emitMenuAction('app:settings')} className="text-primary underline">Open Settings</button></p>
  ) : null;

  const handleAsk = async (q: string) => {
    if (!q.trim() || chatLoading) return;
    const nextTurns: Array<{ role: 'user' | 'assistant'; content: string; toolsUsed?: string[] }> = [...turns, { role: 'user', content: q.trim() }];
    setTurns(nextTurns);
    setInput('');
    setChatLoading(true);
    try {
      const result = await ask(q.trim(), turns);
      setTurns([...nextTurns, { role: 'assistant', content: result.answer, toolsUsed: result.toolsUsed }]);
    } catch (e: any) {
      setTurns([...nextTurns, { role: 'assistant', content: `⚠️ ${e?.response?.data?.detail || e?.message || 'Ask failed'}` }]);
    } finally { setChatLoading(false); }
  };

  const RefIcon = refIcon;

  return (
    <div className="flex-shrink-0 px-8 pb-2">
    <div className="bg-gradient-to-r from-indigo-50 via-violet-50 to-fuchsia-50 border border-indigo-200 rounded-lg overflow-hidden">
      <div
        className="px-4 py-3 flex items-center justify-between cursor-pointer hover:bg-white/40"
        onClick={() => setCollapsed(!collapsed)}
      >
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-indigo-500 to-violet-500 flex items-center justify-center flex-shrink-0">
            <Sparkles className="w-4 h-4 text-white" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-gray-900">
              AI Assistant
              {loading && <Loader2 className="w-3 h-3 animate-spin inline ml-2 text-gray-400" />}
              {!loading && insights && insights.insights.length > 0 && (
                <span className="ml-2 px-1.5 py-0.5 text-[10px] rounded-full bg-indigo-600 text-white font-medium">
                  {insights.insights.length} suggestion{insights.insights.length === 1 ? '' : 's'}
                </span>
              )}
            </h3>
            <p className="text-[11px] text-gray-600">{subtitle}</p>
          </div>
        </div>
        <ChevronRight className={`w-4 h-4 text-gray-400 transition-transform ${collapsed ? '' : 'rotate-90'}`} />
      </div>

      {!collapsed && (
        <div className="border-t border-indigo-100 bg-white/40 p-4 space-y-3">
          <div className="flex items-center gap-1 bg-white/70 rounded p-0.5 w-fit">
            {(['insights', 'chat'] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded ${
                  mode === m ? 'bg-indigo-600 text-white shadow-sm font-medium' : 'text-gray-700 hover:text-gray-900'
                }`}
              >
                {m === 'insights' ? <Lightbulb className="w-3 h-3" /> : <MessageSquare className="w-3 h-3" />}
                {m === 'insights' ? 'Suggestions' : 'Ask'}
              </button>
            ))}
          </div>

          {mode === 'insights' && loading && (
            <p role="status" className="flex items-center gap-2 text-sm text-gray-700"><Loader2 className="h-4 w-4 animate-spin text-indigo-600" aria-hidden /> Looking through your project…</p>
          )}
          {mode === 'insights' && failed && (
            <p role="alert" className="text-sm text-gray-700">The AI didn’t answer. <button type="button" onClick={() => setFailed(false)} className="text-primary underline">Try again</button></p>
          )}

          {mode === 'insights' && insights && (
            <>
              {insights.summary && (
                <p className="text-sm text-gray-800 italic leading-relaxed">{insights.summary}</p>
              )}
              {insights.insights.length === 0 && !loading && (
                <p className="text-xs text-gray-500 italic">Nothing to suggest right now.</p>
              )}
              {insights.insights.length > 0 && (
                <ul className="space-y-2">
                  {insights.insights.map((ins, i) => {
                    const toneStyle = ins.kind === 'concern' ? 'border-rose-300 bg-rose-50/70'
                      : ins.kind === 'suggestion' ? 'border-indigo-300 bg-indigo-50/70'
                      : 'border-gray-200 bg-white/70';
                    const IconEl = ins.kind === 'concern' ? AlertTriangle : ins.kind === 'suggestion' ? Lightbulb : Sparkles;
                    const iconTone = ins.kind === 'concern' ? 'text-rose-600' : ins.kind === 'suggestion' ? 'text-indigo-600' : 'text-gray-500';
                    return (
                      <li key={i} className={`border rounded p-3 ${toneStyle}`}>
                        <div className="flex items-start gap-2">
                          <IconEl className={`w-4 h-4 flex-shrink-0 mt-0.5 ${iconTone}`} />
                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-semibold text-gray-900">{ins.title}</div>
                            {ins.detail && <p className="text-xs text-gray-700 mt-0.5">{ins.detail}</p>}
                            {ins.action && (
                              <p className="text-[11px] text-indigo-700 mt-1 font-medium">→ {ins.action}</p>
                            )}
                            {ins.refs && ins.refs.length > 0 && (
                              <div className="flex flex-wrap gap-1 mt-1.5">
                                {ins.refs.map((r) => (
                                  <button
                                    key={r}
                                    onClick={() => onOpenRef?.(r)}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded bg-white border border-gray-200 text-gray-700 hover:border-indigo-300 hover:text-indigo-700 font-mono"
                                  >
                                    {RefIcon && <RefIcon className="w-2.5 h-2.5" />}
                                    {refLabel(r)}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}

          {mode === 'chat' && (
            <>
              {turns.length === 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {suggestions.map((s) => (
                    <button
                      key={s}
                      onClick={() => handleAsk(s)}
                      disabled={chatLoading}
                      className="px-2 py-1 text-[11px] rounded-full border border-indigo-200 bg-white/80 text-indigo-700 hover:bg-white disabled:opacity-50"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              )}
              {turns.length > 0 && (
                <div className="space-y-2 max-h-64 overflow-y-auto">
                  {turns.map((t, i) => (
                    <div key={i} className={`text-xs ${t.role === 'user' ? 'text-right' : ''}`}>
                      <div className={`inline-block max-w-[90%] px-3 py-2 rounded-lg leading-relaxed ${
                        t.role === 'user' ? 'bg-indigo-600 text-white whitespace-pre-wrap' : 'bg-white text-gray-800 border border-gray-200 text-left'
                      }`}>
                        {t.role === 'assistant' ? <SimpleMarkdown text={t.content} /> : t.content}
                      </div>
                      {t.role === 'assistant' && t.toolsUsed && t.toolsUsed.length > 0 && (
                        <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-gray-500" title="Looked these up live from your Dagster+ deployment instead of answering from the page's own snapshot.">
                          <Radio className="w-2.5 h-2.5 text-emerald-500" />
                          <span>Live: {formatToolTally(t.toolsUsed)}</span>
                        </div>
                      )}
                    </div>
                  ))}
                  {chatLoading && (
                    <div className="text-xs">
                      <div className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-white border border-gray-200 text-gray-600">
                        <Loader2 className="w-3 h-3 animate-spin" /> thinking…
                      </div>
                    </div>
                  )}
                </div>
              )}
              <div className="flex items-center gap-2">
                <input
                  ref={box}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleAsk(input); } }}
                  placeholder="Ask a question…"
                  disabled={chatLoading}
                  className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50 bg-white"
                />
                <button
                  onClick={() => handleAsk(input)}
                  disabled={chatLoading || !input.trim()}
                  className="inline-flex items-center gap-1 px-3 py-2 text-sm font-medium bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  Ask
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
    </div>
  );
}

// A tool loop that answers "which sources look stale" calls get_asset once
// per stale source -- listing it out that many times reads as noise, not
// signal. Collapse to "name" (called once) or "name ×N" (called more).
function formatToolTally(toolsUsed: string[]): string {
  const counts = new Map<string, number>();
  for (const t of toolsUsed) counts.set(t, (counts.get(t) || 0) + 1);
  return Array.from(counts.entries())
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(', ');
}
