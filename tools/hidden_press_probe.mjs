/* HIDDEN PRESS PROBE — does a locked iPhone with the booth open hold nothing?
 *
 * On the element-direct path (an iPhone) the open booth presses the record on
 * air into the song tape: a whole-song fetch and decode, then 19 MB of tape.
 * The page used to press every new record the same way when the track changed
 * behind the lock, which is memory iOS kills the tab over. This plays the real
 * catalog (the media host is answered from docs/audio) on an iPhone 13 with an
 * iOS 18 user agent and no navigator.deviceMemory (Safari reports none, so the
 * phone's 24 kHz pressing runs), opens the booth, hides the page and lets the
 * record run out behind the "lock", then shows it again:
 *
 *   H0  the bench is the phone's path: element-direct, the record pressed at the low rate
 *   H1  no decodeAudioData begins while hidden (one begun before the hide may finish)
 *   H2  no 'tape' is posted while hidden, but from a decode already running at the hide
 *   H3  after the hidden advance nothing is pressed and no press retry is armed
 *   H4  the hide clears the painted tiles and keeps the pressed tape
 *   H5  the show presses the new record: songReady() within 15 s
 *   H6  a 1.5 s peek (the notification shade) keeps the tape, with no decode
 *
 * A HIDDEN PAGE HAS NO FRAMES. Chromium keeps running rAF for a page the probe
 * only says is hidden, so rAF is held while hidden — a frame already queued at
 * the hide included — and released on show. Every waitForFunction names its
 * polling interval: Playwright's default polls on rAF and would hang on a held
 * page. The renderer's RssAnon is read from /proc while it runs (Linux): its
 * peaks as sampled, and what is HELD at two points (before the hide, and after
 * the hidden advance) read after a forced GC — without it the garbage of the
 * foreground decodes swings the figure by hundreds of MB between runs.
 *
 *   node tools/hidden_press_probe.mjs                  the page in docs/
 *   node tools/hidden_press_probe.mjs --html OLD.html  another index.html (a before picture), the same catalog
 */
import { chromium, devices } from 'playwright';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync, readdirSync } from 'fs';
import { join, extname, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DOCS = join(ROOT, 'docs');
const ai = process.argv.indexOf('--html');
const HTML = ai > 0 ? process.argv[ai + 1] : join(DOCS, 'index.html');
const IOS18 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.png': 'image/png', '.mp3': 'audio/mpeg' };

// a file with ranges honoured: the element streams by range, the pressing fetches it whole
function send(req, res, f, extra){
  const data = readFileSync(f);
  const h = { 'Content-Type': MIME[extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'Accept-Ranges': 'bytes', ...(extra || {}) };
  const m = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
  if (m){
    const a = +m[1], b = m[2] ? +m[2] : data.length - 1;
    res.writeHead(206, { ...h, 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Content-Length': b - a + 1 });
    res.end(data.subarray(a, b + 1));
  } else { res.writeHead(200, { ...h, 'Content-Length': data.length }); res.end(data); }
}
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = (p === '/' || p === '/index.html') ? HTML : join(DOCS, p.slice(1));
  if (!existsSync(f) || statSync(f).isDirectory()){ res.writeHead(404); res.end(); return; }
  send(req, res, f);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
// the catalog's media host, answered from docs/audio on a second local origin (CORS like the real host)
const media = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = join(DOCS, p.slice(1));
  if (!p.startsWith('/audio/') || !existsSync(f) || statSync(f).isDirectory()){ res.writeHead(404); res.end(); return; }
  send(req, res, f, { 'Access-Control-Allow-Origin': '*' });
});
await new Promise(r => media.listen(0, '127.0.0.1', r));
const mediaOrigin = `http://127.0.0.1:${media.address().port}`;

let pass = 0, fail = 0;
const R = (name, ok, detail) => {
  if (ok) pass++; else fail++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail ? ' — ' + detail : ''));
};

/* ---- the renderer's anonymous memory, sampled from /proc. The browser is
   this process's child; its renderers are descendants with --type=renderer
   (the page's is by far the largest, so the largest is read). */
