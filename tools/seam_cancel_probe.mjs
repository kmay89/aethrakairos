/* SEAM CANCEL PROBE — the planning controls against a RUNNING blend.
 *
 * A running seam's plan was made when it fired. The controls that change a
 * plan — MIX off, a grid nudge, Save fix, a mixset load, repeat-one — used to
 * call MIXER.cancel() on it anyway, and cancel() tears a seam down: the record
 * going out was cut in 30 ms (its gain 0.81 → 0.000 inside ~45 ms), the
 * incoming came to full level, its tempo snapped from the blend's 0.986 to
 * 1.000 in the same task, the phase went straight back to 'armed', and Save
 * fix keyed the record that had just taken the air to itself (beta → beta).
 *
 * Each act is done here a third of the way into a real alpha → beta beatmix,
 * read by a 5 ms sampler of its own, and must leave the blend exactly where it
 * was: still running, A's level not collapsed, B not jumped to full, B's rate
 * not moved. Then the seam must land by its own clock (finish), and after MIX
 * off and repeat-one — which arm nothing more — B must walk home to its own
 * tempo with nothing armed behind it. (The first three reads within 250 ms are
 * judged, not a fixed 50 ms window: under load the sampler can land once.)
 *
 * THE SHELVES. Every act also watches both decks' bass shelves from the act to
 * the landing, every 20 ms: away from the hand-over window they must follow the
 * law the seam scheduled (seamBassAt, from MIXER._bassHand) — a shelf stranded
 * by a write that threw inside a curve shows up here as a deck stuck at +3 dB
 * or −14 — never rise over the +3 dB lift, and land flat 100 ms after finish()
 * (its 6 ms glide). A last act, 'stop', pauses the player INSIDE the hand-over
 * window (the shelves mid-ramp in opposite directions): the seam is torn down
 * and both shelves must be flat 100 ms later. SEAM_CANCEL_ACTS=stop,off runs
 * a subset.
 *
 *   python3 tools/make_mix_fixture.py /tmp/mb8-mix && cp docs/three.min.js /tmp/mb8-mix/
 *   node tools/seam_cancel_probe.mjs /tmp/mb8-mix      (the shell is re-synced from docs/)
 */
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync, copyFileSync } from 'fs';
import { join, extname, dirname } from 'path';
import { fileURLToPath } from 'url';

const DIR = process.argv[2] || '/tmp/mb8-mix';
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// the fixture's player is a copy: measure the working tree's, never yesterday's (see mix_probe)
for (const f of ['index.html', 'sw.js', 'three.min.js']){
  const from = join(ROOT, 'docs', f);
  if (existsSync(from) && existsSync(DIR)) copyFileSync(from, join(DIR, f));
}
const MIME = { '.html': 'text/html', '.json': 'application/json', '.js': 'text/javascript',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.mp3': 'audio/wav' };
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
  args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await (await browser.newContext()).newPage();
page.on('pageerror', e => console.log('  [pageerror]', String(e).split('\n')[0]));
let pass = 0, fail = 0;
const R = (name, ok, detail) => {
  if (ok) pass++; else fail++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail ? '  · ' + detail : ''));
};
await page.goto(base, { waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 40000 });
await page.evaluate(() => {
  for (const id of ['firstRun', 'coach', 'onboard', 'emptyState', 'help']){
    const n = document.getElementById(id);
    if (n){ n.classList.remove('open', 'in'); n.style.display = 'none'; }
  }
  // the renderer quieted, as mix_probe does: the seam runs on the audio clock either way
  if (typeof POWER !== 'undefined'){ POWER.set('eco', false); const cv = document.getElementById('glcanvas'); if (cv) cv.style.display = 'none'; }
  const byTitle = new Map(allTracks().map(t => [t.title, t]));
  player.tracks = ['alpha', 'beta', 'gamma'].map(n => byTitle.get(n)).filter(Boolean);
  player.cur = -1; player._bag = []; player.shuffle = false;
});

