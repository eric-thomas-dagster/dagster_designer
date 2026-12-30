import { useEffect, useState } from 'react';
import { X, FileText, FolderOpen, ExternalLink, Copy, Check, Loader2, ChevronRight, ChevronDown, AlertTriangle, Table2, CheckCircle2 } from 'lucide-react';
import { ReturnedValue } from './AgentAnswerView';
import { MediaStrip } from './MediaStrip';
import { MetadataEntryList } from './MetadataEntryList';
import { useProjectStore } from '@/hooks/useProject';
import { assetsApi, resultsApi, type AssetDataPreview, type AssetResult, type ResultOutputFile } from '@/services/api';
import { isTauri, openFilePath, revealInFileManager } from '@/services/tauri';
import { friendlyError } from '@/lib/friendlyError';
import {
  cellText, closeRunResult, currentRunResult, fileKindLabel, fileNameOf, folderOf, formatBytes, formatCount,
  resultName, subscribeRunResult, type RunResultRequest,
} from '@/lib/runResult';
import { mediaIn } from '@/lib/mediaFiles';
import { notify, ExplainErrorButton } from './Notifications';

const SHOW_ROWS = 50;

/**
 * "See the result": what a run produced, one tab per output. Mounted once (NotificationHost); opened from anywhere
 * with openRunResult(). Main view is plain words -- rows, a row count, the saved file -- and the technical bits
 * (asset key, column types, where the rows came from) sit under "Details".
 */
