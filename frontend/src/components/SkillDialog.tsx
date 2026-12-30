import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Loader2, X } from 'lucide-react';
import type { AgentStarter } from '@/lib/agentStarters';
import { agentFromSkill } from '@/lib/skill';
import { examplePath } from '@/lib/platform';
import { aiApi, claudeTasksApi, skillsApi, type Skill } from '@/services/api';
import { BackButton } from './BackButton';
import { PathPickerButton } from './PathPickerButton';

const INPUT = 'w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';
const BUTTON = 'rounded-md border border-gray-300 bg-white px-3 py-1.5 text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const SHOWN = 8;

/** Turns a skill into an agent: pick or paste it, look it over, then it opens to be set up and tried. */
export function SkillDialog({ onClose, onReady }: { onClose: () => void; onReady: (starter: AgentStarter) => void }) {
  const { data: found, isLoading } = useQuery({ queryKey: ['skills-here'], queryFn: skillsApi.list, retry: 1 });
  const { data: ai } = useQuery({ queryKey: ['ai-providers'], queryFn: () => aiApi.providers(true), staleTime: 30_000 });
  const claude = ai?.claude_code_signed_in === true;
  const { data: connectors, isLoading: asking } = useQuery({ queryKey: ['claude-connectors', ''], queryFn: () => claudeTasksApi.connectors(), enabled: claude, staleTime: 10 * 60_000, retry: false });
  const [path, setPath] = useState('');
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [skill, setSkill] = useState<Skill | null>(null);
  const [asked, setAsked] = useState(true);

  const read = async (from: string) => {
    if (!from.trim()) return;
    setReading(true); setProblem(null);
    try { setSkill(await skillsApi.read(from)); } catch (e: any) { setProblem(String(e?.response?.data?.detail ?? e?.message ?? e)); } finally { setReading(false); }
  };
  const missing = !skill ? null : !skill.name.trim() ? 'Give it a name.' : !skill.prompt.trim() ? 'Paste the instructions.' : null;

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[720px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4">
            <Dialog.Title className="text-lg font-semibold text-gray-900">Bring over a skill</Dialog.Title>
            <Dialog.Close aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 text-sm text-gray-700">
            {!skill ? (
              <div className="space-y-6">
                {isLoading && <p role="status" className="flex items-center gap-1.5 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Looking for your skills…</p>}
                {!!found?.length && (
                  <section aria-label="Found skills">
                    <h3 className="mb-2 font-semibold text-gray-900">Pick one</h3>
                    <ul className="max-h-72 divide-y divide-gray-200 overflow-y-auto rounded-lg border border-gray-200">
                      {found.map((s) => (
                        <li key={s.folder}>
                          <button type="button" disabled={reading} onClick={() => void read(s.folder)} className="group flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-gray-50">
                            <span className="min-w-0 flex-1"><span className="block font-medium text-gray-900">{s.name}</span><span className="block truncate text-xs text-gray-500" title={s.description}>{s.description}</span></span>
                            <ArrowRight className="h-4 w-4 shrink-0 text-gray-500" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                <section aria-label="From this computer">
                  <h3 className="font-semibold text-gray-900">{found?.length ? 'Or open another one' : 'Open one on this computer'}</h3>
                  <p className="mt-1">Its folder, its SKILL.md, or the .zip or .skill file it came as. In the Claude app you can download yours under Customize, Skills.</p>
                  <form className="mt-2 flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); void read(path); }}>
                    <input aria-label="Where the skill is" value={path} onChange={(e) => setPath(e.target.value)} placeholder={examplePath('skills/order-triage')} className={INPUT} />
                    <PathPickerButton mode="file" title="Choose a SKILL.md, or a .zip or .skill file" filters={[{ name: 'Skills', extensions: ['md', 'zip', 'skill'] }]} value={path} onPicked={(p) => { setPath(p); void read(p); }} />
                    <button type="submit" disabled={!path.trim() || reading} className={BUTTON}>{reading ? 'Opening…' : 'Open'}</button>
                  </form>
                  {problem && <p role="alert" className="mt-1.5 text-red-700">{problem}</p>}
                </section>
                <section aria-label="Paste one">
                  <h3 className="font-semibold text-gray-900">Or paste one</h3>
                  <button type="button" onClick={() => setSkill({ name: '', description: '', prompt: '', folder: null, files: [] })} className={`${BUTTON} mt-2`}>Paste its instructions</button>
                </section>
              </div>
            ) : (
              <div className="space-y-5">
                <BackButton to="All skills" onClick={() => setSkill(null)} />
                <label className="block font-medium text-gray-900">Name<input value={skill.name} onChange={(e) => setSkill({ ...skill, name: e.target.value })} placeholder="Order triage" className={`${INPUT} mt-1 font-normal`} /></label>
                {skill.description && <p>{skill.description}</p>}
                <label className="block font-medium text-gray-900">Instructions
                  <textarea rows={12} value={skill.prompt} onChange={(e) => setSkill({ ...skill, prompt: e.target.value })} placeholder="Paste the text of its SKILL.md" className={`${INPUT} mt-1 font-normal leading-relaxed`} />
                </label>
                {skill.files.length > 0 && (
                  <section aria-label="Files that go with it">
                    <h3 className="font-medium text-gray-900">Files that go with it</h3>
                    <p className="mt-0.5 break-words">{skill.files.slice(0, SHOWN).join(', ')}{skill.files.length > SHOWN && ` and ${skill.files.length - SHOWN} more`}</p>
                    <p className="mt-0.5 text-xs text-gray-500">{claude ? 'Claude works in the skill’s folder on this computer, so it can read them and run its scripts.' : 'Only Claude Code, Codex and Vibe can use them. Sign in to Claude Code under Settings to do so.'}</p>
                  </section>
                )}
                <fieldset>
                  <legend className="mb-1.5 font-medium text-gray-900">What does it work on?</legend>
                  <label className="flex items-start gap-2"><input type="radio" name="works-on" className="mt-0.5" checked={asked} onChange={() => setAsked(true)} /> Something you hand it each time, such as a message or a document</label>
                  <label className="mt-1.5 flex items-start gap-2"><input type="radio" name="works-on" className="mt-0.5" checked={!asked} onChange={() => setAsked(false)} /> It finds its own work, such as today’s calendar</label>
                </fieldset>
              </div>
            )}
          </div>
          {skill && (
            <div className="flex items-center justify-end gap-3 border-t border-gray-200 px-6 py-4">
              <span role="status" className="mr-auto text-xs text-gray-500">{missing ?? (asking ? 'Asking Claude what is connected to it…' : 'Next: set up what it needs, and try it. Nothing is added yet.')}</span>
              <button type="button" disabled={!!missing || !ai || asking} onClick={() => onReady(agentFromSkill({ skill, asked, claude, connectors }))}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">Continue</button>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
