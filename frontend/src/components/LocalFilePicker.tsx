import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowUp, File, Folder, Loader2, X } from 'lucide-react';
import { localFilesApi, type LocalListing } from '@/services/api';
import { registerPathAsker, type PathQuestion } from '@/lib/askForPath';

const LAST = 'dagsterDesigner.lastFolder';
const remembered = () => { try { return localStorage.getItem(LAST) ?? ''; } catch { return ''; } };
const isHere = (p?: string) => !!p && (/^[a-z]:[\\/]/i.test(p) || /^[/~]/.test(p));

export function fileSize(n: number): string {
  if (n < 1024) return `${n} bytes`;
  const step = Math.min(3, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** step;
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${['', 'KB', 'MB', 'GB'][step]}`;
}

/** Mount once in App. Shows the window when something asks for a file or folder in a browser. */
export function LocalFilePickerHost() {
  const [question, setQuestion] = useState<PathQuestion | null>(null);
  const answer = useRef<(p: string | null) => void>(() => {});
  useEffect(() => registerPathAsker((q) => new Promise((resolve) => {
    answer.current(null);
    answer.current = resolve;
    setQuestion(q);
  })), []);
  if (!question) return null;
  const done = (p: string | null) => { setQuestion(null); answer.current(p); answer.current = () => {}; };
  return <LocalFilePicker question={question} onDone={done} />;
}

export function LocalFilePicker({ question, onDone }: { question: PathQuestion; onDone: (path: string | null) => void }) {
  const [at, setAt] = useState(isHere(question.startAt) ? question.startAt! : remembered());
  const [list, setList] = useState<LocalListing | null>(null);
  const [problem, setProblem] = useState('');
  const [loading, setLoading] = useState(true);
  const [allFiles, setAllFiles] = useState(false);
  const folder = question.kind === 'directory';

  useEffect(() => {
    let here = true;
    setLoading(true);
    setProblem('');
    localFilesApi.list(at || undefined)
      .then((r) => { if (here) setList(r); })
      .catch((e) => { if (here) setProblem(e?.response?.data?.detail || 'That folder can’t be opened.'); })
      .finally(() => { if (here) setLoading(false); });
    return () => { here = false; };
  }, [at]);

  const finish = (path: string, inFolder: string) => {
    try { localStorage.setItem(LAST, inFolder); } catch { /* only a convenience */ }
    onDone(path);
  };
  const wanted = (question.filters ?? []).flatMap((f) => f.extensions).filter((x) => x !== '*').map((x) => x.toLowerCase());
  const fits = (name: string) => allFiles || !wanted.length || wanted.some((x) => name.toLowerCase().endsWith(`.${x}`));
  const files = (list?.files ?? []).filter((f) => folder || fits(f.name));
  const left = (list?.files.length ?? 0) - files.length;
  const row = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm';

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onDone(null); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-[71] flex h-[min(34rem,86vh)] w-[min(44rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
            <Dialog.Title className="text-base font-semibold text-gray-900">{question.title || (folder ? 'Choose a folder' : 'Choose a file')}</Dialog.Title>
            <Dialog.Close aria-label="Close" className="text-gray-400 hover:text-gray-600"><X className="h-5 w-5" /></Dialog.Close>
          </div>
          <div className="flex items-center gap-2 border-b border-gray-100 px-4 py-2">
            <button type="button" aria-label="Up one folder" disabled={!list?.parent} onClick={() => setAt(list!.parent!)} className="rounded border border-gray-300 p-1 text-gray-600 hover:bg-gray-50 disabled:opacity-40"><ArrowUp className="h-4 w-4" /></button>
            <span className="min-w-0 flex-1 truncate text-sm text-gray-700" title={list?.path}>{list?.path}</span>
            {loading && <Loader2 className="h-4 w-4 animate-spin text-gray-400" />}
          </div>
          <div className="flex min-h-0 flex-1">
            <nav aria-label="Places" className="w-36 flex-shrink-0 overflow-y-auto border-r border-gray-100 p-2">
              {list?.places.map((p) => <button key={p.path} type="button" onClick={() => setAt(p.path)} className={`${row} text-gray-700 hover:bg-gray-100 ${p.path === list.path ? 'bg-gray-100 font-medium' : ''}`}>{p.name}</button>)}
            </nav>
            <div className="min-w-0 flex-1 overflow-y-auto p-2">
              {problem && <p role="alert" className="p-2 text-sm text-red-700">{problem}</p>}
              {!problem && list?.folders.map((f) => (
                <button key={f.path} type="button" onClick={() => setAt(f.path)} className={`${row} text-gray-900 hover:bg-gray-100`}>
                  <Folder className="h-4 w-4 flex-shrink-0 text-primary" /><span className="truncate">{f.name}</span>
                </button>
              ))}
              {!problem && files.map((f) => folder ? (
                <div key={f.path} className={`${row} text-gray-400`}><File className="h-4 w-4 flex-shrink-0" /><span className="min-w-0 flex-1 truncate">{f.name}</span><span className="text-xs">{fileSize(f.size)}</span></div>
              ) : (
                <button key={f.path} type="button" onClick={() => finish(f.path, list!.path)} className={`${row} text-gray-900 hover:bg-primary/10`}>
                  <File className="h-4 w-4 flex-shrink-0 text-gray-400" /><span className="min-w-0 flex-1 truncate">{f.name}</span><span className="text-xs text-gray-500">{fileSize(f.size)}</span>
                </button>
              ))}
              {!problem && !loading && list && !list.folders.length && !files.length && <p className="p-2 text-sm text-gray-500">{left ? 'No files of this kind here.' : 'This folder is empty.'}</p>}
              {!problem && list?.more && <p className="p-2 text-xs text-gray-500">Only the first 1,000 are shown.</p>}
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-gray-200 px-4 py-3">
            <span className="text-xs text-gray-500">
              {folder ? 'Open a folder, then use it.' : left > 0
                ? <button type="button" onClick={() => setAllFiles(true)} className="text-primary hover:underline">Show all files ({left} more)</button>
                : 'Click a file to use it.'}
            </span>
            <div className="flex gap-2">
              <button type="button" onClick={() => onDone(null)} className="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100">Cancel</button>
              {folder && <button type="button" disabled={!list || !!problem || loading} onClick={() => finish(list!.path, list!.path)} className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-accent disabled:opacity-50">Use this folder</button>}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