export function RunResultDialog() {
  const [req, setReq] = useState<RunResultRequest | null>(currentRunResult());
  const [active, setActive] = useState(0);
  const project = useProjectStore((s) => s.currentProject);

  useEffect(() => subscribeRunResult((next) => { setReq(next); setActive(0); }), []);
  useEffect(() => {
    if (!req) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeRunResult(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [req]);

  if (!req || !project) return null;
  const keys = req.assetKeys;
  const key = keys[Math.min(active, keys.length - 1)];

  return (
    <div className="fixed inset-0 bg-black/40 z-[104] flex items-center justify-center p-4" onClick={closeRunResult}>
      <div
        className="bg-white rounded-lg shadow-xl w-full max-w-5xl h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="See the result"
      >
        <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-gray-900">{req.title || 'Here’s what your pipeline made'}</h3>
            {keys.length > 1 && <p className="text-xs text-gray-500">{keys.length} results. Pick one on the left.</p>}
          </div>
          <button onClick={closeRunResult} className="text-gray-400 hover:text-gray-600" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 flex">
          {keys.length > 1 && (
            <nav className="w-52 flex-shrink-0 border-r border-gray-200 overflow-y-auto py-2" aria-label="Results">
              {keys.map((k, i) => (
                <button
                  key={k}
                  onClick={() => setActive(i)}
                  className={`w-full text-left px-4 py-2 text-sm truncate ${i === active ? 'bg-primary/10 text-primary font-medium' : 'text-gray-700 hover:bg-gray-50'}`}
                  title={k}
                >
                  {resultName(k)}
                </button>
              ))}
            </nav>
          )}
          <div className="flex-1 min-w-0 overflow-y-auto px-5 py-4">
            <AssetResultView key={key} projectId={project.id} assetKey={key} />
          </div>
        </div>
      </div>
    </div>
  );
}

interface Rows {
  columns: string[];
  rows: Record<string, any>[];
  rowCount: number | null;
  /** Plain description of where the rows were read from, for Details. */
  from: string;
  dtypes?: Record<string, string> | null;
}

function AssetResultView({ projectId, assetKey }: { projectId: string; assetKey: string }) {
  const [result, setResult] = useState<AssetResult | null>(null);
  const [rows, setRows] = useState<Rows | null>(null);
  const [value, setValue] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      setProblem(null);
      setValue(null);
      let r: AssetResult | null = null;
      try {
        r = await resultsApi.asset(projectId, assetKey, SHOW_ROWS);
        if (!alive) return;
        setResult(r);
        const t = r.table;
        if (t && !t.error && t.columns.length > 0) {
          setRows({ columns: t.columns, rows: t.rows, rowCount: t.row_count, from: `Read from the saved file ${t.source_path}` });
          return;
        }
      } catch {
        /* no file info -- still try the regular preview below */
      }
      try {
        const kept = await resultsApi.saved(projectId, assetKey, SHOW_ROWS).catch(() => null);
        if (!alive) return;
        const p: AssetDataPreview = kept?.success ? kept : await assetsApi.previewData(projectId, assetKey, { sampleLimit: SHOW_ROWS });
        if (!alive) return;
        if (p.success && p.columns) {
          setRows({
            columns: p.columns,
            rows: p.data || [],
            rowCount: p.row_count ?? p.data?.length ?? null,
            from: 'Loaded by reading this step’s latest output (the same as Preview)',
            dtypes: p.dtypes,
          });
        } else if (p.success && p.value != null) {
          setValue(p.value);
        } else if (!r?.table) {
          setProblem(p.error || 'No rows came back for this step.');
        } else {
          setProblem(r.table.error || p.error || 'No rows came back for this step.');
        }
      } catch (e: any) {
        if (alive) setProblem(e?.response?.data?.detail || e?.message || String(e));
      } finally {
        if (alive) setLoading(false);
      }
    })().finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [projectId, assetKey]);

  const files = result?.files || [];
  const shown = rows ? rows.rows.slice(0, SHOW_ROWS) : [];
  // A step that makes no table and writes no file (sends a message, calls an API, returns nothing) has no rows to
  // show. If its last run worked, that's not a problem: say it ran, and show what it reported.
  const lastRun = result?.last_run ?? null;
  const ranWithoutTable = !rows && value == null && files.length === 0 && lastRun?.status === 'success';
  const reported = (lastRun?.metadata || []).filter((m) => !(m.type === 'other' && m.value == null));
  const friendly = problem && !ranWithoutTable ? friendlyError(problem) : null;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-gray-900">{resultName(assetKey)}</h2>
        {rows && (
          <p className="text-sm text-gray-600">
            {rows.rowCount != null ? formatCount(rows.rowCount) : 'Rows'}
            {' · '}
            {formatCount(rows.columns.length, 'column')}
          </p>
        )}
      </div>

      {files.map((f) => <OutputFileCard key={f.path} projectId={projectId} assetKey={assetKey} file={f} />)}

      {loading && (
        <div className="flex items-center gap-2 text-sm text-gray-500 py-6">
          <Loader2 className="w-4 h-4 animate-spin" /> Getting the result…
        </div>
      )}

      {!loading && <MediaStrip projectId={projectId} files={mediaIn(rows, value)} at={lastRun?.ts} />}

      {!loading && rows && rows.columns.length > 0 && (
        <div>
          <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-1.5">
            <Table2 className="w-3.5 h-3.5" />
            {rows.rowCount != null && rows.rowCount > shown.length
              ? `The first ${shown.length.toLocaleString()} of ${formatCount(rows.rowCount)}`
              : shown.length === 0 ? 'No rows' : `All ${formatCount(shown.length)}`}
          </div>
          <div className="border border-gray-200 rounded-md overflow-auto max-h-[45vh]">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 sticky top-0">
                <tr>
                  {rows.columns.map((c) => (
                    <th key={c} className="text-left px-3 py-2 font-medium text-gray-700 whitespace-nowrap border-b border-gray-200">{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((row, i) => (
                  <tr key={i} className="border-t border-gray-100">
                    {rows.columns.map((c) => (
                      <td key={c} className="px-3 py-1.5 text-gray-800 whitespace-nowrap max-w-[280px] truncate" title={cellText(row[c], 2000)}>
                        {cellText(row[c])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {!loading && value != null && <div className="rounded-md border border-gray-200"><ReturnedValue value={value} /></div>}

      {!loading && ranWithoutTable && lastRun && (
        <div className="p-3 rounded-md border border-emerald-200 bg-emerald-50 text-sm text-emerald-900 flex gap-2">
          <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5 text-emerald-600" />
          <div className="min-w-0 flex-1">
            <div className="font-medium">
              This step ran successfully {new Date(lastRun.ts).toLocaleString()}
              {lastRun.duration_ms != null ? ` (took ${(lastRun.duration_ms / 1000).toFixed(1)}s)` : ''}.
            </div>
            <div className="mt-0.5 text-emerald-800">
              It doesn’t make a table, so there are no rows to show.
              {reported.length > 0 ? ' Here’s what it reported:' : ' It didn’t report any details.'}
            </div>
            {reported.length > 0 && <div className="mt-2 bg-white rounded border border-emerald-100 p-2"><MetadataEntryList entries={reported} /></div>}
          </div>
        </div>
      )}

      {!loading && rows && reported.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs font-medium text-gray-600 hover:text-gray-900">What the last run reported</summary>
          <div className="mt-2"><MetadataEntryList entries={reported} /></div>
        </details>
      )}

      {!loading && friendly && (
        <div className="p-3 rounded-md border border-amber-200 bg-amber-50 text-sm text-amber-900 flex gap-2">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-600" />
          <div>
            <div className="font-medium">We couldn’t show the rows for this one.</div>
            <div className="mt-0.5">{friendly.summary}</div>
            {friendly.hint && <div className="mt-0.5 text-xs text-amber-800">{friendly.hint}</div>}
            {problem && <div className="mt-1.5"><ExplainErrorButton text={problem} onClick={closeRunResult} /></div>}
          </div>
        </div>
      )}

      {!loading && (
        <Details
          assetKey={assetKey}
          rows={rows}
          files={files}
          problem={problem}
        />
      )}
    </div>
  );
}

function OutputFileCard({ projectId, assetKey, file }: { projectId: string; assetKey: string; file: ResultOutputFile }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(file.path);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable; the path is selectable */ }
  };
  const open = async (reveal: boolean) => {
    try {
      if (reveal) await revealInFileManager(file.path);
      else await openFilePath(file.path);
    } catch {
      // The desktop shell may not be allowed to open this path; the local backend can.
      try {
        await resultsApi.open(projectId, assetKey, file.path, reveal);
      } catch (e) {
        notify.problem(e, { title: reveal ? 'Couldn’t show the file' : 'Couldn’t open the file' });
      }
    }
  };
  const meta = [fileKindLabel(file.kind), file.exists ? formatBytes(file.size_bytes) : null].filter(Boolean).join(' · ');
  return (
    <div className="p-3 rounded-md border border-emerald-200 bg-emerald-50/60">
      <div className="flex items-start gap-3">
        <FileText className="w-5 h-5 text-emerald-700 flex-shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-gray-900">
            {file.exists ? 'Saved to a file: ' : 'Will be saved to: '}
            <span className="font-semibold">{fileNameOf(file.path)}</span>
          </div>
          <div className="text-xs text-gray-600">{meta}{meta ? ' · ' : ''}in {folderOf(file.path)}</div>
          <code className="mt-1 block text-[11px] text-gray-700 break-all select-all">{file.path}</code>
          {!file.exists && (
            <div className="mt-1 text-xs text-amber-800">The file isn’t there yet. Run the pipeline and it will appear here.</div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {isTauri && file.exists && (
              <>
                <button onClick={() => open(false)} className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded bg-emerald-600 text-white hover:bg-emerald-700">
                  <ExternalLink className="w-3.5 h-3.5" /> Open file
                </button>
                <button onClick={() => open(true)} className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border border-gray-300 bg-white text-gray-800 hover:bg-gray-50">
                  <FolderOpen className="w-3.5 h-3.5" /> Show in folder
                </button>
              </>
            )}
            <button onClick={copy} className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border border-gray-300 bg-white text-gray-800 hover:bg-gray-50">
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />} {copied ? 'Copied' : 'Copy path'}
            </button>
            {!isTauri && file.exists && (
              <span className="text-xs text-gray-500">Open it from your computer’s file browser. Open file and Show in folder work in the desktop app.</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function Details({ assetKey, rows, files, problem }: { assetKey: string; rows: Rows | null; files: ResultOutputFile[]; problem: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-gray-100 pt-2">
      <button onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-0.5 text-xs font-medium text-gray-600 hover:text-gray-900" aria-expanded={open}>
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        Details
      </button>
      {open && (
        <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs text-gray-700">
          <dt className="text-gray-500">Asset key</dt>
          <dd className="font-mono break-all">{assetKey}</dd>
          {rows && (<><dt className="text-gray-500">Rows from</dt><dd className="break-all">{rows.from}</dd></>)}
          {files.map((f) => (
            <FileDetail key={f.path} f={f} />
          ))}
          {rows && rows.columns.length > 0 && (
            <>
              <dt className="text-gray-500">Columns</dt>
              <dd className="font-mono break-all">
                {rows.columns.map((c) => (rows.dtypes?.[c] ? `${c} (${rows.dtypes[c]})` : c)).join(', ')}
              </dd>
            </>
          )}
          {problem && (
            <>
              <dt className="text-gray-500">Error</dt>
              <dd><pre className="whitespace-pre-wrap max-h-48 overflow-auto bg-gray-50 border border-gray-200 rounded p-2 text-[11px]">{problem}</pre></dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}

function FileDetail({ f }: { f: ResultOutputFile }) {
  return (
    <>
      <dt className="text-gray-500">Output file</dt>
      <dd className="break-all">
        {f.path} ({f.kind || 'file'}{f.exists ? `, ${formatBytes(f.size_bytes)}` : ', not written yet'}
        {f.modified_at ? `, last changed ${new Date(f.modified_at).toLocaleString()}` : ''})
      </dd>
    </>
  );
}
