import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play, SkipBack, SkipForward, Volume2, VolumeX, X } from 'lucide-react';
import { emitMenuAction } from '@/services/tauri';
import { TOUR_STEPS, dwellMs, pickVoiceName } from '@/lib/tour';

let listeners = new Set<(open: boolean) => void>();
let active = false;
export function startTour() {
  active = true;
  listeners.forEach((l) => l(true));
}
function stopTour() {
  active = false;
  listeners.forEach((l) => l(false));
}

const speech = typeof window !== 'undefined' && 'speechSynthesis' in window ? window.speechSynthesis : null;

function speak(text: string, onEnd: () => void): () => void {
  if (!speech) return () => {};
  speech.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const name = pickVoiceName(speech.getVoices());
  const voice = name ? speech.getVoices().find((v) => v.name === name) : undefined;
  if (voice) { u.voice = voice; u.lang = voice.lang; }
  u.rate = 0.97;
  u.onend = onEnd;
  u.onerror = onEnd;
  speech.speak(u);
  return () => { u.onend = null; u.onerror = null; speech.cancel(); };
}

/** Mount once. A caption card plus a macOS voice walk through TOUR_STEPS, driving the app between steps. */
export function TourHost() {
  const [open, setOpen] = useState(active);
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const stop = useRef<() => void>(() => {});

  useEffect(() => {
    const l = (o: boolean) => { setOpen(o); if (o) { setI(0); setPaused(false); } };
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);

  const exit = useCallback(() => {
    stop.current();
    emitMenuAction('tour:close-asset');
    stopTour();
  }, []);

  const go = useCallback((n: number) => {
    if (n >= TOUR_STEPS.length) { exit(); return; }
    setI(Math.max(0, n));
  }, [exit]);

  // Run one step: fire its actions, type into the Genie bar, then read it and move on by itself.
  useEffect(() => {
    if (!open) return;
    const step = TOUR_STEPS[i];
    let cancelled = false;
    const timers: number[] = [];
    (step.actions ?? []).forEach((a, k) => timers.push(window.setTimeout(() => emitMenuAction(a), k * 250)));
    if (step.typeIntoGenie) {
      timers.push(window.setTimeout(() => window.dispatchEvent(new CustomEvent('designer:tour-type', { detail: step.typeIntoGenie })), 700));
    }
    const advance = () => {
      if (cancelled || paused) return;
      timers.push(window.setTimeout(() => { if (!cancelled) go(i + 1); }, 900 + (step.pauseAfterMs ?? 0)));
    };
    if (!paused) {
      // Give the page a moment to switch before the voice starts.
      timers.push(window.setTimeout(() => {
        if (cancelled) return;
        if (muted || !speech) {
          timers.push(window.setTimeout(advance, dwellMs(step.narration)));
        } else {
          stop.current = speak(step.narration, advance);
        }
      }, 900));
    }
    return () => { cancelled = true; timers.forEach(clearTimeout); stop.current(); stop.current = () => {}; };
  }, [open, i, paused, muted, go]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); exit(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); go(i + 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); go(i - 1); }
      else if (e.key === ' ' && !(e.target as HTMLElement)?.closest?.('input,textarea,select,button')) { e.preventDefault(); setPaused((p) => !p); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, i, go, exit]);

  if (!open) return null;
  const step = TOUR_STEPS[i];
  const btn = 'p-1.5 rounded hover:bg-white/10 text-white/80 hover:text-white';
  return (
    <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[60] w-[min(42rem,92vw)] rounded-xl bg-gray-900/95 text-white shadow-2xl border border-white/10 backdrop-blur" role="dialog" aria-label="Guided tour">
      <div className="px-5 pt-4 pb-3">
        <div className="flex items-center justify-between gap-3 mb-1.5">
          <div className="text-[11px] uppercase tracking-wide text-white/50">Step {i + 1} of {TOUR_STEPS.length}</div>
          <button onClick={exit} className={btn} aria-label="End tour" title="End tour (Esc)"><X className="w-4 h-4" /></button>
        </div>
        <h3 className="text-base font-semibold mb-1">{step.title}</h3>
        <p className="text-sm text-white/85 leading-relaxed">{step.narration}</p>
      </div>
      <div className="flex items-center justify-between px-3 py-2 border-t border-white/10">
        <div className="flex items-center gap-0.5">
          {TOUR_STEPS.map((s, k) => (
            <button key={s.id} onClick={() => go(k)} aria-label={`Go to ${s.title}`} className={`h-1.5 rounded-full mx-0.5 transition-all ${k === i ? 'w-6 bg-primary' : 'w-2 bg-white/30 hover:bg-white/50'}`} />
          ))}
        </div>
        <div className="flex items-center gap-1">
          <button onClick={() => go(i - 1)} disabled={i === 0} className={`${btn} disabled:opacity-30`} aria-label="Back" title="Back (←)"><SkipBack className="w-4 h-4" /></button>
          <button onClick={() => setPaused((p) => !p)} className={btn} aria-label={paused ? 'Resume' : 'Pause'} title="Pause / resume (Space)">{paused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}</button>
          <button onClick={() => go(i + 1)} className={btn} aria-label="Next" title="Next (→)"><SkipForward className="w-4 h-4" /></button>
          <button onClick={() => setMuted((m) => !m)} className={btn} aria-label={muted ? 'Turn voice on' : 'Turn voice off'} title="Voice on / off">{muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}</button>
        </div>
      </div>
    </div>
  );
}
