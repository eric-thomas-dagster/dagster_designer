// node render.mjs <worker> <workers> : its share of the film's pictures, on a clock of its own
import fs from 'node:fs'; import { spawn } from 'node:child_process';
const [k, n, limit] = process.argv.slice(2).map(Number); const port = 9400 + k, FPS = 30, S = process.cwd();
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--mute-audio', '--hide-scrollbars', `--remote-debugging-port=${port}`, `--user-data-dir=${S}/p${k}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let tab; for (let i = 0; i < 40 && !tab; i++) { await sleep(300); try { tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {} }
const ws = new WebSocket(tab.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener('open', r)); let id = 0; const w = new Map();
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id) { const [a, b] = w.get(d.id); w.delete(d.id); d.error ? b(new Error(JSON.stringify(d.error))) : a(d.result); } });
const send = (method, params = {}) => new Promise((a, b) => { w.set(++id, [a, b]); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
await send('Page.enable'); await send('Emulation.setFocusEmulationEnabled', { enabled: true }); await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1.2, mobile: false });
await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { let T = 0, ticks = [], later = []; performance.now = () => T; window.setInterval = (f) => { ticks.push(f); return 1; }; window.setTimeout = (f, ms = 0) => { later.push([T + ms, f]); return 1; };
  const seen = new WeakMap();
  window.step = (dt) => { T += dt; const due = later.filter(([t]) => t <= T); later = later.filter(([t]) => t > T); due.forEach(([, f]) => f()); ticks.forEach((f) => f());
    for (const a of document.getAnimations()) { if (!seen.has(a)) { a.pause(); seen.set(a, 0); a.currentTime = 0; continue; } const t = seen.get(a) + dt; seen.set(a, t); if (t >= a.effect.getComputedTiming().endTime) a.finish(); else a.currentTime = t; } return T; }; })()` });
await send('Page.navigate', { url: `file://${process.env.FILM}/index.html` }); for (;;) { if (await js("document.readyState==='complete' && !!window.walkthrough")) break; await sleep(100); }
await js(`(async () => { const s = document.createElement('style'); s.textContent = '#bar button:not(#chapters button), #clock, .go { display: none !important } #bar { left: 150px; right: 150px }'; document.head.append(s); await Promise.all([...new Set(walkthrough.lines.flatMap((l) => [l, ...(l.then || [])]).map((x) => x.shot).filter(Boolean))].map((x) => { const i = new Image(); i.src = 'shots/' + x + '.webp'; return i.decode(); })); document.getElementById('sound').click(); document.getElementById('watch').click(); window.marks = []; let was = ''; window.next = async () => { const T = step(${1000 / FPS}); const t = document.getElementById('says').textContent; if (t !== was) { was = t; marks.push([marks.length, T]); } await Promise.resolve(); await Promise.resolve(); }; })()`);
// ONLY=6000-6200 makes just those again
const total = Math.ceil((await js('walkthrough.total') + 3) * FPS), only = (process.env.ONLY || '').split('-').map(Number), from = only[1] ? only[0] : Math.floor(total * k / n), to = only[1] || Math.min(Math.floor(total * (k + 1) / n), limit ? from + limit : Infinity);
await js(`(async () => { for (let i = 0; i < ${from}; i++) { await next(); if (i % 5 === 0) await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); }); } })()`);
if (k === 0) fs.writeFileSync('total.txt', `${total}`);
for (let f = from; f < to; f++) { await js('next().then(() => new Promise((r) => requestAnimationFrame(() => r())))'); const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 96, optimizeForSpeed: true }); fs.writeFileSync(`frames/${String(f).padStart(5, '0')}.jpg`, Buffer.from(r.data, 'base64')); }
if (k === n - 1) fs.writeFileSync('marks.json', JSON.stringify(await js('marks')));
console.log(k, from, to, 'of', total); ws.close(); chrome.kill();
