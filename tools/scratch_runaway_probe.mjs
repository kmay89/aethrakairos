/* SCRATCH RUNAWAY — does the record travel exactly as far as the finger?
 * The real page, the real platter worklet: a hand takes the record and is
 * dragged at a steady speed through VINYL's own move(), sample by sample on
 * the main thread's clock — exact float positions, or WHOLE PIXELS of a 36 px
 * phone jog (an unmoved pixel is no event, so a slow drag is a step, a quiet
 * spell, a step) — at 60 and 30 Hz. The worklet's reports (its lag behind the
 * live edge, stamped with its own clock) give the record's place on the tape;
 * the record's speed is a robust slope of that place against the audio
 * clock, and the travel ratio is that speed over the finger's. The old
 * engine moved the finger's frame up to the record whenever a sample was a
 * period old, and a steady drag ran 1.2–2.1× as far as the finger.
 *
 *   node tools/scratch_runaway_probe.mjs [fixture-dir]
 *
 * Each case starts with a drag back at 2× (so a forward drag has tape ahead
 * of it, never the live edge); a trial whose audio clock lost ground to the
 * wall clock (an underrun, read with getOutputTimestamp) is run again, up to
 * three tries. Also: a still finger moves the record nothing, and nothing
 * plays backwards on a forward drag. Run alone (one browser probe at a time). */
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync } from 'fs';
import { join, extname } from 'path';