function renderers(){
  const kids = new Map();
  for (const d of readdirSync('/proc')){
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = +st.slice(st.lastIndexOf(')') + 2).split(' ')[1];
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(+d);
    } catch (e){}
  }
  const out = [], q = [process.pid];
  while (q.length){
    const p = q.shift();
    for (const c of kids.get(p) || []){
      q.push(c);
      try { if (readFileSync(`/proc/${c}/cmdline`, 'utf8').includes('--type=renderer')) out.push(c); } catch (e){}
    }
  }
  return out;
}
const rssAnon = pid => { try { const m = /RssAnon:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8')); return m ? +m[1] / 1024 : 0; } catch (e){ return 0; } };
const mem = { phase: 'pre', peak: {}, last: 0, series: [] };
let memT = null;
function memStart(){
  memT = setInterval(() => {
    const v = Math.max(0, ...renderers().map(rssAnon));
    mem.last = v; mem.series.push([mem.phase, v]);
    mem.peak[mem.phase] = Math.max(mem.peak[mem.phase] || 0, v);
  }, 200);
}
const mb = v => (v || 0).toFixed(1) + ' MB';
// what the renderer holds: garbage collected, then the median of three reads
async function heldMem(cdp){
  try { await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('HeapProfiler.collectGarbage'); } catch (e){}
  await new Promise(r => setTimeout(r, 800));
  const v = [];
  for (let i = 0; i < 3; i++){ v.push(Math.max(0, ...renderers().map(rssAnon))); await new Promise(r => setTimeout(r, 150)); }
  return v.sort((a, b) => a - b)[1];
}

const load0 = readFileSync('/proc/loadavg', 'utf8').split(' ').slice(0, 3).join(' ');
const browser = await chromium.launch({ executablePath: process.env.MB8_CHROME || '/opt/pw-browsers/chromium',
  args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ ...devices['iPhone 13'], userAgent: IOS18, serviceWorkers: 'block' });
await ctx.addInitScript(([mediaOrigin]) => {
  try { localStorage.setItem('mb8_lang', 'en'); } catch (e){}
  // Safari reports no deviceMemory: the phone's low-rate pressing is the path under test
  try { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get(){ return undefined; }, configurable: true }); } catch (e){}
  // the catalog's media host, pointed at the local copy
  const f0 = window.fetch.bind(window);
  window.fetch = (u, o) => {
    if (typeof u === 'string' && /catalog\.json/.test(u)) return f0(u, o).then(r => r.json()).then(j => {
      if (j && typeof j.base === 'string') j.base = j.base.replace(/^https:\/\/media\.aethrakairos\.com/, mediaOrigin);
      return new Response(JSON.stringify(j), { headers: { 'Content-Type': 'application/json' } });
    });
    return f0(u, o);
  };
  // ---- hidden, as the page sees it; rAF held while hidden (a frame queued at the hide included)
  let hid = false;
  Object.defineProperty(Document.prototype, 'hidden', { get(){ return hid; }, configurable: true });
  Object.defineProperty(Document.prototype, 'visibilityState', { get(){ return hid ? 'hidden' : 'visible'; }, configurable: true });
  const rAF = window.requestAnimationFrame.bind(window), cAF = window.cancelAnimationFrame.bind(window);
  const live = new Map(), held = new Map(); let seq = 0;
  const arm = (id, cb) => live.set(id, rAF(t => { live.delete(id); if (hid) held.set(id, cb); else cb(t); }));
  window.requestAnimationFrame = cb => { const id = ++seq; arm(id, cb); return id; };
  window.cancelAnimationFrame = id => { const r = live.get(id); if (r != null){ cAF(r); live.delete(id); } held.delete(id); };
  const P = window.__probe = { decodes: [], posts: [], hideAt: 0, showAt: 0 };
  window.__mb8Hide = h => {
    hid = !!h;
    if (hid) P.hideAt = performance.now(); else P.showAt = performance.now();
    document.dispatchEvent(new Event('visibilitychange'));
    if (!hid){ const q = [...held]; held.clear(); for (const [id, cb] of q) arm(id, cb); }
  };
  // ---- every decode and every tape handed to a worklet, stamped
  const dec = BaseAudioContext.prototype.decodeAudioData;
  BaseAudioContext.prototype.decodeAudioData = function (buf, ...rest){
    const e = { t0: performance.now(), hid, bytes: buf ? buf.byteLength : 0, t1: null, frames: 0 };
    P.decodes.push(e);
    const p = dec.call(this, buf, ...rest);
    p.then(a => { e.t1 = performance.now(); e.frames = a ? a.length : 0; }, () => { e.t1 = performance.now(); });
    return p;
  };
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (m, ...rest){
    if (m && (m.op === 'tape' || m.op === 'eject')) P.posts.push({ op: m.op, t: performance.now(), hid, bytes: m.op === 'tape' ? (m.L ? m.L.byteLength : 0) + (m.R ? m.R.byteLength : 0) : 0 });
    return post.call(this, m, ...rest);
  };
}, [mediaOrigin]);
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('HeapProfiler.enable').catch(() => {});
const errs = [];
page.on('pageerror', e => errs.push(e.message.split('\n')[0]));
memStart();
console.log('hidden press probe — ' + (ai > 0 ? HTML : 'docs/index.html') + ' · load ' + load0);
await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 60000, polling: 250 });

