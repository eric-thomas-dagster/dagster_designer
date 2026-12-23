import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { GitPullRequest, Loader2, Search, X } from 'lucide-react';
import { promotionApi, type RepoMapping } from '@/services/api';
import { GitHubSignIn } from './GitHubSignIn';

/**
 * Shown when Promote has nowhere to send the pull request yet: asks for the GitHub repo, branch and folder for
 * this code location (and a GitHub token if none is saved), saves them as the location's repo mapping, then the
 * caller opens the PR. The full GitHub integration settings stay available for editing several mappings.
 */
interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  org: string;
  location: string;
  hasToken: boolean;
  suggestedRepo?: string | null;
  /** Called after the mapping is saved; opens the pull request. */
  onSaved: () => void;
  onOpenFullSettings: () => void;
  /** What runs after saving: wording only. */
  purpose?: 'promote' | 'preview';
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function normalizeRepo(input: string): string {
  // Accept a pasted URL ("https://github.com/acme/data.git") as well as "acme/data".
  return input.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/^git@github\.com:/i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
}

export function PromoteTargetDialog({ open, onOpenChange, org, location, hasToken, suggestedRepo, onSaved, onOpenFullSettings, purpose = 'promote' }: Props) {
  const [token, setToken] = useState('');
  const [tokenSaved, setTokenSaved] = useState(hasToken);
  const [repo, setRepo] = useState('');
  const [branch, setBranch] = useState('main');
  const [folder, setFolder] = useState('');
  const [candidates, setCandidates] = useState<Array<{ path: string; reason: string }>>([]);
  const [finding, setFinding] = useState(false);
  const [findMessage, setFindMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setToken(''); setTokenSaved(hasToken); setRepo(suggestedRepo ? normalizeRepo(suggestedRepo) : '');
    setBranch('main'); setFolder(''); setCandidates([]); setFindMessage(null); setError(null); setSaving(false);
  }, [open, hasToken, suggestedRepo]);

  const ownerRepo = normalizeRepo(repo);
  const repoOk = REPO_RE.test(ownerRepo);
  const needsToken = !tokenSaved && !token.trim();
  const canSave = repoOk && !!branch.trim() && !!folder.trim() && !needsToken && !saving;

  // Save a typed token on its own first: reading the repo (to find the folder) uses the saved token.
  const ensureTokenSaved = async () => {
    if (tokenSaved || !token.trim()) return;
    const c = await promotionApi.getConfig();
    await promotionApi.saveConfig({ github_token: token.trim(), mappings: c.mappings });
    setTokenSaved(true);
    setToken('');
  };

  const findFolder = async () => {
    if (!repoOk) return;
    setFinding(true); setFindMessage(null); setError(null);
    try {
      await ensureTokenSaved();
      const r = await promotionApi.resolveDefsSubdir({ owner_repo: ownerRepo, ref: branch.trim() || 'main', location_name: location });
      const list = (r.candidates ?? []).slice(0, 4).map((c) => ({ path: c.path, reason: c.reason }));
      setCandidates(list);
      if (r.authoritative_build_dir) setFolder(r.authoritative_build_dir);
      else if (list[0]) setFolder(list[0].path);
      setFindMessage(list.length === 0 ? (r.message || 'No defs folder found. Type the folder where component YAML lives.') : null);
    } catch (e: any) {
      setError(e?.response?.data?.detail || e?.message || String(e));
    } finally {
      setFinding(false);
    }
  };

  const save = async () => {
    if (!canSave) return;
    setSaving(true); setError(null);
    try {
      const c = await promotionApi.getConfig();
      const row: RepoMapping = { org, location, owner_repo: ownerRepo, default_branch: branch.trim(), defs_subdir: folder.trim().replace(/^\/+|\/+$/g, '') };
      const others = c.mappings.filter((m) => !(m.org.toLowerCase() === org.toLowerCase() && m.location === location));
      await promotionApi.saveConfig({ github_token: tokenSaved ? '' : token.trim(), mappings: [...others, row] });
      onOpenChange(false);
      onSaved();
    } catch (e: any) {
      setError(e?.response?.data?.detail || e?.message || String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { if (!saving) onOpenChange(o); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/40" />
        <Dialog.Content className="fixed left-1/2 top-[10vh] z-[60] w-[540px] max-w-[95vw] -translate-x-1/2 rounded-lg bg-white shadow-2xl border border-gray-200 flex flex-col max-h-[85vh]">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3 flex-shrink-0">
            <Dialog.Title className="text-base font-semibold text-gray-900 flex items-center gap-2">
              <GitPullRequest className="w-4 h-4 text-primary" /> {purpose === 'promote' ? 'Where should the pull request go?' : 'Which GitHub repo is this?'}
            </Dialog.Title>
            <Dialog.Close className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label="Close"><X className="w-4 h-4" /></Dialog.Close>
          </div>
          <div className="px-5 py-4 space-y-4 overflow-auto text-sm">
            <Dialog.Description className="text-xs text-gray-600">
              Pick the GitHub repo behind <strong>{location}</strong>. You only do this once per code location;
              after that, {purpose === 'promote' ? 'Promote opens the pull request' : 'Local starts the preview'} straight away.
            </Dialog.Description>

            <div>
              <span className="text-xs font-medium text-gray-700 block mb-1">GitHub account</span>
              <GitHubSignIn
                compact
                onChange={(st) => { setTokenSaved(st.signed_in); if (st.signed_in) setToken(''); }}
                renderPasteField={() => (
                  <label className="block">
                    <input
                      type="password"
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      autoComplete="off"
                      placeholder="github_pat_…"
                      aria-label="GitHub token"
                      className="w-full px-2 py-1.5 font-mono text-[13px] border border-gray-300 rounded-md"
                    />
                    <span className="mt-1 block text-[11px] text-gray-500">
                      Give it <em>Contents</em> and <em>Pull requests</em> write access to the repo.{' '}
                      <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer" className="text-primary underline">Create one on GitHub</a>.
                      Saved on this computer only.
                    </span>
                  </label>
                )}
              />
            </div>

            <label className="block">
              <span className="text-xs font-medium text-gray-700">Repository</span>
              <input
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                placeholder="your-org/your-repo"
                className={`mt-1 w-full px-2 py-1.5 font-mono text-[13px] border rounded-md ${repo && !repoOk ? 'border-red-400' : 'border-gray-300'}`}
                autoFocus={tokenSaved}
              />
              {repo && !repoOk && <span className="mt-0.5 block text-[11px] text-red-700">Use owner/name, like acme/data-platform, or paste the repo's URL.</span>}
            </label>

            <div className="flex gap-3">
              <label className="block w-40">
                <span className="text-xs font-medium text-gray-700">Branch</span>
                <input value={branch} onChange={(e) => setBranch(e.target.value)} className="mt-1 w-full px-2 py-1.5 font-mono text-[13px] border border-gray-300 rounded-md" />
              </label>
              <label className="block flex-1">
                <span className="text-xs font-medium text-gray-700">Folder for new components</span>
                <div className="mt-1 flex gap-1.5">
                  <input
                    value={folder}
                    onChange={(e) => setFolder(e.target.value)}
                    placeholder="src/my_project/defs"
                    className="flex-1 min-w-0 px-2 py-1.5 font-mono text-[13px] border border-gray-300 rounded-md"
                  />
                  <button
                    type="button"
                    onClick={findFolder}
                    disabled={!repoOk || finding || needsToken}
                    title={needsToken ? 'Add a GitHub token first' : 'Look in the repo for the defs folder'}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50"
                  >
                    {finding ? <Loader2 className="w-3 h-3 animate-spin" /> : <Search className="w-3 h-3" />} Find it
                  </button>
                </div>
              </label>
            </div>
            {candidates.length > 1 && (
              <div className="flex flex-wrap gap-1.5">
                {candidates.map((c) => (
                  <button
                    key={c.path}
                    type="button"
                    onClick={() => setFolder(c.path)}
                    title={c.reason}
                    className={`px-2 py-0.5 text-[11px] font-mono rounded border ${folder === c.path ? 'bg-primary text-white border-primary' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}
                  >
                    {c.path}
                  </button>
                ))}
              </div>
            )}
            {findMessage && <p className="text-[11px] text-gray-600">{findMessage}</p>}
            {error && <div className="rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700">{error}</div>}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-gray-200 px-5 py-3 flex-shrink-0">
            <button type="button" onClick={() => { onOpenChange(false); onOpenFullSettings(); }} className="text-xs text-gray-600 hover:text-gray-900 underline">
              All GitHub settings…
            </button>
            <div className="flex items-center gap-2">
              <Dialog.Close className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded-md" disabled={saving}>Cancel</Dialog.Close>
              <button
                type="button"
                onClick={save}
                disabled={!canSave}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium bg-primary text-white rounded-md hover:bg-accent disabled:opacity-50"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />} {purpose === 'promote' ? 'Save and open pull request' : 'Save and start preview'}
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
