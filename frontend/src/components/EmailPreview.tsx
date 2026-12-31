import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Loader2, Mail, Monitor, Send, Smartphone } from 'lucide-react';
import { emailsApi } from '@/services/api';
import { friendlyError } from '@/lib/friendlyError';
import { keepTestAddress, lastTestAddress, withoutLinks } from '@/lib/emailPreview';

const WIDTH = { computer: 680, phone: 375 };

/** The email a step will send, as it is being set up, and a button to get a real one. */
export function EmailPreview({ projectId, settings, rows, title, height = 520 }: {
  projectId: string;
  settings: Record<string, any>;
  /** What the step reads, when that was made before. Without it the message is made up. */
  rows?: Record<string, any>[];
  title?: string;
  height?: number;
}) {
  const [on, setOn] = useState<keyof typeof WIDTH>('computer');
  const [to, setTo] = useState(lastTestAddress);
  const asked = JSON.stringify({ settings, rows, title });
  const [settled, setSettled] = useState(asked);
  useEffect(() => { const t = setTimeout(() => setSettled(asked), 300); return () => clearTimeout(t); }, [asked]);
  const { data, isError, error } = useQuery({ queryKey: ['email-preview', projectId, settled], queryFn: () => emailsApi.preview(projectId, JSON.parse(settled)), placeholderData: keepPreviousData, retry: false, staleTime: 60_000 });
  const problem = data?.error ?? (isError ? friendlyError((error as any)?.response?.data?.detail ?? (error as Error).message).summary : null);
  const [last, setLast] = useState<{ subject: string; html: string | null; text: string } | null>(null);
  useEffect(() => { if (data && !data.error) setLast({ subject: data.subject ?? '', html: data.html ?? null, text: data.text ?? '' }); }, [data]);

  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    if (!box.current) return;
    const measure = () => setRoom(box.current?.clientWidth ?? 0);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    watch.observe(box.current);
    return () => watch.disconnect();
  }, []);
  const scale = room ? Math.min(1, room / WIDTH[on]) : 1;

  const logo = String(settings.logo_url ?? '').trim();
  const [broken, setBroken] = useState('');
  useEffect(() => {
    if (!/^https?:\/\/\S+\.\S+/.test(settings.logo_url ?? '')) return;
    const t = setTimeout(() => { const i = new Image(); i.onload = () => setBroken(''); i.onerror = () => setBroken(logo); i.src = logo; }, 600);
    return () => clearTimeout(t);
  }, [logo, settings.logo_url]);
  const aboutLogo = !logo ? null : !/^https?:\/\//.test(logo) ? 'The logo has to be a web address that starts with https://.' : broken === logo ? 'There is no picture at the logo’s address.'
    : /\.svg(\?|$)/i.test(logo) ? 'Gmail and Outlook don’t show SVG pictures. Use a PNG for the logo.' : null;

  const test = useMutation({
    mutationFn: () => emailsApi.test(projectId, { ...JSON.parse(asked), to: to.trim() }),
    onSuccess: (r) => { if (r.ok) keepTestAddress(to.trim()); },
  });
  const { reset } = test;
  useEffect(() => { reset(); }, [asked, to, reset]);
  const cannot = !settings.resource_key && !settings.host && !settings.host_env_var ? 'Choose an email connection first.' : !settings.sender && !settings.sender_env_var ? 'Fill in From first.' : null;
  const answer = test.data ?? (test.error ? { ok: false, message: friendlyError((test.error as any)?.response?.data?.detail ?? (test.error as Error).message).summary } : null);

  return (
    <section aria-label="Email preview" className="overflow-hidden rounded-lg border border-gray-200 bg-white">
      <div className="flex items-center gap-2 border-b border-gray-200 px-3 py-2">
        <Mail className="h-4 w-4 flex-shrink-0 text-gray-400" />
        <p className="min-w-0 flex-1 truncate text-sm font-medium text-gray-900" title={last?.subject}>{last?.subject || 'Your email'}</p>
        {([['computer', Monitor, 'On a computer'], ['phone', Smartphone, 'On a phone']] as const).map(([k, Icon, words]) => (
          <button key={k} type="button" aria-label={words} title={words} aria-pressed={on === k} onClick={() => setOn(k)} className={`rounded p-1 ${on === k ? 'bg-primary/10 text-primary' : 'text-gray-400 hover:text-gray-600'}`}><Icon className="h-4 w-4" /></button>
        ))}
      </div>
      <div ref={box} className="flex justify-center overflow-hidden bg-gray-50" style={{ height }}>
        {last?.html ? (
          <div style={{ width: WIDTH[on] * scale, height }}>
            <iframe title="The email" sandbox="" srcDoc={withoutLinks(last.html)} style={{ width: WIDTH[on], height: height / scale, transform: `scale(${scale})`, transformOrigin: '0 0', border: 0 }} />
          </div>
        ) : last ? <pre className="w-full overflow-auto whitespace-pre-wrap p-4 font-sans text-sm text-gray-800">{last.text}</pre> : <Loader2 aria-label="Drawing the email" className="mt-16 h-5 w-5 animate-spin text-gray-400" />}
      </div>
      <div className="space-y-2 border-t border-gray-200 p-3 text-xs">
        {problem && <p role="alert" className="text-red-700">{problem}</p>}
        {aboutLogo && <p role="alert" className="text-amber-800">{aboutLogo}</p>}
        <p className="text-gray-500">{rows?.length ? 'This is what the step read last time.' : 'The words are made up. The real ones are written each time it runs.'}</p>
        <form onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (!cannot && to.trim() && !test.isPending) test.mutate(); }} className="flex gap-2">
          <input type="email" multiple aria-label="Send a test to" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" className="min-w-0 flex-1 rounded-md border border-gray-300 px-2.5 py-1.5 text-sm" />
          <button type="submit" disabled={!!cannot || !to.trim() || !!problem || test.isPending} className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">
            {test.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Send me a test
          </button>
        </form>
        {answer ? <p role="status" className={answer.ok ? 'text-green-700' : 'text-red-700'}>{answer.message}{answer.ok && settings.include_run_link ? ' The link to the run is only in real ones.' : ''}</p> : cannot && <p className="text-gray-500">{cannot}</p>}
      </div>
    </section>
  );
}