const start = await page.evaluate(async () => {
  for (const id of ['firstRun', 'help', 'coach', 'onboard', 'library', 'console', 'playlist', 'emptyState', 'splash'])
    { const n = document.getElementById(id); if (n){ n.classList.remove('open'); n.style.display = 'none'; } }
  if (typeof firstRunClose === 'function') try { firstRunClose(); } catch (e){}
  try { director.setAuto(false); } catch (e){}
  // the bench's software GPU would starve the main thread; the room is not under test
  try { renderer.render = () => {}; } catch (e){}
  if (!player.tracks.length) return null;
  player.repeat = 'off'; player.shuffle = false;
  ensureCtx();
  if (AE.ctx.state !== 'running') await AE.ctx.resume().catch(() => {});
  player.playIndex(0);
  const t = player.tracks[0], n = player.tracks[1];
  return { a: t.title + ' (' + Math.round(t.duration) + ' s)', b: n ? n.title + ' (' + Math.round(n.duration) + ' s)' : '-' };
});
if (!start){ console.log('the catalog has no tracks'); process.exit(1); }
console.log('  on air ' + start.a + ', next ' + start.b);
await page.waitForFunction('player.playing && activeDeck() && activeDeck().a.duration > 0 && activeDeck().a.currentTime > 0.3', null, { timeout: 30000, polling: 250 });
await page.evaluate(() => BOOTH.toggle(true));
const pressed = await page.waitForFunction('VINYL.songReady()', null, { timeout: 60000, polling: 250 }).then(() => true).catch(() => false);
const path = await page.evaluate(() => ({ ios: IS_IOS, graph: AE.graphLive, can: VINYL.canSong(), mem: navigator.deviceMemory, song: window.__mb8VinylSong }));
R('H0 the phone\'s path: element-direct, the record pressed at the low rate', pressed && path.ios && !path.graph && path.can && path.mem === undefined && path.song && path.song.sr <= 24000,
  JSON.stringify(path));
if (!pressed){ await browser.close(); server.close(); media.close(); process.exit(1); }

// let the foreground settle: the pressing's and the lane detail's decodes done, tiles painted
const quiet = 'window.__probe.decodes.every(e => e.t1 != null) && DECKWAVE._tiles.size > 0';
for (let i = 0; i < 3; i++){
  await page.waitForFunction(quiet, null, { timeout: 30000, polling: 250 }).catch(() => {});
  await page.waitForTimeout(1500);
}
const before = await page.evaluate(() => ({ tiles: DECKWAVE._tiles.size, decodes: window.__probe.decodes.length, key: VINYL._song && VINYL._song.key }));
const preMem = await heldMem(cdp);

// ---- the lock: hidden, then the record runs out behind it
mem.phase = 'hidden';
const atHide = await page.evaluate(() => {
  if (VINYL._song) VINYL._song.__probe = 1;
  const queued = window.__probe.decodes.filter(e => e.t1 == null).length;
  window.__mb8Hide(true);
  return { tiles: DECKWAVE._tiles.size, state: VINYL._song && VINYL._song.state, tagged: !!(VINYL._song && VINYL._song.__probe), song: !!window.__mb8VinylSong, inflight: queued };
});
await page.waitForTimeout(1000);
const tiles1 = await page.evaluate(() => DECKWAVE._tiles.size);
R('H4 the hide clears the painted tiles and keeps the pressed tape', before.tiles > 0 && atHide.tiles === 0 && tiles1 === 0 && atHide.state === 'ready' && atHide.song,
  `tiles ${before.tiles} → ${atHide.tiles} (a second later ${tiles1}), tape ${atHide.state}`);
const cur0 = await page.evaluate(() => { const d = activeDeck(); d.a.currentTime = Math.max(0, d.a.duration - 3); return player.cur; });
const advanced = await page.waitForFunction(c => player.cur !== c && activeDeck().a.currentTime > 0.3, cur0, { timeout: 30000, polling: 250 }).then(() => true).catch(() => false);
// long enough for a 5 s retry, the stream to come in and a whole decode
let maxTiles = 0;
for (let i = 0; i < 15; i++){ await page.waitForTimeout(1000); maxTiles = Math.max(maxTiles, await page.evaluate(() => DECKWAVE._tiles.size)); }
const hidden = await page.evaluate(() => ({ cur: player.cur, song: window.__mb8VinylSong, pressT: VINYL._pressT, st: VINYL._song && { key: VINYL._song.key, state: VINYL._song.state } }));
const hiddenMem = await heldMem(cdp);
R('H3 after the hidden advance nothing is pressed and no retry is armed', advanced && hidden.song == null && hidden.pressT == null && (hidden.st == null || hidden.st.state !== 'loading'),
  `advanced ${advanced} (track ${cur0} → ${hidden.cur}), __mb8VinylSong ${JSON.stringify(hidden.song)}, _pressT ${hidden.pressT}, _song ${JSON.stringify(hidden.st)}, tiles while hidden ≤ ${maxTiles}`);

