import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, ExternalLink, Loader2, Rocket, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { agentToolsApi, envVarsApi, projectsApi, type GitHubPublish, type SentKeys } from '@/services/api';
import { notify, confirmDialog } from './Notifications';
import { DagsterPlusSignIn, useDagsterPlusSession } from './DagsterPlusSignIn';
import { GitHubSignIn } from './GitHubSignIn';
import { MakeRepository, repositoryToMake } from './MakeRepository';
import { PlusReady, usePlusReady } from './PlusReady';

interface PublishServerlessDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
}

const LABEL = 'mb-1 block text-xs font-medium text-gray-700';
const FIELD = 'w-full rounded border border-gray-300 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500';

/**
 * Publish a project on this computer to Dagster+ Serverless. Through GitHub, which builds and deploys it now and at every
 * later save; or, where Dagster's own tool runs (not on Windows), straight from here. Nothing typed here is kept.
 */
export function PublishServerlessDialog({ open, onOpenChange, projectId, projectName }: PublishServerlessDialogProps) {
  const [organization, setOrganization] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [deployment, setDeployment] = useState('');
  const [name, setName] = useState('');
  const [way, setWay] = useState<'github' | 'here'>('github');
  const [github, setGithub] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [sent, setSent] = useState<GitHubPublish | null>(null);
  const [sendKeys, setSendKeys] = useState(true);
  const [toMake, setToMake] = useState<string | null>(null);

  const suggested = projectName.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  const { session } = useDagsterPlusSession();
  const { data: ways } = useQuery({ queryKey: ['publish-ways', projectId], queryFn: () => projectsApi.publishWays(projectId), enabled: open });
  // Sign-ins that are only on this computer don't go along.
  const { data: tools } = useQuery({ queryKey: ['agent-tools', projectId, 'publish'], queryFn: () => agentToolsApi.list(projectId), enabled: open });
  const staysHere = (tools?.servers ?? []).filter((s) => s.on_dagster_plus && s.on_dagster_plus !== 'kept').map((s) => s.name);
  const { data: keys, isError: keysUnknown } = useQuery({ queryKey: ['project-keys', projectId, 'publish'], queryFn: () => envVarsApi.keys(projectId), enabled: open, staleTime: 0 });
  const { data: places } = useQuery({ queryKey: ['deployments-to-publish', projectId, session?.organization], queryFn: () => agentToolsApi.deployments(projectId), enabled: open && !!session?.signed_in, staleTime: 0 });
  // Only what was listed on screen is sent.
  const filled = (keys?.keys ?? []).filter((k) => k.filled_in).map((k) => k.name);
  const empty = (keys?.keys ?? []).filter((k) => !k.filled_in).map((k) => k.name);
  const { data: progress } = useQuery({
    queryKey: ['publish-progress', projectId, sent?.commit], queryFn: () => projectsApi.publishProgress(projectId, sent!), enabled: open && !!sent,
    // A failed one can still come up on Dagster+ a little later.
    refetchInterval: (q) => (q.state.data?.state === 'done' ? false : q.state.data?.state === 'failed' ? 20000 : 6000),
  });
  useEffect(() => {
    if (open && session?.signed_in && session.organization && !organization.trim()) setOrganization(session.organization);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, session?.signed_in, session?.organization]);
  useEffect(() => { if (open && keys?.location_name) setName((n) => n || keys.location_name!); }, [open, keys?.location_name]);
  useEffect(() => { if (!open) { setSent(null); setToMake(null); setApiToken(''); setDeployment(''); } }, [open]);

  const usingSignIn = !apiToken.trim() && !!session?.signed_in && (session.organization || '').toLowerCase() === organization.trim().toLowerCase();
  // The names, when it's the organization of the sign-in. Of another one, somebody has to type it.
  const deployments = usingSignIn ? places?.deployments ?? [] : [];
  // Where it went last time, or the only one there is. Otherwise somebody has to choose.
  useEffect(() => { if (deployments.length && !deployments.includes(deployment)) setDeployment(places?.last_published ?? (deployments.length === 1 ? deployments[0] : '')); });
  const { data: found } = useQuery({
    queryKey: ['project-keys', projectId, 'there', deployment, name || suggested], queryFn: () => envVarsApi.keys(projectId, { deployment, location_name: name || suggested }),
    enabled: open && deployments.includes(deployment) && !!keys?.keys.length, staleTime: 0,
  });
  const there = usingSignIn ? found?.there ?? [] : [];
  const toSend = filled.filter((k) => !there.includes(k));
  const missing = empty.filter((k) => !there.includes(k));
  const ready = !!organization.trim() && (!!apiToken.trim() || usingSignIn) && !!deployment.trim() && (way === 'here' || github) && (!!keys || keysUnknown) && !publishing;

  const publish = async () => {
    setPublishing(true);
    setToMake(null);
    const to = { organization: organization.trim(), api_token: apiToken.trim(), deployment: deployment.trim(), location_name: name.trim() || suggested };
    try {
      if (way === 'here') {
        const r = await projectsApi.publishServerless(projectId, to);
        notify.success(`"${r.location_name}" is on Dagster+, in ${r.deployment}.`);
        if (sendKeys && filled.length) {
          const k = await envVarsApi.sendKeys(projectId, { ...to, region: session?.region || 'us' });
          if (k.still_needed.length) notify.error(`Add these keys in Dagster+: ${k.still_needed.join(', ')}.${k.problem ? ` ${k.problem}` : ''}`);
        }
        onOpenChange(false);
        return;
      }
      const go = (replace: boolean) => projectsApi.publishThroughGitHub(projectId, { ...to, region: session?.region || 'us', replace, send_keys: sendKeys && filled.length > 0 });
      try {
        setSent(await go(false));
      } catch (e: any) {
        if (e?.response?.status !== 409) throw e;
        if (await confirmDialog(`${e.response.data.detail} Is that this same project?`, { title: 'That name is in use', confirmLabel: 'Replace it', destructive: true })) setSent(await go(true));
      }
    } catch (e: any) {
      const page = repositoryToMake(e);
      if (page) setToMake(page);
      else notify.problem(e, { title: "It wasn't published" });
    } finally {
      setPublishing(false);
    }
  };

  const { stops } = usePlusReady(projectId, way, open && !sent);
  const state = progress?.state ?? 'waiting';
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[500px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4">
            <Dialog.Title className="flex items-center gap-2 text-lg font-semibold text-gray-900"><Rocket className="h-5 w-5 text-violet-600" /> Publish to Dagster+</Dialog.Title>
            <Dialog.Close asChild><button className="rounded-lg p-2 hover:bg-gray-100" aria-label="Close"><X className="h-5 w-5 text-gray-500" /></button></Dialog.Close>
          </div>

          {sent ? (
            <div className="space-y-4 overflow-y-auto p-6 text-sm text-gray-800">
              <ul className="space-y-2">
                <li className="flex items-center gap-2"><Check className="h-4 w-4 text-emerald-600" /> <a href={sent.repository} target="_blank" rel="noreferrer" className="text-primary hover:underline">Saved to GitHub</a></li>
                <li role="status" className="flex items-center gap-2">
                  {state === 'done' ? <Check className="h-4 w-4 text-emerald-600" /> : state === 'failed' ? <X className="h-4 w-4 text-red-600" /> : <Loader2 className="h-4 w-4 animate-spin text-violet-600" />}
                  {state === 'done' ? `Running on Dagster+ as "${sent.code_location}", in ${sent.deployment}` : state === 'failed' ? progress?.reason ? "Dagster+ couldn't start it" : 'The deploy failed on GitHub' : 'GitHub is building it and sending it to Dagster+. This can take a few minutes.'}
                </li>
              </ul>
              {state === 'failed' && progress?.reason && <p className="whitespace-pre-wrap break-words rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-800">{progress.reason}</p>}
              {progress && <a href={progress.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline"><ExternalLink className="h-3 w-3" /> {state === 'failed' ? 'See what went wrong' : 'Watch it on GitHub'}</a>}
              <KeysReport keys={sent.keys} />
              <p className="text-xs text-gray-500">From now on, every save to GitHub updates it. You can close this window: GitHub carries on. Turn on its schedules and triggers in Dagster+.</p>
            </div>
          ) : (
            <div className="space-y-4 overflow-y-auto p-6">
              <PlusReady projectId={projectId} way={way} onLeave={() => onOpenChange(false)} />
              {ways?.directly ? (
                <div role="radiogroup" aria-label="How to publish" className="space-y-1.5 text-sm text-gray-800">
                  <label className="flex items-start gap-2"><input type="radio" className="mt-1" checked={way === 'github'} onChange={() => setWay('github')} /><span>Through GitHub<span className="block text-xs text-gray-500">Saves it in a private repository, which updates Dagster+ at every save.</span></span></label>
                  <label className="flex items-start gap-2"><input type="radio" className="mt-1" checked={way === 'here'} onChange={() => setWay('here')} /><span>Straight from this computer<span className="block text-xs text-gray-500">No copy and no history. Good for a quick try.</span></span></label>
                </div>
              ) : (
                <p className="text-sm text-gray-700">{ways?.set_up ? 'Your project is saved to GitHub, which updates it on Dagster+.' : 'Your project is saved in a private GitHub repository, which puts it on Dagster+ now and updates it at every save.'}</p>
              )}
              {way === 'github' && (
                <div><span className={LABEL}>GitHub</span><GitHubSignIn compact onStatus={(s) => setGithub(s.signed_in)} /></div>
              )}
              <div>
                <span className={LABEL}>Dagster+</span>
                {session?.signed_in
                  ? <p className="text-sm text-gray-800">Signed in to {session.organization}</p>
                  : <DagsterPlusSignIn compact />}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label><span className={LABEL}>Deployment</span>{deployments.length ? <select className={FIELD} value={deployment} onChange={(e) => setDeployment(e.target.value)}>{!deployment && <option value="">Choose one…</option>}{deployments.map((d) => <option key={d}>{d}</option>)}</select> : <input className={FIELD} value={deployment} onChange={(e) => setDeployment(e.target.value)} />}</label>
                <label><span className={LABEL}>Name on Dagster+</span><input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} placeholder={suggested} /></label>
              </div>
              <details className="text-xs text-gray-600">
                <summary className="cursor-pointer">Use another organization</summary>
                <div className="mt-2 grid grid-cols-2 gap-3">
                  <label><span className={LABEL}>Organization</span><input className={FIELD} value={organization} onChange={(e) => setOrganization(e.target.value)} placeholder="your-org" /></label>
                  <label><span className={LABEL}>Its API token</span><input type="password" className={FIELD} value={apiToken} onChange={(e) => setApiToken(e.target.value)} placeholder="Not kept" /></label>
                </div>
              </details>
              {!keys && <p className="text-xs text-gray-500">{keysUnknown ? "Couldn't look up which keys it uses, so none are sent." : 'Looking up which keys it uses…'}</p>}
              {there.length > 0 && <p className="flex items-start gap-2 text-xs text-gray-700"><Check className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-emerald-600" /><span className="min-w-0 break-words">Already on Dagster+, and used as they are: {there.join(', ')}</span></p>}
              {toSend.length > 0 && (
                <label className="flex items-start gap-2 text-sm text-gray-800">
                  <input type="checkbox" className="mt-1" checked={sendKeys} onChange={(e) => setSendKeys(e.target.checked)} />
                  <span>Send its keys to Dagster+ too<span className="block break-words text-xs text-gray-500">{toSend.join(', ')}. Only this project can use them.</span></span>
                </label>
              )}
              {missing.length > 0 && <p className="text-xs text-amber-800">{found?.there ? 'Neither on this computer nor on Dagster+' : 'Not filled in on this computer'}: {missing.join(', ')}</p>}
              {way === 'github' && !ways?.set_up && <p className="text-xs text-gray-500">This also gives the repository a Dagster+ token, kept as a GitHub secret, so that it may deploy. Your own keys and passwords never go to GitHub.</p>}
              {way === 'github' && toMake && <MakeRepository url={toMake} then="Publish" />}
              {staysHere.length > 0 && <p className="rounded border border-gray-200 bg-gray-50 p-2 text-xs text-gray-700">Agents can't use {staysHere.join(', ')} once published: signed in on this computer only. To change that, open Connections and choose “Use it on Dagster+”.</p>}
            </div>
          )}

          <div className="flex flex-shrink-0 items-center justify-end gap-2 border-t border-gray-200 px-6 py-3">
            <button onClick={() => onOpenChange(false)} className="rounded px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100">{sent ? 'Close' : 'Cancel'}</button>
            {!sent && (
              <button onClick={() => void publish()} disabled={!ready} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded bg-violet-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50">
                {publishing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Rocket className="h-3.5 w-3.5" />}{publishing ? 'Publishing…' : stops ? 'Publish anyway' : 'Publish'}
              </button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function KeysReport({ keys }: { keys: SentKeys }) {
  return (
    <>
      {keys.sent.length > 0 && <p className="flex items-center gap-2"><Check className="h-4 w-4 flex-shrink-0 text-emerald-600" /> <span className="min-w-0 break-words">Keys sent: {keys.sent.join(', ')}</span></p>}
      {keys.kept.length > 0 && <p className="break-words text-xs text-gray-600">Already on Dagster+, left as they were: {keys.kept.join(', ')}</p>}
      {keys.still_needed.length > 0 && (
        <p className="break-words rounded border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">It still needs these. Add them in Dagster+, or here under Connections, Saved keys: <b>{keys.still_needed.join(', ')}</b>{keys.problem && <span className="mt-1 block">{keys.problem}</span>}</p>
      )}
    </>
  );
}