const ACTS = {
  off: () => MIXER.setOn(false),
  grid: () => nudgeCurrentGrid(+0.010),
  fix: () => document.getElementById('mixSaveFix').click(),
  mixset: () => MIXSET.load({ name: 'probe', sections: [{ name: 'all', minutes: 60 }] }, { quiet: true }),
  repeat: () => { player.repeat = 'one'; },
  stop: () => player.pause(),
};
// the shelves against the law, from the act until stopped (see the header)
const shelfWatch = () => page.evaluate(() => {
  const od = MIXER.outDeck, nd = AE.decks[AE.active];
  window.__shelf = { dev: 0, devAt: null, top: -Infinity, n: 0 };
  clearInterval(window.__shelfT);
  window.__shelfT = setInterval(() => {
    if (MIXER.phase !== 'running' || MIXER.audioT0 == null || !MIXER._bassHand || !od.shelf || !nd.shelf) return;
    const h = MIXER._bassHand, f = (AE.ctx.currentTime - MIXER.audioT0) / MIXER.overlap, s = window.__shelf;
    const v = [od.shelf.gain.value, nd.shelf.gain.value];
    s.top = Math.max(s.top, v[0], v[1]); s.n++;
    if (f > 0.01 && f < 0.99 && (f < h.f0 - 0.01 || f > h.f1 + 0.01)){
      const law = seamBassAt(f, h), d = Math.max(Math.abs(v[0] - law[0]), Math.abs(v[1] - law[1]));
      if (d > s.dev){ s.dev = d; s.devAt = +f.toFixed(3); }
    }
  }, 20);
});
const shelfFlat = async (act) => {
  await page.waitForTimeout(100);
  const st = await page.evaluate(() => { clearInterval(window.__shelfT); return { s: window.__shelf, flat: AE.decks.map(d => d.shelf ? +d.shelf.gain.value.toFixed(3) : 0), phase: MIXER.phase }; });
  R(act + ': the shelves never over the +3 dB lift', st.s.top <= 3.01, 'top ' + st.s.top.toFixed(2) + ' dB over ' + st.s.n + ' reads');
  if (act !== 'stop') R(act + ': the shelves followed the scheduled law (away from the hand-over)', st.s.dev < 0.15, 'worst ' + st.s.dev.toFixed(3) + ' dB at f ' + st.s.devAt);
  R(act + ': both shelves flat 100 ms after the seam ended', st.flat.every(v => Math.abs(v) < 0.05), 'shelves ' + st.flat.join(' / ') + ' dB · ' + st.phase);
};
const only = (process.env.SEAM_CANCEL_ACTS || '').split(',').filter(Boolean);
for (const act of Object.keys(ACTS).filter(a => !only.length || only.includes(a))){
  console.log(`\nact: ${act}`);
  const done0 = await page.evaluate(() => {
    MIXER.setOn(true); player.repeat = 'off'; if (MIXSET.active) MIXSET.clear();
    const i = player.tracks.findIndex(x => x.title === 'alpha'), j = player.tracks.findIndex(x => x.title === 'beta');
    player._committedNext = j; player.pickNext = () => j;
    player.playIndex(i);
    return window.__mixCompleted || 0;
  });
  await page.waitForFunction('MIXER.phase === "armed" && player.tracks[MIXER.next] && player.tracks[MIXER.next].title === "beta"', null, { timeout: 40000 });
  await page.evaluate(() => { const d = AE.decks[AE.active]; try { d.a.currentTime = Math.max(0, MIXER.plan.startA - 3); } catch (e){} });
  await page.waitForFunction('MIXER.phase === "running"', null, { timeout: 60000 });
  await shelfWatch();
  // the planning acts a third of the way in; the stop INSIDE the hand-over window
  await page.waitForFunction(act === 'stop'
    ? 'MIXER.phase === "running" && MIXER.audioT0 != null && MIXER._bassHand && (AE.ctx.currentTime - MIXER.audioT0) / MIXER.overlap >= MIXER._bassHand.f0 + 0.3 * (MIXER._bassHand.f1 - MIXER._bassHand.f0)'
    : 'MIXER.phase === "running" && MIXER.audioT0 != null && (AE.ctx.currentTime - MIXER.audioT0) / MIXER.overlap >= 0.3', null, { timeout: 20000, polling: 5 });
  if (act === 'stop'){
    const at = await page.evaluate(() => {
      const h = MIXER._bassHand, f = (AE.ctx.currentTime - MIXER.audioT0) / MIXER.overlap;
      const od = MIXER.outDeck, nd = AE.decks[AE.active], sh = [od.shelf.gain.value, nd.shelf.gain.value];
      player.pause();
      return { f, f0: h.f0, f1: h.f1, sh };
    });
    console.log(`  stopped at f ${at.f.toFixed(3)} (hand-over ${at.f0.toFixed(3)}-${at.f1.toFixed(3)}), shelves ${at.sh.map(v => v.toFixed(2)).join(' / ')} dB`);
    R('stop: inside the hand-over window', at.f >= at.f0 - 0.005 && at.f <= at.f1 + 0.02, 'f ' + at.f.toFixed(3));
    const torn = await page.waitForFunction('MIXER.phase === "idle"', null, { timeout: 5000 }).then(() => true, () => false);
    R('stop: the seam is torn down', torn);
    await shelfFlat('stop');
    continue;
  }
  const r = await page.evaluate(([name, body]) => new Promise(res => {
    const od = MIXER.outDeck, nd = AE.decks[AE.active], reads = [];
    const read = () => ({ t: performance.now(), gA: od.gain.gain.value, gB: nd.gain.gain.value, rB: nd.a.playbackRate, ppB: nd.a.preservesPitch, phase: MIXER.phase });
    const pre = read();
    const pairBefore = (() => { const p = conMixPair(); return p ? p.A.title + ' → ' + p.B.title : null; })();
    const t0 = performance.now();
    new Function('return (' + body + ')')()();
    const iv = setInterval(() => { reads.push(read()); if (performance.now() - t0 > 300){ clearInterval(iv); res({ name, pre, pairBefore, reads: reads.map(x => Object.assign(x, { t: +(x.t - t0).toFixed(1) })) }); } }, 5);
  }), [act, ACTS[act].toString()]);
  const first = r.reads.filter(x => x.t <= 250).slice(0, 3);
  const fmt = x => `${x.t}ms gA ${x.gA.toFixed(3)} gB ${x.gB.toFixed(3)} rB ${x.rB.toFixed(4)} ${x.phase}`;
  console.log('  before: gA ' + r.pre.gA.toFixed(3) + ' gB ' + r.pre.gB.toFixed(3) + ' rB ' + r.pre.rB.toFixed(4) + ' pp ' + r.pre.ppB + ' · after: ' + first.map(fmt).join(' | '));
  R(act + ': the seam is still running', first.length > 0 && first.every(x => x.phase === 'running'), first.length + ' reads');
  R(act + ': the blend\'s level stands — A not cut, B not thrown to full',
    first.length > 0 && first.every(x => x.gA > 0.5 * r.pre.gA && x.gB < r.pre.gB + 0.2), 'A ' + r.pre.gA.toFixed(3) + ' → ' + (first.length ? first[first.length - 1].gA.toFixed(3) : '--'));
  R(act + ': B\'s tempo not snapped', first.length > 0 && first.every(x => Math.abs(x.rB - r.pre.rB) < 0.002),
    'rB ' + r.pre.rB.toFixed(4) + ' → ' + (first.length ? first[first.length - 1].rB.toFixed(4) : '--'));
  if (act === 'fix') R('fix: the tuner names the pair ahead, never the record on air to itself',
    !!r.pairBefore && r.pairBefore.split(' → ')[0] !== r.pairBefore.split(' → ')[1], r.pairBefore || 'no pair');
  const landed = await page.waitForFunction(n => (window.__mixCompleted || 0) > n, done0, { timeout: 20000 }).then(() => true, () => false);
  R(act + ': it landed by its own clock (finish)', landed, landed ? '' : 'phase ' + await page.evaluate(() => MIXER.phase));
  await shelfFlat(act);
  if (act === 'off' || act === 'repeat'){
    const home = await page.waitForFunction('!MIXER._home', null, { timeout: 15000, polling: 50 }).then(() => true, () => false);
    await page.waitForTimeout(1500);
    const st = await page.evaluate(() => ({ rate: AE.decks[AE.active].a.playbackRate, pp: AE.decks[AE.active].a.preservesPitch, phase: MIXER.phase, on: MIXER.on }));
    R(act + ': B walked home (no freeze part-way) and nothing was armed after it',
      home && Math.abs(st.rate - 1) < 0.002 && st.pp === true && st.phase === 'idle', JSON.stringify(st));
  }
  await page.evaluate(a => {
    if (a === 'grid') nudgeCurrentGrid(-0.010);              // the grid fix is forever: take it back for the next act
    if (MIXSET.active) MIXSET.clear();
    player.repeat = 'off'; MIXER.setOn(true);
  }, act);
}
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close(); server.close();
process.exit(fail ? 1 : 0);
