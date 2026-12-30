// Drives an own, empty Chrome: node cdp.mjs script.mjs  (the script gets the helpers below)
import fs from 'node:fs';
const PORT = process.env.PORT || 9333; setTimeout(() => { console.log('TOO LONG'); process.exit(2); }, (process.env.MAX || 70) * 1000).unref();
export async function connect() {
  let tab = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === 'page');
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0; const waiting = new Map();
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.method === 'Page.javascriptDialogOpening') ws.send(JSON.stringify({ id: ++id, method: 'Page.handleJavaScriptDialog', params: { accept: true } })), waiting.set(id, [() => {}, () => {}]); if (d.id) { const w = waiting.get(d.id); waiting.delete(d.id); d.error ? w[1](new Error(JSON.stringify(d.error))) : w[0](d.result); } });
  const send = (method, params = {}) => new Promise((a, b) => { waiting.set(++id, [a, b]); ws.send(JSON.stringify({ id, method, params })); });
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 810, deviceScaleFactor: 1, mobile: false });
  const js = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'js'); return r.result.value; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const FIND = `(what, sel) => { const top = (e) => { const r = e.getBoundingClientRect(); if (r.top < 0 || r.bottom > innerHeight) return 0.5; const h = document.elementFromPoint(r.x + Math.min(r.width / 2, 170), r.y + r.height / 2); return h && (e.contains(h) || h.contains(e) && h.tagName === 'LABEL') ? 1 : 0; }; const re = what instanceof RegExp ? what : null; const all = [...document.querySelectorAll(sel || 'button,a,[role=tab],[role=menuitem],[role=button],label,summary,input,textarea,select')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.height && getComputedStyle(e).visibility !== 'hidden'; }); return all.filter((e) => [e.innerText, e.getAttribute('aria-label'), e.placeholder, e.title].some((t) => t && re.test(t.trim())) && !e.disabled).sort((a, b) => top(b) - top(a)).at(0); }`;
  const box = async (what, sel, ms = 15000) => { const end = Date.now() + ms; for (;;) { const b = await js(`(() => { const e = (${FIND})(${what}, ${JSON.stringify(sel ?? null)}); if (!e) return null; const s = e.getBoundingClientRect(); if (s.top < 60 || s.bottom > 780) e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`); if (b) return b; if (Date.now() > end) throw new Error('not on screen: ' + what); await sleep(250); } };
  const at = async (x, y) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }); };
  const click = async (what, sel, ms) => { const b = await box(what, sel, ms); await sleep(120); const c = await box(what, sel, ms); await at(c.x + Math.min(c.w / 2, 200), c.y + c.h / 2); await sleep(500); return c; };
  const type = async (text) => { await send('Input.insertText', { text }); await sleep(200); };
  const key = async (k, code = k, n = 0, modifiers = 0) => { for (const t of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: t, key: k, code, windowsVirtualKeyCode: n, modifiers }); await sleep(200); };
  const seen = async (re, ms = 20000) => { const end = Date.now() + ms; while (!(await js(`${re}.test(document.body.innerText)`))) { if (Date.now() > end) throw new Error('never seen: ' + re); await sleep(300); } };
  const shot = async (name, quality = 90) => { const r = await send('Page.captureScreenshot', { format: 'jpeg', quality }); fs.mkdirSync('shots', { recursive: true }); fs.writeFileSync(`shots/${name}.jpg`, Buffer.from(r.data, 'base64')); console.log('shot', name); };
  return { send, js, sleep, box, at, click, type, key, seen, shot, close: () => ws.close() };
}
