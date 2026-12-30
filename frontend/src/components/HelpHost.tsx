import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { X, Keyboard, Sparkles, MessageSquare, BookOpen, Info, ExternalLink, CircleHelp, ScrollText, Copy, PlayCircle, Clapperboard } from 'lucide-react';
import { aboutApi } from '@/services/api';
import { emitMenuAction, getAppVersion, getPlatform, isTauri, onMenuAction, openExternalUrl } from '@/services/tauri';
import { IS_MAC } from '@/lib/platform';
import { SHORTCUTS, isTypingTarget, keyParts, shortcutForEvent, type ShortcutGroup } from '@/lib/shortcuts';
import { buildIssueUrl, releaseNotesFor, type Release } from '@/lib/helpLinks';
import { notify } from './Notifications';
import { openSettings } from './SettingsDialog';
import { startTour } from './TourHost';
import { startWalkthrough } from './WalkthroughHost';

export const REPO_APP = 'https://github.com/eric-thomas-dagster/dagster_designer';
export const REPO_DESKTOP = 'https://github.com/eric-thomas-dagster/dagster-designer-desktop';
const RELEASES_API = 'https://api.github.com/repos/eric-thomas-dagster/dagster-designer-desktop/releases?per_page=12';

type Panel = 'shortcuts' | 'whats-new' | 'feedback' | null;
let panel: Panel = null;
const listeners = new Set<(p: Panel) => void>();
function show(p: Panel) {
  panel = p;
  listeners.forEach((l) => l(p));
}
export const openShortcuts = () => show('shortcuts');
export const openWhatsNew = () => show('whats-new');
export const openFeedback = () => show('feedback');

/** What each Help action does. Shared by the in-app Help menu and the native menu's "help:*" ids. */
export const HELP_ACTIONS: Record<string, () => void> = {
  'help:shortcuts': openShortcuts,
  'help:whats-new': openWhatsNew,
  'help:feedback': openFeedback,
  'help:tour': startTour,
  'help:walkthrough': startWalkthrough,
  'help:about': () => openSettings('about'),
  'help:docs': () => { openExternalUrl(`${REPO_APP}#readme`); },
  'help:release-notes': () => { openExternalUrl(`${REPO_DESKTOP}/releases`); },
};

/** Mount once near the app root: the global key handler, Help action routing, the dialogs, and the "you just updated" nudge. */
export function HelpHost() {
  const [open, setOpen] = useState<Panel>(panel);
  useEffect(() => {
    listeners.add(setOpen);
    return () => { listeners.delete(setOpen); };
  }, []);

  // Keyboard: turn a keypress into the menu action it stands for. On a Mac the desktop app's menu bar already owns the
  // accelerators it declares, so those are left to it (handling them here too would run the action twice).
  useEffect(() => {
    const nativeMenu = isTauri && IS_MAC;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const sc = shortcutForEvent(e, IS_MAC);
      if (!sc || (sc.native && nativeMenu)) return;
      if (!sc.keys.includes('+') && isTypingTarget(e.target)) return; // bare keys like ? must not fire while typing
      e.preventDefault();
      emitMenuAction(sc.action);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const un = onMenuAction((id) => HELP_ACTIONS[id]?.());
    return () => { un.then((f) => f()); };
  }, []);

  // After an update, point at what changed once. A first-ever launch just records the version.
  useEffect(() => {
    getAppVersion().then((v) => {
      if (!v) return;
      try {
        const last = localStorage.getItem('designer:last-seen-version');
        localStorage.setItem('designer:last-seen-version', v);
        if (last && last !== v) {
          notify.info(`Updated to ${v}.`, { durationMs: 9000, action: { label: "See what's new", onClick: openWhatsNew } });
        }
      } catch { /* the nudge is a nicety */ }
    });
  }, []);

  if (!open) return null;
  const close = () => show(null);
  return (
    <Modal onClose={close} title={open === 'shortcuts' ? 'Keyboard shortcuts' : open === 'whats-new' ? "What's new" : 'Send feedback'}
      icon={open === 'shortcuts' ? <Keyboard className="w-5 h-5 text-primary" /> : open === 'whats-new' ? <Sparkles className="w-5 h-5 text-primary" /> : <MessageSquare className="w-5 h-5 text-primary" />}>
      {open === 'shortcuts' && <ShortcutsList />}
      {open === 'whats-new' && <WhatsNew />}
      {open === 'feedback' && <Feedback onDone={close} />}
    </Modal>
  );
}

