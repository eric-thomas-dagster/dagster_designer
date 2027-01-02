import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FileText, GitBranch, Loader2, Palette, Plus, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { brandingApi } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { ACCEPTS, chartPalette, contrast, fileName, fontNote, kindOf, lookOf, MAIN, templatesOf, withoutEmpty, type Brand, type BrandFileKind, type BrandingState, type BrandSettings, type Deck, type Look } from '@/lib/branding';
import { notify } from './Notifications';
import { ColorField } from './ColorField';
import { PageHeader } from './PageHeader';
import { EXAMPLE, SlidePreview } from './SlidePreview';
import { BrandingFromLink } from './BrandingFromLink';
import { MyBrandings } from './BrandingMine';
import { button, input, primary, said, Section } from './brandingParts';

const FONTS = ['', 'Helvetica, Arial, sans-serif', 'Georgia, serif', 'Verdana, sans-serif', 'Trebuchet MS, sans-serif', 'Times New Roman, serif'];

function FilePicker({ kind, onPick, disabled, children, label }: { kind: BrandFileKind | 'template'; onPick: (f: File) => void; disabled?: boolean; children: ReactNode; label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const accept = kind === 'template' ? [ACCEPTS.powerpoint, ACCEPTS.word, ACCEPTS.excel, ACCEPTS.letterhead].join(',') : ACCEPTS[kind];
  return (
    <>
      <button type="button" className={button} disabled={disabled} onClick={() => ref.current?.click()}>{children}</button>
      <input ref={ref} type="file" hidden accept={accept} aria-label={label} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onPick(f); }} />
    </>
  );
}

/** As the library's designed emails come out (`EMAIL_TEMPLATE` of smtp_send_asset). */
function EmailLook({ look, settings, logo }: { look: Look; settings: BrandSettings; logo?: string }) {
  const words = contrast(look.main, '#ffffff') >= 2.8 ? look.main : look.dark;
  return (
    <div role="img" aria-label="An email in these colors" className="overflow-hidden rounded-md border border-gray-200 p-3 text-[13px]" style={{ fontFamily: look.font, background: '#f4f4f5' }}>
      <div style={{ background: '#fff', borderTop: `5px solid ${look.main}` }}>
        <div className="space-y-2 px-5 py-4">
          {logo ? <img src={logo} alt="" className="max-h-7 max-w-full" /> : settings.company_name && <div className="font-bold" style={{ color: words }}>{settings.company_name}</div>}
          <div className="text-lg font-bold" style={{ color: '#17162b' }}>Your weekly numbers</div>
          <p style={{ color: '#17162b' }}>Orders are up 12% on last week. Gift sets sold best. <span className="underline" style={{ color: words }}>Open the report</span></p>
        </div>
        {settings.footer && <p className="border-t px-5 py-2.5 text-[11px]" style={{ borderColor: '#e4e4e7', color: '#6b6980' }}>{settings.footer}</p>}
      </div>
    </div>
  );
}