// ---- back: the show presses the record now playing
mem.phase = 'shown';
await page.evaluate(() => window.__mb8Hide(false));
const t0 = Date.now();
const ready = await page.waitForFunction('VINYL.songReady()', null, { timeout: 15000, polling: 100 }).then(() => true).catch(() => false);
const readyMs = Date.now() - t0;
const P = await page.evaluate(() => window.__probe);
const inHide = e => e >= P.hideAt && e < P.showAt;
const hidDecodes = P.decodes.filter(e => inHide(e.t0));
const inflight = P.decodes.filter(e => e.t0 < P.hideAt && (e.t1 == null || e.t1 > P.hideAt)).length;
const hidTapes = P.posts.filter(p => p.op === 'tape' && inHide(p.t));
R('H1 no decode begins while hidden', hidDecodes.length === 0,
  hidDecodes.length ? hidDecodes.map(e => (e.bytes / 1048576).toFixed(2) + ' MB in → ' + (e.frames ? (e.frames * 8 / 1048576).toFixed(1) + ' MB float' : '?')).join(', ') : `none (${inflight} in flight at the hide)`);
R('H2 no tape posted while hidden, but from a decode running at the hide', hidTapes.length <= inflight,
  hidTapes.length ? hidTapes.map(p => (p.bytes / 1048576).toFixed(1) + ' MB tape').join(', ') + ` (${inflight} in flight at the hide)` : 'none');
R('H5 the show presses the new record within 15 s', ready, readyMs + ' ms');
await page.waitForFunction('window.__probe.decodes.every(e => e.t1 != null)', null, { timeout: 30000, polling: 250 }).catch(() => {});
await page.waitForTimeout(2000);

// ---- a peek: the notification shade, 1.5 s
const peek0 = await page.evaluate(() => { if (VINYL._song) VINYL._song.__peek = 1; return { d: window.__probe.decodes.length, e: window.__probe.posts.filter(p => p.op === 'eject').length }; });
mem.phase = 'peek';
await page.evaluate(() => window.__mb8Hide(true));
await page.waitForTimeout(1500);
await page.evaluate(() => window.__mb8Hide(false));
await page.waitForTimeout(1000);
const peek1 = await page.evaluate(() => ({ d: window.__probe.decodes.length, e: window.__probe.posts.filter(p => p.op === 'eject').length, kept: !!(VINYL._song && VINYL._song.__peek), ready: VINYL.songReady() }));
R('H6 a 1.5 s peek keeps the tape, with no decode', peek1.kept && peek1.ready && peek1.d === peek0.d && peek1.e === peek0.e,
  `decodes ${peek0.d} → ${peek1.d}, ejects ${peek0.e} → ${peek1.e}, tape kept ${peek1.kept}, ready ${peek1.ready}`);

clearInterval(memT);
const load1 = readFileSync('/proc/loadavg', 'utf8').split(' ').slice(0, 3).join(' ');
console.log(`  renderer RssAnon: held before the hide ${mb(preMem)} · peak while hidden ${mb(mem.peak.hidden)} (+${mb(mem.peak.hidden - preMem)}) · held after the hidden advance ${mb(hiddenMem)} (${hiddenMem >= preMem ? '+' : ''}${mb(hiddenMem - preMem)}) · peak after the show ${mb(mem.peak.shown)} · peak in the peek ${mb(mem.peak.peek)}`);
console.log(`  decodes: ${P.decodes.length} in all (${P.decodes.map(e => (e.hid ? 'H ' : '') + (e.bytes / 1048576).toFixed(2) + ' MB').join(', ')}); tapes posted: ${P.posts.filter(p => p.op === 'tape').length}`);
if (errs.length) console.log('  page errors: ' + [...new Set(errs)].slice(0, 5).join(' | '));
console.log(`\n${pass} passed, ${fail} failed · load ${load0} → ${load1}`);
await browser.close(); server.close(); media.close();
process.exit(fail ? 1 : 0);