function Modal({ title, icon, onClose, children }: { title: string; icon: React.ReactNode; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); prev?.focus?.(); };
  }, [onClose]);
  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}
        className="bg-white rounded-lg shadow-xl w-full max-w-lg h-[min(34rem,90vh)] flex flex-col outline-none">
        <div className="flex items-center justify-between px-6 pt-6 pb-3 flex-shrink-0">
          <div className="flex items-center gap-2">{icon}<h2 className="text-lg font-semibold">{title}</h2></div>
          <button onClick={onClose} aria-label="Close"><X className="w-5 h-5 text-gray-400 hover:text-gray-600" /></button>
        </div>
        <div className="px-6 pb-6 overflow-y-auto flex-1 min-h-0">{children}</div>
      </div>
    </div>
  );
}

function Keys({ keys }: { keys: string }) {
  return (
    <span className="flex items-center gap-1 flex-shrink-0">
      {keyParts(keys, IS_MAC).map((k, i) => (
        <kbd key={i} className="min-w-[1.5rem] text-center px-1.5 py-0.5 text-xs font-mono bg-gray-100 border border-gray-300 rounded text-gray-700">{k}</kbd>
      ))}
    </span>
  );
}

function ShortcutsList() {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const out = new Map<ShortcutGroup, typeof SHORTCUTS>();
    for (const s of SHORTCUTS) {
      if (needle && !s.label.toLowerCase().includes(needle) && !keyParts(s.keys, IS_MAC).join(' ').toLowerCase().includes(needle)) continue;
      out.set(s.group, [...(out.get(s.group) ?? []), s]);
    }
    return [...out.entries()];
  }, [q]);
  return (
    <div>
      <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search shortcuts"
        className="w-full mb-3 px-3 py-1.5 text-sm border border-gray-200 rounded focus:outline-none focus:ring-2 focus:ring-primary/30" />
      {groups.length === 0 && <p className="text-sm text-gray-500">No shortcut matches “{q}”.</p>}
      {groups.map(([group, items]) => (
        <div key={group} className="mb-4">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-1">{group}</h3>
          {items.map((s) => (
            <div key={s.keys} className="flex items-center justify-between gap-3 py-1.5 border-b border-gray-100 text-sm">
              <span className="text-gray-800">{s.label}</span>
              <Keys keys={s.keys} />
            </div>
          ))}
        </div>
      ))}
      <p className="text-xs text-gray-400 mt-2">
        Pages add their own shortcuts to the menu bar on a Mac (for example Refresh on Monitors). Shortcuts that are plain letters, like ?, are ignored while you are typing.
      </p>
    </div>
  );
}

const CACHE_KEY = 'designer:releases-cache';

function WhatsNew() {
  const [releases, setReleases] = useState<Release[] | null>(() => {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch { return null; }
  });
  const [failed, setFailed] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);
  useEffect(() => {
    getAppVersion().then(setCurrent);
    fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } })
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then((rows) => {
        const list = releaseNotesFor(rows);
        setReleases(list);
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(list)); } catch { /* cache is optional */ }
      })
      .catch(() => setFailed(true));
  }, []);
  return (
    <div>
      {!releases && !failed && <p className="text-sm text-gray-500">Loading release notes…</p>}
      {failed && <p className="text-xs text-amber-700 mb-2">Couldn’t reach GitHub{releases ? ', showing the last copy saved on this computer' : ''}.</p>}
      {releases?.length === 0 && <p className="text-sm text-gray-500">No releases yet.</p>}
      {releases?.map((r) => (
        <div key={r.version} className="mb-5">
          <div className="flex items-baseline gap-2 mb-1">
            <h3 className="text-sm font-semibold text-gray-900">{r.version}</h3>
            {r.version === current && <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary font-medium">you have this</span>}
            {r.date && <span className="text-xs text-gray-400">{new Date(r.date).toLocaleDateString()}</span>}
          </div>
          <div className="text-sm text-gray-700 [&_ul]:list-disc [&_ul]:pl-5 [&_li]:mb-1"><ReactMarkdown>{r.notes}</ReactMarkdown></div>
        </div>
      ))}
      <button onClick={() => HELP_ACTIONS['help:release-notes']()} className="flex items-center gap-1 text-xs text-primary hover:underline">
        <ExternalLink className="w-3 h-3" /> All releases on GitHub
      </button>
    </div>
  );
}

