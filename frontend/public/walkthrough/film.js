(() => {
  const chapters = window.WALKTHROUGH, audio = window.WALKTHROUGH_AUDIO || {};
  const lines = chapters.flatMap((c, i) => c.lines.map((l) => ({ ...l, chapter: i })));
  const $ = (id) => document.getElementById(id);
  const stage = $('stage'), body = document.body;
  const inApp = window.parent !== window;
  body.classList.toggle('alone', !inApp);
  const ICON = { play: '<path d="M7 4.5v15l12-7.5z"/>', pause: '<path d="M8 5v14M16 5v14"/>', on: '<path d="M4 9.5v5h4l5 4v-13l-5 4zM16.5 9a4 4 0 010 6M19 6.5a8 8 0 010 11"/>', off: '<path d="M4 9.5v5h4l5 4v-13l-5 4zM17 9.5l5 5M22 9.5l-5 5"/>' };
  const icon = (id, name, label) => { $(id).innerHTML = `<svg viewBox="0 0 24 24">${ICON[name]}</svg>`; $(id).setAttribute('aria-label', label); };
  const ASK = 'Build an agent named review_reader for our kettle reviews. First step: list every complaint in the reviews it is handed. Second step: from those, write the three things our kettle makers should fix first. Let my own Claude do both steps, without any tools. Add it in one go, then try it once.';
  const NOTES = { 'pub-1': 'Published, Claude needs its own sign-in there, and the skill’s folder comes along', 'live-3': 'Filmed for real. The waiting is shortened', 'live-4': 'Filmed for real. The waiting is shortened' };

  // How long a line takes: as long as its recording, or about as long as a voice needs for it.
  const lasts = (l) => audio[l.id] || Math.max(2.4, l.say.split(/\s+/).length / 2.55 + 0.5);
  const GAP = 0.65;
  const starts = []; let total = 0;
  for (const l of lines) { starts.push(total); total += lasts(l) + GAP; }
  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  $('length').textContent = `${Math.round(total / 60)} minutes`;

  // Pictures come in ahead of time.
  const shots = [...new Set(lines.flatMap((l) => [l, ...(l.then || [])]).map((x) => x.shot).filter(Boolean))];
  const src = (name) => (window.WALKTHROUGH_SHOTS || {})[name] || `shots/${name}.webp`;
  shots.forEach((s) => { new Image().src = src(s); });

  let now = -1, playing = false, quiet = false, began = 0, spent = 0, stopVoice = () => {}, fired = 0, voiceDone = false;
  let cam = [720, 450, 1], hand = null;

  /** Where a spot of the 1440x900 screen is inside the frame. The picture always fills it. */
  function place() {
    const split = body.classList.contains('split'), w = split ? 900 : 1200, h = 750;
    const z = Math.max(cam[2] * (1200 / 1440), h / 900, w / 1440);
    const x = Math.min(0, Math.max(w - 1440 * z, w / 2 - cam[0] * z)), y = Math.min(0, Math.max(h - 900 * z, h / 2 - cam[1] * z));
    $('camera').style.transform = `translate(${x}px, ${y}px) scale(${z})`;
    if (hand) $('hand').style.transform = `translate(${x + hand[0] * z}px, ${y + hand[1] * z}px)`;
    $('hand').style.opacity = hand ? 1 : 0;
    return { x, y, z };
  }
  function picture(name) {
    const [on, off] = $('a').classList.contains('on') ? [$('a'), $('b')] : [$('b'), $('a')];
    if (on.dataset.name === name && on.classList.contains('on')) return;
    off.src = src(name); off.dataset.name = name;
    const swap = () => { off.classList.add('on'); on.classList.remove('on'); };
    off.decode ? off.decode().then(swap, swap) : swap();
  }
  function ring(r) {
    const e = $('ring');
    if (!r) { e.style.opacity = 0; return; }
    [e.style.left, e.style.top, e.style.width, e.style.height] = r.map((n) => `${n}px`); e.style.opacity = 1;
  }
  function apply(x) {
    if (x.shot) picture(x.shot);
    if (x.cam) cam = x.cam;
    if ('ring' in x) ring(x.ring);
    if (x.point) hand = x.point;
    const at = place();
    const on = hand, line = now;
    if (x.click && playing && on) setTimeout(() => { if (now !== line) return; const t = document.createElement('i'); t.className = 'tap'; t.style.left = `${at.x + on[0] * at.z}px`; t.style.top = `${at.y + on[1] * at.z}px`; $('frame').append(t); setTimeout(() => t.remove(), 800); }, x.point ? 1050 : 0);
    if (x.step) step(lines[now].card, x.step);
  }
  function step(card, n) {
    const e = $(card);
    e.className = `card on ${Array.from({ length: n }, (_, i) => `s${i + 1}`).join(' ')}`;
    if (card === 'live') {
      e.querySelectorAll('[data-from]').forEach((p) => p.classList.toggle('on', n >= +p.dataset.from));
      if (n !== 2) e.querySelector('.ask').textContent = n > 2 ? ASK : '';
    }
    if (card === 'week') { e.querySelectorAll('.l').forEach((p) => p.classList.toggle('on', n > 2)); e.querySelectorAll('.d').forEach((p) => p.classList.remove('on')); }
  }
  /** What moves with the words: typing the question, and the days of the week. */
  function along(l, part) {
    if (l.id === 'live-2') $('live').querySelector('.ask').textContent = ASK.slice(0, Math.ceil(ASK.length * Math.min(1, part * 1.15)));
    if (l.id === 'why-1') $('week').querySelector('.l').classList.toggle('on', part > 0.55);
    if (l.id === 'why-2') $('week').querySelectorAll('.l').forEach((p, i) => p.classList.toggle('on', part >= [0, 0.27, 0.45, 0.65, 0.78][i]));
    if (l.id === 'why-3') $('week').querySelectorAll('.d').forEach((p, i) => p.classList.toggle('on', part >= [0.5, 0.56, 0.62, 0.7, 0.82][i]));
  }

  function voice(l) {
    voiceDone = false;
    const done = () => { voiceDone = true; };
    if (quiet) return () => {};
    if (audio[l.id]) {
      const a = new Audio((window.WALKTHROUGH_SOUNDS || {})[l.id] || `audio/${l.id}.m4a`);
      a.onended = done; a.play().catch(() => { voiceDone = true; });
      return Object.assign(() => a.pause(), { hold: () => a.pause(), go: () => a.play() });
    }
    const speech = window.speechSynthesis;
    if (!speech || typeof SpeechSynthesisUtterance === 'undefined') return () => {};
    speech.cancel();
    const u = new SpeechSynthesisUtterance(l.say.replace(/\b(A\.I|M\.C\.P|V\.S)\./g, (m) => m.replace(/\./g, ' ').trim()));
    const all = speech.getVoices();
    const v = ['Evan', 'Tom', 'Alex', 'Aaron', 'Reed', 'Rocko', 'Daniel', 'Google US English', 'Microsoft Guy', 'Microsoft David'].map((n) => all.find((x) => x.name.startsWith(n) && /^en/.test(x.lang))).find(Boolean) || all.find((x) => /^en/.test(x.lang));
    if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'en-US';
    u.rate = 1; u.onend = done; u.onerror = done;
    speech.speak(u); window.__line = u; // kept, or Chrome forgets to say it is done
    return Object.assign(() => { u.onend = u.onerror = null; speech.cancel(); }, { hold: () => speech.pause(), go: () => speech.resume() });
  }

  function show(i) {
    stopVoice(); now = i; fired = 0; spent = 0; began = performance.now();
    const l = lines[i];
    body.classList.add('playing');
    body.classList.toggle('split', l.card === 'live');
    body.classList.toggle('shows-frame', !!l.shot);
    body.classList.toggle('warm', !l.shot);
    document.querySelectorAll('.card').forEach((c) => c.id !== l.card && c.classList.remove('on'));
    if (l.card) step(l.card, l.step);
    if (l.shot) { if (l.card === 'live') { cam = l.id === 'live-1' || l.id === 'live-2' ? [820, 450, 1] : [720, 740, 1.05]; hand = null; } if (!('ring' in l)) ring(null); apply(l); }
    $('says').textContent = l.say.replace(/A\.I\./g, 'AI').replace('M.C.P.', 'MCP.').replace('V.S.', 'VS').replace('Dagster Plus', 'Dagster+');
    $('note').textContent = NOTES[l.id] || ''; $('note').classList.toggle('on', !!NOTES[l.id]);
    along(l, 0);
    stopVoice = playing ? voice(l) : () => {};
    draw();
  }
  function draw() {
    const l = lines[now]; if (!l) return;
    const at = starts[now] + Math.min(spent, lasts(l));
    $('clock').textContent = `${clock(at)} / ${clock(total)}`;
    [...$('chapters').children].forEach((li, c) => {
      const mine = lines.map((x, i) => [x, i]).filter(([x]) => x.chapter === c).map(([, i]) => i);
      const from = starts[mine[0]], to = starts[mine.at(-1)] + lasts(lines[mine.at(-1)]) + GAP;
      li.querySelector('i').style.setProperty('--done', Math.max(0, Math.min(1, (at - from) / (to - from))));
      li.firstElementChild.classList.toggle('now', c === l.chapter);
      if (c === l.chapter) li.firstElementChild.setAttribute('aria-current', 'step'); else li.firstElementChild.removeAttribute('aria-current');
    });
  }
  function tick() {
    if (playing) {
      const t = performance.now(); spent += Math.min(1, (t - began) / 1000); began = t;
      const l = lines[now], long = lasts(l), then = l.then || [];
      while (fired < then.length && spent >= then[fired].at * long) apply(then[fired++]);
      along(l, spent / long);
      const over = quiet || !stopVoice.hold ? spent >= long + GAP : (voiceDone && spent >= (audio[l.id] ? long + GAP : 1.2)) || spent > long * 1.7 + 2;
      if (over) { while (fired < then.length) apply(then[fired++]); if (now + 1 < lines.length) show(now + 1); else set(false); }
      draw();
    }
  }
  setInterval(tick, 50);

  function set(on) {
    if (on && now < 0) { playing = true; show(0); }
    else if (on && now === lines.length - 1 && spent >= lasts(lines[now])) { playing = true; show(0); }
    else if (on && !playing) { playing = true; began = performance.now(); if (stopVoice.go) stopVoice.go(); else stopVoice = voice(lines[now]); }
    else if (!on && playing) { playing = false; stopVoice.hold?.(); }
    icon('play', playing ? 'pause' : 'play', playing ? 'Pause' : 'Play');
  }
  const go = (i) => { show(Math.max(0, Math.min(lines.length - 1, i))); set(playing); };
  const jump = (c) => go(lines.findIndex((l) => l.chapter === c));

  chapters.forEach((c, i) => {
    const li = document.createElement('li'), b = document.createElement('button');
    li.style.setProperty('--long', c.lines.reduce((n, l) => n + lasts(l), 0));
    b.type = 'button'; b.title = c.chapter; b.innerHTML = '<span></span><i></i>'; b.firstChild.textContent = c.chapter; b.onclick = () => jump(i);
    li.append(b); $('chapters').append(li);
  });
  const mute = () => { quiet = !quiet; stopVoice(); stopVoice = playing && !quiet ? voice(lines[now]) : () => {}; icon('sound', quiet ? 'off' : 'on', quiet ? 'Turn the voice on' : 'Turn the voice off'); };
  const leave = () => { set(false); stopVoice(); if (inApp) parent.postMessage({ walkthrough: 'close' }, location.origin); };
  $('watch').onclick = () => set(true); $('again').onclick = () => { playing = false; now = -1; set(true); };
  $('begin').onclick = () => { set(false); stopVoice(); parent.postMessage({ walkthrough: 'skill' }, location.origin); };
  $('play').onclick = () => set(!playing); $('sound').onclick = mute; $('close').onclick = leave;
  $('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());
  if (!document.fullscreenEnabled) $('full').style.display = 'none';
  icon('play', 'play', 'Play'); icon('sound', 'on', 'Turn the voice off');
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === ' ' && e.target.tagName !== 'BUTTON') { e.preventDefault(); set(!playing); }
    else if (e.key === 'ArrowRight' && now >= 0) go(now + 1);
    else if (e.key === 'ArrowLeft' && now >= 0) go(now - 1);
    else if (e.key === 'm') mute();
    else if (e.key === 'Escape' && !document.fullscreenElement) leave();
  });
  addEventListener('pagehide', () => stopVoice());
  // A browser slows down a page nobody sees, so the film waits for you.
  let waiting = false;
  document.addEventListener('visibilitychange', () => { if (document.hidden) { waiting = playing; set(false); } else if (waiting) { waiting = false; set(true); } });
  const fit = () => { stage.style.transform = `scale(${Math.min(innerWidth / 1600, innerHeight / 900)})`; };
  addEventListener('resize', fit); fit(); window.speechSynthesis?.getVoices();
  window.walkthrough = { show: go, play: set, lines, total }; // for the recording script
})();