const DIR = process.argv[2] || '';
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.png': 'image/png', '.mp3': 'audio/wav' };
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = join(DIR || 'docs', p === '/' ? 'index.html' : p.slice(1));
  if (!existsSync(f) || statSync(f).isDirectory()){ res.writeHead(404); res.end(); return; }
  const data = readFileSync(f);
  const headers = { 'Content-Type': MIME[extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'Accept-Ranges': 'bytes' };
  const range = req.headers.range && req.headers.range.match(/bytes=(\d+)-(\d*)/);
  if (range){
    const s0 = +range[1], e = range[2] ? +range[2] : data.length - 1;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${s0}-${e}/${data.length}`, 'Content-Length': e - s0 + 1 });
    res.end(data.subarray(s0, e + 1));
  } else { res.writeHead(200, { ...headers, 'Content-Length': data.length }); res.end(data); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium',
  args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
let pass = 0, fail = 0;
const R = (name, ok, detail) => {
  if (ok) pass++; else fail++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail ? ' — ' + detail : ''));
};
const ctx = await browser.newContext({ viewport: { width: 240, height: 180 } });
const page = await ctx.newPage();
await ctx.addInitScript(fx => { window.__fixture = fx; try { localStorage.setItem('mb8_lang', 'en'); } catch (e){} }, !!DIR);
const errs = [];
page.on('pageerror', e => errs.push(e.message.split('\n')[0]));
await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 45000 });
await page.evaluate(async () => {
  const o = document.getElementById('onboard'); if (o) o.classList.remove('open');
  if (typeof firstRunClose === 'function') try { firstRunClose(); } catch (e) {}
  if (window.__fixture){
    const byTitle = new Map(allTracks().map(t => [t.title, t]));
    player.tracks = ['alpha', 'beta'].map(n => byTitle.get(n)).filter(Boolean);
    player.cur = -1; player._bag = []; MIXER.setOn(false); player.playIndex(0);
  } else await player.synthesizeDemo();
});
const live = await page.waitForFunction(
  '!!(AE.ctx && AE.ctx.state === "running" && player.playing && activeDeck() && activeDeck().a.currentTime > 0.4)',
  null, { timeout: 30000 }).then(() => true).catch(() => false);
R('the bench is playing real music into a live graph', live);
if (!live){ await browser.close(); server.close(); process.exit(1); }
const seat = await page.waitForFunction('window.__mb8Vinyl && window.__mb8Vinyl !== "none"', null, { timeout: 10000 })
  .then(() => page.evaluate('window.__mb8Vinyl')).catch(() => 'none');
R('the platter worklet is seated', seat === 'worklet', 'seat=' + seat);
if (seat !== 'worklet'){ await browser.close(); server.close(); process.exit(1); }
/* the record repeats the way a listener sets it (repeat-one: the element's own seamless
   loop, which the player keeps in step — a bare a.loop = true is put back at the next
   track start or hand-off), and BOTH platters are listened to, so the bench never reads
   a deck nobody is touching */
await page.evaluate(() => { player.repeat = 'one'; syncLoopFlag(); if (typeof FX !== 'undefined') FX.auto = false;
  window.__rep = null;
  for (const i of [0, 1]){
    const h = VINYL.for(i), on = h._onReport.bind(h);
    h._onReport = r => { if (window.__rep && r && typeof r.lag === 'number') window.__rep.push({ at: r.at, lag: r.lag }); return on(r); };
  } });
// tape behind the record for the first case's 1.6 s drag back: a record a second in has none to give
await page.waitForFunction('activeDeck().a.currentTime > 3', null, { timeout: 15000 }).catch(() => {});

/* one case: grab, 2× back for 0.8 s, then `v`× for `sec` s at `hz`, exact or on whole pixels; the record's place from the reports */
const drag = (v, hz, px, sec) => page.evaluate(async ({ v, hz, px, sec }) => {
  const h = VINYL.for(AE.active), g = { cx: 120, cy: 120, r: 36 }, sleep = ms => new Promise(r => setTimeout(r, ms));
  VINYL.slip = true; VINYL.arm(true);
  if (!h.rolling()){ try { player.repeat = 'one'; syncLoopFlag(); await AE.decks[AE.active].a.play(); } catch (e){} await sleep(400); }
  const at = th => { let x = g.cx + g.r * Math.cos(th), y = g.cy + g.r * Math.sin(th); if (px){ x = Math.round(x); y = Math.round(y); } return [x, y]; };
  const turn = m => m / VINYL_REV_SEC * 2 * Math.PI;   // seconds of music → radians (the hand's gain is 1)
  let th = 0, [x0, y0] = at(0);
  if (!h.grab(x0, y0, g, performance.now(), 'touch', false)) return { err: 'grab refused: ' + h.why() };
  await sleep(150);
  const feed = async (speed, dur, rate, quant, rec) => {
    const t0 = performance.now(), th0 = th; let next = t0, last = '';
    while (performance.now() - t0 < dur * 1000){
      next += 1000 / rate; const w = next - performance.now(); if (w > 0) await sleep(w);
      const now = performance.now(); th = th0 + turn(speed * (now - t0) / 1000);
      const [x, y] = quant ? at(th) : [g.cx + g.r * Math.cos(th), g.cy + g.r * Math.sin(th)];
      const k = x + ',' + y; if (k === last) continue; last = k;
      h.move(x, y, g, now);
    }
  };
  await feed(-2, 0.8, 60, false);
  window.__rep = [];
  const o0 = AE.ctx.getOutputTimestamp ? AE.ctx.getOutputTimestamp() : null, w0 = performance.now(), c0 = AE.ctx.currentTime;
  await feed(v, sec, hz, px);
  const o1 = AE.ctx.getOutputTimestamp ? AE.ctx.getOutputTimestamp() : null, w1 = performance.now(), c1 = AE.ctx.currentTime;
  const rep = window.__rep; window.__rep = null;
  // the still finger: held 400 ms with no samples, then 400 ms more — the record must not move in the second
  await sleep(400); window.__rep = []; await sleep(400); const still = window.__rep; window.__rep = null;
  h.lift(); await sleep(350);
  const lost = o0 && o1 && o0.performanceTime > 0 ? ((o1.performanceTime - o0.performanceTime) / 1000 - (o1.contextTime - o0.contextTime)) : (w1 - w0) / 1000 - (c1 - c0);
  return { rep, still, lost, c0 };
}, { v, hz, px, sec });

/* the record's place on the tape, by the audio clock: the edge advances 1 s a second, the record sits `lag` behind it */
const place = r => r.at - r.lag;
const theilSen = pts => { const s = []; for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++){ const dt = pts[j][0] - pts[i][0]; if (dt > 0.2) s.push((pts[j][1] - pts[i][1]) / dt); }
  s.sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };
const cases = [[1, 60, false], [0.3, 60, false], [-1, 60, false], [1, 30, false], [0.3, 30, false], [-1, 30, false],
  [1, 60, true], [0.3, 60, true], [0.1, 60, true], [-1, 60, true], [0.3, 30, true], [0.1, 30, true]];
const ratios = [];
for (const [v, hz, px] of cases){
  const name = `${v}× at ${hz} Hz, ${px ? 'whole pixels of a 36 px jog' : 'exact positions'}`;
  let res = null, tries = 0;
  while (tries++ < 3){ res = await drag(v, hz, px, Math.abs(v) < 0.2 ? 2.4 : 1.6); if (res.err || Math.abs(res.lost) < 0.006) break; }
  if (res.err){ R(name, false, res.err); continue; }
  const pts = res.rep.filter(r => r.at - res.c0 > 0.3).map(r => [r.at, place(r)]);
  const speed = theilSen(pts), ratio = speed / v;
  let back = 0; for (let i = 1; i < pts.length; i++){ const d = (pts[i][1] - pts[i - 1][1]) * Math.sign(v); if (d < -0.0005) back -= d; }
  const sp = res.still.map(place), moved = sp.length > 1 ? Math.max(...sp) - Math.min(...sp) : 0;
  ratios.push(ratio);
  R(name + ': the record travels as far as the finger', Math.abs(ratio - 1) < 0.05 && pts.length > 20,
    `ratio ${ratio.toFixed(3)} · ${pts.length} reports · clock lost ${(res.lost * 1000).toFixed(1)} ms · try ${tries > 3 ? 3 : tries}`);
  R('…and plays nothing backwards on the way', back < 0.003, `${(back * 1000).toFixed(1)} ms against the stroke`);
  R('…and a still finger then holds it still', moved < 0.002, `moved ${(moved * 1000).toFixed(2)} ms over 400 ms`);
}
console.log(`\ntravel ratios: ${ratios.map(r => r.toFixed(3)).join(' ')}`);
R('no page errors throughout', errs.length === 0, errs.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close(); server.close();
process.exit(fail ? 1 : 0);
