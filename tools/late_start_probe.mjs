// LATE START PROBE — a beatmix whose incoming record starts late, on purpose.
//
// The seam places B a lead-in ahead of its downbeat and calls play(); the take
// then measures B and pulls or seeks it onto the grid while it is still
// unheard. What this probe does is take that window away: the instant fire()
// returns, the main thread is blocked for BLOCK ms (a room compiling, the
// commit's re-render, a GC) — the very stall a listener's machine throws at
// the worst moment. B's play() answers late, B rolls late, and by the time
// the take can look, B may be whole beats behind its bar.
//
// Measured on the AUDIBLE seam, from fresh reads (a timer task of its own,
// both playheads read first):
//   bar-true    A's beats since its bar line minus B's since its entry (B's
//               beat folded into A's octave) — NOT wrapped, so a B latched a
//               beat off its downbeat reads 1.0, not 0. Taken at f 0.3.
//   the pull    the take's tempo lean, once it has latched (a pull left
//               standing is B detuned for the rest of the blend)
//   the rate    B's rate against the blend's, from f 0.6: inside the servo's
//               cap (1.5 %) — the lock is held, not chased
//   the start   wall ms from fire() to B's playhead first moving
// It computes everything itself (no page helper), so it runs against an
// engine that predates the bar-true take.
//
//   python3 tools/make_mix_fixture.py /tmp/mb8-mix && cp docs/three.min.js /tmp/mb8-mix/
//   FAST=1 node tools/late_start_probe.mjs /tmp/mb8-mix [blocks, e.g. 250,450,950]
//
//   FAST=1   stub the WebGL draw (a stand-in for a real GPU)
// The fixture's index.html is replaced by the working tree's.
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync, copyFileSync } from 'fs';
import { join, extname, dirname } from 'path';
import { fileURLToPath } from 'url';

