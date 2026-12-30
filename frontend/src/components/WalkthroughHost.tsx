import { useEffect, useRef, useState } from 'react';
import { bringSkill } from '@/lib/agentLink';
import { useProjectStore } from '@/hooks/useProject';
import { notify } from './Notifications';

let show: (open: boolean) => void = () => {};
/** Plays the film in public/walkthrough: from a skill to an agent a team can count on. */
export const startWalkthrough = () => show(true);

/** Mount once. The film is a page of its own, so nothing of it is loaded before someone wants to see it. */
export function WalkthroughHost() {
  const [open, setOpen] = useState(false);
  const film = useRef<HTMLIFrameElement>(null);
  useEffect(() => { show = setOpen; return () => { show = () => {}; }; }, []);
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    const said = (e: MessageEvent) => {
      if (e.source !== film.current?.contentWindow || !e.data?.walkthrough) return;
      setOpen(false);
      if (e.data.walkthrough !== 'skill') return;
      bringSkill();
      if (!useProjectStore.getState().currentProject) notify.info('Open a project, or make one. Your skill can go right in.');
    };
    // Before it is clicked, the keys go to this page and not to the film.
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('message', said);
    window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('message', said); window.removeEventListener('keydown', esc); before?.focus?.(); };
  }, [open]);
  if (!open) return null;
  return <iframe ref={film} src="/walkthrough/index.html" title="Walkthrough: put your skill to work" allow="autoplay; fullscreen" onLoad={() => film.current?.focus()} className="fixed inset-0 z-[200] h-full w-full border-0 bg-[#0a0911]" />;
}