/** Describe slides, look at them, ask for changes, and only then keep them as a PowerPoint file. */
function DraftSlides({ projectId, brand, look, logo, pictures, onKept, onClose }: { projectId: string; brand: Brand; look: Look; logo?: string; pictures: Record<string, string>; onKept: (s: BrandingState) => void; onClose: () => void }) {
  const [wish, setWish] = useState('');
  const [deck, setDeck] = useState<Deck | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<'draft' | 'keep' | null>(null);
  const [problem, setProblem] = useState('');
  const run = async (what: 'draft' | 'keep', work: () => Promise<void>) => {
    setBusy(what); setProblem('');
    try { await work(); } catch (e) { setProblem(said(e).message); } finally { setBusy(null); }
  };
  const ask = () => run('draft', async () => {
    const { deck: d } = await brandingApi.draft(projectId, brand.step, wish, deck ?? undefined);
    setDeck(d); setWish('');
    if (!name) setName(d.name);
  });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6">
      <div role="dialog" aria-modal="true" aria-label="Describe new slides" className="flex max-h-[90vh] w-full max-w-4xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-start justify-between border-b border-gray-200 px-5 py-4">
          <div>
            <h3 className="text-base font-semibold text-gray-900">{deck ? deck.name : 'Describe new slides'}</h3>
            <p className="text-sm text-gray-500">{deck ? 'Example words and numbers show where things go. Nothing is saved yet.' : 'Your AI draws a set of slides in your colors. You see them before anything is saved.'}</p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={!!busy} className="p-1 text-gray-400 hover:text-gray-700"><X className="h-4 w-4" /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-5">
          {deck && (
            <ul className="mb-5 grid grid-cols-2 gap-4 md:grid-cols-3">
              {deck.slides.map((s) => <li key={s.name}><div className="overflow-hidden rounded border border-gray-200"><SlidePreview slide={s} look={look} logo={logo} pictures={pictures} /></div><p className="mt-1 text-xs text-gray-600">{s.name}</p></li>)}
            </ul>
          )}
          <label className="block text-sm font-medium text-gray-800">{deck ? 'What should be different?' : 'What should they look like?'}
            <textarea value={wish} onChange={(e) => setWish(e.target.value)} rows={3} disabled={!!busy} className={`${input} mt-1 font-normal`}
              placeholder={deck ? 'The opening is too busy, and add a slide with four numbers' : 'Calm and warm, lots of empty space, big numbers. For a monthly report to the owners.'} />
          </label>
          {problem && <p role="alert" className="mt-2 text-sm text-red-700">{problem}</p>}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-gray-200 px-5 py-3">
          {deck && <label className="mr-auto flex items-center gap-2 text-sm text-gray-700">Name <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} className={`${input} w-56`} /></label>}
          <button type="button" className={deck ? button : primary} disabled={!!busy || wish.trim().length < 3} onClick={ask}>
            {busy === 'draft' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}{busy === 'draft' ? 'Drawing, about a minute…' : deck ? 'Change it' : 'Draw the slides'}
          </button>
          {deck && <button type="button" className={primary} disabled={!!busy} onClick={() => run('keep', async () => { onKept(await brandingApi.keepSlides(projectId, brand.step, name, deck)); onClose(); })}>{busy === 'keep' && <Loader2 className="h-4 w-4 animate-spin" />}Use these slides</button>}
        </div>
      </div>
    </div>
  );
}