function Feedback({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = useState<'bug' | 'idea' | 'question'>('bug');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [diag, setDiag] = useState('');
  useEffect(() => {
    (async () => {
      const [v, os, about] = await Promise.all([getAppVersion(), getPlatform(), aboutApi.get().catch(() => null)]);
      setDiag([
        `Desktop app: ${v ?? 'not the desktop app (browser)'}`,
        `OS: ${os ?? navigator.platform}`,
        about ? `Backend: ${about.commit ? `commit ${about.commit}` : about.backend_version}` : 'Backend: unavailable',
      ].join('\n'));
    })();
  }, []);
  const submit = () => {
    openExternalUrl(buildIssueUrl(REPO_APP, { kind, title, text, diagnostics: diag }));
    onDone();
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(`${title}\n\n${text}\n\n${diag}`); notify.success('Copied.'); } catch { notify.error('Couldn’t copy.'); }
  };
  return (
    <div className="space-y-3">
      <div className="flex gap-1" role="radiogroup" aria-label="Kind of feedback">
        {([['bug', 'Something’s broken'], ['idea', 'Idea'], ['question', 'Question']] as const).map(([k, label]) => (
          <button key={k} role="radio" aria-checked={kind === k} onClick={() => setKind(k)}
            className={`px-2.5 py-1 text-xs rounded border ${kind === k ? 'bg-primary text-white border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}>{label}</button>
        ))}
      </div>
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="One-line summary" autoFocus
        className="w-full px-3 py-1.5 text-sm border border-gray-200 rounded focus:outline-none focus:ring-2 focus:ring-primary/30" />
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={6}
        placeholder={kind === 'bug' ? 'What happened, and what did you expect? Steps to reproduce help a lot.' : 'Tell me more.'}
        className="w-full px-3 py-2 text-sm border border-gray-200 rounded focus:outline-none focus:ring-2 focus:ring-primary/30" />
      <div>
        <div className="text-xs font-medium text-gray-500 mb-1">Included automatically</div>
        <pre className="text-xs bg-gray-50 border border-gray-200 rounded p-2 text-gray-600 whitespace-pre-wrap">{diag}</pre>
        <p className="text-[11px] text-gray-400 mt-1">Opens a prefilled GitHub issue in your browser (you need a GitHub account). Nothing is sent until you submit it there, and no project data or keys are included.</p>
      </div>
      <div className="flex justify-end gap-2">
        <button onClick={copy} className="inline-flex items-center gap-1 px-3 py-1.5 text-sm border border-gray-300 rounded hover:bg-gray-50"><Copy className="w-3.5 h-3.5" /> Copy</button>
        <button onClick={submit} disabled={!title.trim() && !text.trim()} className="px-3 py-1.5 text-sm bg-primary text-white rounded disabled:opacity-50">Open on GitHub</button>
      </div>
    </div>
  );
}

/** The ? button in the nav rail: the same entries as the native Help menu, for Windows, Linux and the browser. */
export function HelpMenuButton({ className }: { className: string }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [open]);
  const items: Array<[string, string, React.ReactNode, string?]> = [
    ['help:walkthrough', 'Watch: put a skill to work', <Clapperboard className="w-4 h-4" />],
    ['help:tour', 'Take the tour', <PlayCircle className="w-4 h-4" />],
    ['help:shortcuts', 'Keyboard shortcuts', <Keyboard className="w-4 h-4" />, '?'],
    ['help:whats-new', "What's new", <Sparkles className="w-4 h-4" />],
    ['help:release-notes', 'Release notes', <ScrollText className="w-4 h-4" />],
    ['help:docs', 'Documentation', <BookOpen className="w-4 h-4" />],
    ['help:feedback', 'Send feedback', <MessageSquare className="w-4 h-4" />],
    ['help:about', 'About Dagster Designer', <Info className="w-4 h-4" />],
  ];
  return (
    <div className="relative" ref={wrap}>
      <button onClick={() => setOpen((o) => !o)} className={className} title="Help" aria-label="Help" aria-haspopup="menu" aria-expanded={open}>
        <CircleHelp className="w-4 h-4" />
      </button>
      {open && (
        <div role="menu" className="absolute bottom-full left-0 mb-2 w-56 bg-white border border-gray-200 rounded-lg shadow-lg py-1 z-50 text-gray-800">
          {items.map(([id, label, icon, hint]) => (
            <button key={id} role="menuitem" onClick={() => { setOpen(false); HELP_ACTIONS[id]?.(); }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left hover:bg-gray-100 focus:bg-gray-100 outline-none">
              <span className="text-gray-500">{icon}</span><span className="flex-1">{label}</span>
              {hint && <kbd className="text-[11px] font-mono text-gray-400">{hint}</kbd>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