const DIR = process.argv[2] || '/tmp/mb8-mix';
const BLOCKS = (process.argv[3] || '250,450,950').split(',').map(Number);
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
copyFileSync(join(ROOT, 'docs', 'index.html'), join(DIR, 'index.html'));
const MIME = { '.html': 'text/html', '.json': 'application/json', '.js': 'text/javascript', '.png': 'image/png', '.mp3': 'audio/wav' };
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = join(DIR, p === '/' ? 'index.html' : p.slice(1));
  if (!existsSync(f) || statSync(f).isDirectory()){ res.writeHead(404); res.end(); return; }
  const data = readFileSync(f);
  const headers = { 'Content-Type': MIME[extname(f)] || 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  const range = req.headers.range && req.headers.range.match(/bytes=(\d+)-(\d*)/);
  if (range){
    const s0 = +range[1], e = range[2] ? +range[2] : data.length - 1;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${s0}-${e}/${data.length}`, 'Content-Length': e - s0 + 1 });
    res.end(data.subarray(s0, e + 1));
  } else { res.writeHead(200, { ...headers, 'Content-Length': data.length }); res.end(data); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({
  executablePath: process.env.MB8_CHROME || '/opt/pw-browsers/chromium',
  args: ['--autoplay-policy=no-user-gesture-required',
    '--host-resolver-rules=MAP fonts.googleapis.com 127.0.0.1, MAP fonts.gstatic.com 127.0.0.1, MAP cdnjs.cloudflare.com 127.0.0.1'],
});
let pass = 0, fail = 0;
const R = (name, ok, detail) => { if (ok) pass++; else fail++; console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail ? '  · ' + detail : '')); };

for (const BLOCK of BLOCKS){
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', e => console.log('  [pageerror]', e.message.split('\n')[0]));
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 20000 });
  if (process.env.FAST) await page.evaluate(() => { renderer.render = () => {}; });
  await page.evaluate(block => {
    const byTitle = new Map(allTracks().map(t => [t.title, t]));
    player.tracks = ['alpha', 'beta', 'gamma'].map(n => byTitle.get(n)).filter(Boolean);
    player.cur = -1; player._bag = [];
    MIXER.setOn(true);
    const L = window.__late = { rows: [], firedAt: 0, rolledMs: null, waits: 0, parkedFrom: null };
    // the stall: straight after fire() returns, the main thread is held for BLOCK ms
    const fire = MIXER.fire.bind(MIXER);
    MIXER.fire = function (now){
      const nd = AE.decks[1 - AE.active], b0 = nd.a.currentTime;
      L.firedAt = performance.now(); L.parkedMs = L.parkedFrom != null ? Math.round(L.firedAt - L.parkedFrom) : null;
      fire(now);
      if (this.phase !== 'running') return;
      L.plan = { bpmA: this.plan.bpmA, bpmB: this.plan.bpmB, startA: this.plan.startA, startB: this.plan.startB };
      nd.a.addEventListener('waiting', () => { if (MIXER.phase === 'running') L.waits++; });
      const t0 = performance.now(); while (performance.now() - t0 < block){}
      // B's first motion, timed from fire
      const iv = setInterval(() => { if (nd.a.currentTime !== b0 && !nd.a.paused){ L.rolledMs = Math.round(performance.now() - L.firedAt); clearInterval(iv); } }, 2);
      // fresh reads, every 20 ms, for the whole seam
      const fold = r => { while (r < 0.7071) r *= 2; while (r >= 1.4142) r /= 2; return r; };
      const p = L.plan, rB0 = fold(p.bpmA / p.bpmB), spbA = 60 / p.bpmA, spbB = 60 * rB0 / p.bpmA;
      const od = this.outDeck;
      const s = setInterval(() => {
        if (MIXER.phase !== 'running'){ clearInterval(s); return; }
        const tB = nd.a.currentTime, tA = od.a.currentTime;
        const f = MIXER.audioT0 != null ? (AE.ctx.currentTime - MIXER.audioT0) / MIXER.overlap : 0;
        L.rows.push({ f, bar: (tA - p.startA) / spbA - (tB - p.startB) / spbB, rate: nd.a.playbackRate / rB0, pull: MIXER._pull || 0, latched: !!MIXER._latched });
      }, 20);
    };
    // when B was parked: the deck goes quiet (paused, warmed) once the seam is armed
    const park = setInterval(() => {
      const nd = AE.decks && AE.decks[1 - AE.active];
      if (MIXER.phase === 'armed' && nd && nd.a.paused && nd._warmed && nd.a.readyState >= 1 && L.parkedFrom == null) L.parkedFrom = performance.now();
      if (MIXER.phase === 'running') clearInterval(park);
    }, 100);
    player.playIndex(0);
  }, BLOCK);
  await page.waitForFunction('MIXER.phase === "running"', null, { timeout: 60000 });
  await page.waitForFunction('(window.__mixCompleted || 0) >= 1', null, { timeout: 30000 });
  const L = await page.evaluate(() => ({ ...window.__late, woken: window.__mixWoken || 0 }));
  await page.close();
  const at3 = L.rows.find(r => r.f >= 0.3), tail = L.rows.filter(r => r.f >= 0.6);
  const latched = L.rows.filter(r => r.latched);
  const pullLeft = latched.length ? Math.max(...latched.map(r => Math.abs(r.pull))) : NaN;
  const rateDev = tail.length ? Math.max(...tail.map(r => Math.abs(r.rate - 1))) : NaN;
  const pts = [0.05, 0.1, 0.2, 0.3, 0.5, 0.8].map(x => { const r = L.rows.find(q => q.f >= x); return r ? `${x}:${r.bar.toFixed(3)}` : `${x}:-`; }).join(' ');
  console.log(`block ${BLOCK} ms · B parked ${L.parkedMs == null ? '?' : (L.parkedMs / 1000).toFixed(1) + ' s'}${L.woken ? ', woken' : ''} · B rolled ${L.rolledMs} ms after fire · 'waiting' on B mid-seam ${L.waits}`);
  console.log(`  bar-true error (beats) by f: ${pts}`);
  R(`block ${BLOCK}: B on its own bar at f 0.3 (under 0.03 beats)`, at3 && Math.abs(at3.bar) < 0.03, at3 ? `${at3.bar.toFixed(3)} beats` : 'no read');
  R(`block ${BLOCK}: no pull after the latch, B inside the servo's cap from f 0.6`, latched.length > 0 && pullLeft === 0 && rateDev <= 0.015,
    `pull ${isFinite(pullLeft) ? (pullLeft * 100).toFixed(2) : '-'} % · rate ${isFinite(rateDev) ? (rateDev * 100).toFixed(2) : '-'} % off`);
}
await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