/** One folder in Git that several projects take their branding from. */
function SharedFolder({ projectId, brand, onDone }: { projectId: string; brand?: Brand; onDone: (s: BrandingState) => void }) {
  const source = brand?.source?.url ? { ...brand.source, url: brand.source.url } : null;
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<'bring' | 'share' | 'follow' | 'send' | null>(null);
  const [asked, setAsked] = useState<{ what: 'bring' | 'share'; message: string; to: string } | null>(null);
  const [problem, setProblem] = useState('');
  const own = (source ? `${source.url.replace(/\.git$/, '')}${/github\.com/.test(source.url) && (source.branch || source.folder) ? `/tree/${source.branch || 'main'}/${source.folder ?? ''}` : ''}` : '');
  const address = url.trim() || own;
  const { data: news, refetch } = useQuery({ queryKey: ['branding-newer', projectId, brand?.step, source?.url, brand?.mark], queryFn: () => brandingApi.newer(projectId, brand!.step), enabled: !!source, staleTime: 60_000, retry: false });
  const go = async (what: 'bring' | 'share', replace = false, to = address) => {
    setBusy(what); setProblem(''); setAsked(null);
    try {
      onDone(await (what === 'bring' ? brandingApi.bring(projectId, to, replace) : brandingApi.share(projectId, brand!.step, to, replace)));
      if (to === url.trim()) setUrl('');
      if (source) void refetch();
      notify.success(what === 'bring' ? 'The shared branding is in this project.' : 'Saved to the repository.');
    } catch (e) {
      const { message, code } = said(e);
      if (code) setAsked({ what, message, to }); else setProblem(message);
    } finally { setBusy(null); }
  };
  const follow = async (on: boolean) => {
    setBusy('follow'); setProblem('');
    try { onDone(await brandingApi.follow(projectId, brand!.step, on)); } catch (e) { setProblem(said(e).message); } finally { setBusy(null); }
  };
  // The copy shown here keeps up too, unless something was changed in it.
  const tookFor = useRef('');
  useEffect(() => {
    if (!brand?.follows || !news?.newer || news.changed_here || busy || tookFor.current === own) return;
    tookFor.current = own;
    void go('bring', false, own);
  }, [brand?.follows, news, busy]); // eslint-disable-line react-hooks/exhaustive-deps
  // What is saved here goes there by itself, once for each change: a second try is the button's. When both changed, somebody has to choose.
  const sentFor = useRef('');
  useEffect(() => {
    if (!brand?.sends || !news?.changed_here || news.newer || busy || asked || !brand.mark || sentFor.current === brand.mark) return;
    sentFor.current = brand.mark;
    void go('share', false, own);
  }, [brand?.sends, brand?.mark, news, busy, asked]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = async (on: boolean) => {
    setBusy('send'); setProblem('');
    try { onDone(await brandingApi.send(projectId, brand!.step, on)); } catch (e) { setProblem(said(e).message); } finally { setBusy(null); }
  };
  const both = !!news?.newer && news.changed_here;
  return (
    <Section title="Share it with your team" about="Optional. Save this branding to a GitHub repository of its own, apart from this project, so teammates and other projects can use the same one.">
      {source && (
        <div className="mb-3 flex flex-wrap items-center gap-3 rounded-md bg-gray-50 px-3 py-2 text-sm text-gray-700">
          <GitBranch className="h-4 w-4 text-gray-400" /><span className="min-w-0 truncate">{source.url.replace(/^https:\/\/|\.git$/g, '')}</span>
          <span className="text-gray-500">{news?.problem ?? (both ? 'Changed here and in the repository.' : news?.newer ? 'A newer version is there.' : news ? (news.changed_here ? (brand?.follows ? 'Changed here. Your project uses the one in the repository until you save it there.' : 'Changed here, not shared yet.') : 'Up to date.') : 'Looking…')}</span>
          {news?.newer && <button type="button" className={button} disabled={!!busy} onClick={() => go('bring', false, own)}>{busy === 'bring' && <Loader2 className="h-4 w-4 animate-spin" />}{both ? 'Use theirs' : 'Update'}</button>}
          {news?.changed_here && <button type="button" className={button} disabled={!!busy} onClick={() => go('share', false, own)}>{busy === 'share' && <Loader2 className="h-4 w-4 animate-spin" />}{both ? 'Use mine' : 'Save to the repository'}</button>}
        </div>
      )}
      {source && (
        <label className="mb-4 flex items-start gap-2.5 text-sm text-gray-900">
          <input type="checkbox" className="mt-0.5" checked={!!brand?.follows} disabled={!!busy} onChange={(e) => follow(e.target.checked)} />
          <span>Keep it up to date<span className="block text-xs text-gray-500">A new logo in the repository reaches this project when it starts here and each time you publish. If the repository can't be reached, it goes on with the copy it has.</span></span>
        </label>
      )}
      {source && (
        <label className="mb-4 flex items-start gap-2.5 text-sm text-gray-900">
          <input type="checkbox" className="mt-0.5" checked={!!brand?.sends} disabled={!!busy} onChange={(e) => send(e.target.checked)} />
          <span>Send my changes there<span className="block text-xs text-gray-500">What you save on this page goes to the repository too, for everybody who uses it. If somebody else changed it there, you choose which one stays.</span></span>
        </label>
      )}
      <label className="block text-xs font-medium text-gray-700">{source ? 'Another repository' : 'Repository'}
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/your-company/branding" className={`${input} mt-1 font-normal`} />
      </label>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={button} disabled={!!busy || !url.trim()} onClick={() => go('bring')}>{busy === 'bring' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}Bring it in</button>
        {brand && <button type="button" className={button} disabled={!!busy || !url.trim()} onClick={() => go('share')}>{busy === 'share' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}Save mine there</button>}
      </div>
      {asked && (
        <div role="alert" className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {asked.message}
          <div className="mt-2 flex gap-2"><button type="button" className={button} onClick={() => go(asked.what, true, asked.to)}>Replace</button><button type="button" className={button} onClick={() => setAsked(null)}>Cancel</button></div>
        </div>
      )}
      {problem && <p role="alert" className="mt-2 text-sm text-red-700">{problem}</p>}
    </Section>
  );
}

function UsedBy({ projectId, brand, state, onDone }: { projectId: string; brand: Brand; state: BrandingState; onDone: (s: BrandingState) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const apply = async (steps: Record<string, boolean>, id: string) => {
    setBusy(id);
    try { onDone(await brandingApi.use(projectId, brand.key, steps)); } catch (e) { notify.error(said(e).message); } finally { setBusy(null); }
  };
  const without = state.steps.filter((s) => !s.branding);
  return (
    <Section title="Where it's used" about="What a step sets itself goes first.">
      {!state.steps.length && <p className="text-sm text-gray-600">Nothing yet. Emails, pages, PDFs, dashboards and the files agents make can use it once this project has them.</p>}
      <ul className="divide-y divide-gray-100">
        {state.steps.map((s) => (
          <li key={s.step} className="flex items-center gap-3 py-2 text-sm">
            <label className="flex min-w-0 flex-1 items-center gap-2.5">
              <input type="checkbox" checked={s.branding === brand.key} disabled={!!busy} onChange={(e) => apply({ [s.step]: e.target.checked }, s.step)} />
              <span className="min-w-0"><span className="text-gray-900">{s.name}</span> <span className="text-gray-500">{s.kind}</span>
                {s.own.length > 0 && <span className="block text-xs text-gray-500">Keeps its own {s.own.join(', ')}</span>}</span>
            </label>
            {busy === s.step && <Loader2 className="h-4 w-4 animate-spin text-gray-400" />}
          </li>
        ))}
      </ul>
      {without.length > 1 && <button type="button" className={`${button} mt-3`} disabled={!!busy} onClick={() => apply(Object.fromEntries(without.map((s) => [s.step, true])), 'all')}>{busy === 'all' && <Loader2 className="h-4 w-4 animate-spin" />}Use it everywhere</button>}
    </Section>
  );
}

function Editor({ projectId, brand, state, onState }: { projectId: string; brand: Brand; state: BrandingState; onState: (s: BrandingState) => void }) {
  const [form, setForm] = useState<BrandSettings>(brand.settings);
  const [busy, setBusy] = useState<string | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [changedAt, setChangedAt] = useState(0);
  // A file under the same name can be a new picture: after a change here, or when another branding, a link or an update put it there.
  const stamp = useMemo(() => Math.max(Date.now(), changedAt), [state, changedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const words = (s: BrandSettings) => JSON.stringify(Object.entries(withoutEmpty(s)).sort(([a], [b]) => a.localeCompare(b)));
  const saved = words(brand.settings), changed = words(form) !== saved;
  const files = JSON.stringify([brand.settings.logo_path, brand.files]);
  const was = useRef(brand.settings);
  // Files are saved right away: they join what is being typed, which stays.
  useEffect(() => {
    setForm((f) => Object.fromEntries([...new Set([...Object.keys(f), ...Object.keys(brand.settings)])].map((k) => {
      const key = k as keyof BrandSettings;
      return [k, JSON.stringify(f[key]) === JSON.stringify(was.current[key]) ? brand.settings[key] : f[key]];
    })));
    was.current = brand.settings;
  }, [saved, files]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (change: Partial<BrandSettings>) => setForm((f) => ({ ...f, ...change }));
  const url = (path?: string) => (path ? `${brandingApi.fileUrl(projectId, brand.step, fileName(path))}?v=${stamp}` : undefined);
  const run = async (what: string, work: () => Promise<BrandingState>, done?: string) => {
    setBusy(what);
    try { onState(await work()); setChangedAt(Date.now()); if (done) notify.success(done); } catch (e) { notify.error(said(e).message); } finally { setBusy(null); }
  };
  const add = (kind: BrandFileKind, file: File) => run(kind, () => brandingApi.addFile(projectId, brand.step, kind, file));
  const remove = (name: string) => run(name, () => brandingApi.removeFile(projectId, brand.step, name));
  const look = lookOf(form), logo = url(form.logo_path) ?? (form.logo_url || undefined);
  const pictures = Object.fromEntries(Object.entries(brand.settings.pictures ?? {}).map(([n, p]) => [n, url(p)!]));
  const colors = form.chart_colors ?? [];
  const templates = templatesOf(brand.settings);
  const spin = (what: string, icon: ReactNode) => (busy === what ? <Loader2 className="h-4 w-4 animate-spin" /> : icon);

  return (
    <>
      <MyBrandings projectId={projectId} brand={brand} state={state} unsaved={changed} onDone={onState} />
      <style>{Object.entries(brand.fonts ?? {}).map(([file, name]) => `@font-face{font-family:"${name}";src:url("${url(file)}");font-weight:${/bold|black|heavy/i.test(file) ? 700 : 400};font-style:${/italic|oblique/i.test(file) ? 'italic' : 'normal'}}`).join('\n')}</style>
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-5">
          <Section title="Look">
            <div className="space-y-4">
              <label className="block text-xs font-medium text-gray-700">Company name<input value={form.company_name ?? ''} onChange={(e) => set({ company_name: e.target.value })} className={`${input} mt-1 font-normal`} /></label>
              <div><div className="mb-1 text-xs font-medium text-gray-700">Main color</div><ColorField label="Main color" value={form.accent_color ?? ''} onChange={(v) => set({ accent_color: v })} className={`${input} w-32`} placeholder={MAIN} /></div>
              <div>
                <div className="mb-1 text-xs font-medium text-gray-700">Chart colors, in order</div>
                <div className="flex flex-wrap items-center gap-2">
                  {colors.map((c, n) => (
                    <span key={n} className="group relative">
                      <input type="color" aria-label={`Chart color ${n + 1}`} value={c} onChange={(e) => set({ chart_colors: colors.map((x, k) => (k === n ? e.target.value : x)) })} className="h-9 w-11 cursor-pointer rounded-md border border-gray-300 bg-white p-1" />
                      <button type="button" aria-label={`Remove chart color ${n + 1}`} onClick={() => set({ chart_colors: colors.filter((_, k) => k !== n) })} className="absolute -right-1.5 -top-1.5 rounded-full border border-gray-300 bg-white p-0.5 text-gray-500 hover:text-gray-900"><X className="h-2.5 w-2.5" /></button>
                    </span>
                  ))}
                  {colors.length < 12 && <button type="button" className={button} onClick={() => set({ chart_colors: [...colors, colors.length ? [look.second, look.third, look.fourth].find((c) => !colors.includes(c)) ?? look.main : look.main] })}><Plus className="h-4 w-4" />Add</button>}
                  {!colors.length && <><span className="flex gap-1" aria-hidden>{chartPalette(look.main).map((c) => <span key={c} className="h-4 w-4 rounded-sm" style={{ background: c }} />)}</span><span className="text-xs text-gray-500">Made to go with the main color</span></>}
                </div>
              </div>
              <div>
                <div className="mb-1 text-xs font-medium text-gray-700">Logo</div>
                <div className="flex flex-wrap items-center gap-3">
                  {logo && <img src={logo} alt="Your logo" className="h-10 max-w-[10rem] rounded border border-gray-200 object-contain p-1" style={{ background: '#fff' }} />}
                  <FilePicker kind="logo" label="Logo file" onPick={(f) => add('logo', f)} disabled={!!busy}>{spin('logo', <Upload className="h-4 w-4" />)}{form.logo_path ? 'Change' : 'Choose a picture'}</FilePicker>
                  {brand.settings.logo_path && <button type="button" className="text-xs text-gray-500 underline" disabled={!!busy} onClick={() => remove(fileName(brand.settings.logo_path))}>Remove</button>}
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700">Font
                <select value={form.font_family ?? ''} onChange={(e) => set({ font_family: e.target.value })} className={`${input} mt-1 font-normal`}>
                  {[...new Set([...FONTS, ...Object.values(brand.fonts ?? {}), form.font_family ?? ''])].map((f) => <option key={f} value={f}>{f ? f.split(',')[0] : 'Standard'}</option>)}
                </select>
                </label>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {(brand.settings.font_files ?? []).map((p) => (
                    <span key={p} className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-700">{fileName(p)}
                      <button type="button" aria-label={`Remove ${fileName(p)}`} disabled={!!busy} onClick={() => remove(fileName(p))} className="text-gray-500 hover:text-red-700">{spin(fileName(p), <X className="h-3 w-3" />)}</button></span>
                  ))}
                  <FilePicker kind="font" label="Font file" onPick={(f) => add('font', f)} disabled={!!busy}>{spin('font', <Upload className="h-4 w-4" />)}Add a font file</FilePicker>
                </div>
                <p className="mt-1 text-xs text-gray-500">{fontNote(form.font_family, brand.fonts)}</p>
              </div>
              <label className="block text-xs font-medium text-gray-700">Footer<input value={form.footer ?? ''} onChange={(e) => set({ footer: e.target.value })} placeholder="Shown at the bottom of emails and pages" className={`${input} mt-1 font-normal`} /></label>
              <div className="flex items-center gap-2">
                <button type="button" className={primary} disabled={!changed || !!busy} onClick={() => run('save', () => brandingApi.save(projectId, brand.step, withoutEmpty(form)), 'Saved. What uses it has the new look the next time it runs.')}>{busy === 'save' && <Loader2 className="h-4 w-4 animate-spin" />}Save</button>
                {changed && <button type="button" className={button} disabled={!!busy} onClick={() => setForm(brand.settings)}>Undo</button>}
              </div>
            </div>
          </Section>
        </div>
        <div className="space-y-3 lg:sticky lg:top-0" aria-label="How it looks">
          {EXAMPLE.map((s) => <div key={s.name} className="overflow-hidden rounded-md border border-gray-200"><SlidePreview slide={s} look={look} logo={logo} title={`A slide in these colors: ${s.name}`} /></div>)}
          <EmailLook look={look} settings={form} logo={logo} />
        </div>
      </div>

      <Section title="Templates" about="Files with your design, from PowerPoint, Word, Excel or Google (File, Download). Reports and agents fill them in: write {{title}} or {{sales}} where something goes.">
        {templates.length > 0 && (
          <ul className="mb-4 divide-y divide-gray-100">
            {templates.map((t) => (
              <li key={`${t.kind}${t.file}${t.label}`} className="flex items-center gap-3 py-2 text-sm">
                <FileText className="h-4 w-4 flex-shrink-0 text-gray-400" />
                <span className="min-w-0 flex-1 truncate"><span className="text-gray-900">{t.label}</span> <span className="text-gray-500">{t.file}{t.standard && (t.kind === 'powerpoint' || t.kind === 'word') ? ', used unless another is asked for' : ''}</span></span>
                <a href={brandingApi.fileUrl(projectId, brand.step, t.file)} download={t.file} className="text-gray-500 hover:text-gray-900" aria-label={`Download ${t.file}`}><Download className="h-4 w-4" /></a>
                <button type="button" aria-label={`Remove ${t.file}`} disabled={!!busy} onClick={() => remove(t.file)} className="text-gray-400 hover:text-red-700">{spin(t.file, <Trash2 className="h-4 w-4" />)}</button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2">
          <FilePicker kind="template" label="Template file" disabled={!!busy} onPick={(f) => { const k = kindOf(f.name); if (k) void add(k, f); else notify.error('Templates are PowerPoint, Word or Excel files, or a PDF or picture as letterhead.'); }}>{spin('template', <Upload className="h-4 w-4" />)}Bring in a template</FilePicker>
          <button type="button" className={button} disabled={!!busy || changed} onClick={() => setDrafting(true)}><Sparkles className="h-4 w-4" />Describe new slides</button>
          <button type="button" className={button} disabled={!!busy || changed} onClick={() => run('built-in', () => brandingApi.keepSlides(projectId, brand.step, 'Built-in slides'))}>{spin('built-in', <Plus className="h-4 w-4" />)}Start from the built-in slides</button>
        </div>
        <p className="mt-2 text-xs text-gray-500">{changed ? 'Save your colors first: new slides are made with them.' : 'Without a template, slides use the built-in designs in your colors. Change a downloaded one in PowerPoint and bring it back in.'}</p>
      </Section>

      <BrandingFromLink projectId={projectId} brand={brand} onDone={onState} />

      <Section title="Pictures" about="For slides: headshots, photos, or a picture behind everything.">
        <ul className="mb-3 flex flex-wrap gap-3">
          {Object.entries(brand.settings.pictures ?? {}).map(([n, p]) => (
            <li key={n} className="group relative w-36"><img src={url(p)} alt={n} className="h-20 w-full rounded border border-gray-200 object-cover" /><span className="block truncate text-xs text-gray-600">{n}</span>
              <button type="button" aria-label={`Remove ${n}`} disabled={!!busy} onClick={() => remove(fileName(p))} className="absolute right-1 top-1 rounded bg-white/90 p-1 text-gray-500 hover:text-red-700">{spin(fileName(p), <Trash2 className="h-3.5 w-3.5" />)}</button></li>
          ))}
        </ul>
        <FilePicker kind="picture" label="Picture file" onPick={(f) => add('picture', f)} disabled={!!busy}>{spin('picture', <Upload className="h-4 w-4" />)}Add a picture</FilePicker>
      </Section>

      <div className="grid items-start gap-5 lg:grid-cols-2">
        <UsedBy projectId={projectId} brand={brand} state={state} onDone={onState} />
        <SharedFolder projectId={projectId} brand={brand} onDone={onState} />
      </div>
      {drafting && <DraftSlides projectId={projectId} brand={brand} look={look} logo={logo} pictures={pictures} onClose={() => setDrafting(false)} onKept={(s) => { onState(s); notify.success('The slides are in your branding.'); }} />}
    </>
  );
}

/** One look for everything the project sends and shows. */
export function BrandingPage() {
  const { currentProject, loadProject } = useProjectStore();
  const queryClient = useQueryClient();
  const projectId = currentProject?.id ?? '';
  const [making, setMaking] = useState(false);
  const [which, setWhich] = useState('');
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['branding', projectId, currentProject?.updated_at], queryFn: () => brandingApi.get(projectId), enabled: !!projectId, placeholderData: (before) => before });
  if (!currentProject) return null;
  const onState = (s: BrandingState) => {
    queryClient.setQueryData(['branding', projectId, currentProject.updated_at], s);
    void loadProject(projectId);
  };
  const make = async () => {
    setMaking(true);
    try { onState(await brandingApi.make(projectId, { accent_color: MAIN })); } catch (e) { notify.error(said(e).message); } finally { setMaking(false); }
  };
  const brand = data?.brandings.find((b) => b.step === which) ?? data?.brandings[0];
  return (
    <div className="flex h-full flex-col bg-gray-50">
      <PageHeader title="Branding" about="Your colors, logo, font and templates, set once for every email, page, chart and slide.">
        {data && data.brandings.length > 1 && <select aria-label="Branding" value={brand?.step} onChange={(e) => setWhich(e.target.value)} className="rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm">{data.brandings.map((b) => <option key={b.step} value={b.step}>{b.settings.company_name || b.key}</option>)}</select>}
      </PageHeader>
      <div className="flex-1 overflow-y-auto px-8 pb-8">
        <div className="max-w-5xl space-y-5">
          {isLoading && <p className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" />Loading…</p>}
          {error && !data && <p role="alert" className="text-sm text-gray-700">The branding couldn't be read. <button type="button" className="text-primary underline" onClick={() => refetch()}>Try again</button></p>}
          {data && !brand && (
            <>
              <div className="rounded-lg border border-dashed border-gray-300 bg-white px-6 py-12 text-center">
                <Palette className="mx-auto h-8 w-8 text-gray-400" />
                <h3 className="mt-3 text-base font-semibold text-gray-900">No branding yet</h3>
                <p className="mx-auto mb-4 mt-1 max-w-md text-sm text-gray-600">Pick a color and add your logo. Emails, pages, reports and the files your agents make can then all look like you.</p>
                <button type="button" className={primary} disabled={making} onClick={make}>{making && <Loader2 className="h-4 w-4 animate-spin" />}{making ? 'Setting it up…' : 'Set up branding'}</button>
                {!data.ready && <p className="mt-3 text-xs text-gray-500">This project's component library is updated to {data.needs} first.</p>}
              </div>
              <MyBrandings projectId={projectId} state={data} onDone={onState} />
              <SharedFolder projectId={projectId} onDone={onState} />
            </>
          )}
          {data && brand && <Editor key={brand.step} projectId={projectId} brand={brand} state={data} onState={onState} />}
        </div>
      </div>
    </div>
  );
}
