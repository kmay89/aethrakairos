// XFADER PROBE — the two-deck engine and the crossfader's law, live.
//
//   load       a record loaded onto the idle deck by hand leaves the record on
//              air untouched: its gain is where it was, the new deck's fader is
//              at zero (the handle rests at the on-air end), the slot is the hand's
//   push       a hand on the handle, moved to the far end and let go, COMMITS the
//              other deck: the on-air badge flips, player.cur is its record, the
//              retired deck's fader is zero and it is stopped
//   arm        the auto-DJ plans AGAINST a record the hand loaded and cued —
//              the deck is moved to the seam's warm point, never reloaded
//   yield      a hand landing on a running seam takes the level and leaves the
//              mixer the tempo lock: phase 'manual', both deck gains at their
//              trim, the fader nodes carrying the blend where the seam was
//   abort      pulled back to the outgoing end, the commit is undone and the
//              mixer is left to re-arm from here
//   commit     pushed across with no seam in flight, the hand's record takes the
//              air without the rack being wiped
//   idle stop  a record faded out and left is stopped after the idle clock
//   the hand   the booth's band over the painted rail, dragged with a real
//              pointer: takes, blends, commits — and the keys, AUTO, CUT,
//              the transport row answering inside the press
//   the hand's handle left at a silent far end keeps the auto-DJ off and AUTO
//              brings it home; a parked yield survives MIX going off as the
//              hand's blend (its room cue withdrawn, its tempo kept); a pause stops both records
//   the transport's own crossfade refuses a hand; PLAY under a handle resting at
//              that deck's end takes the air
//   the booth closing under the hand (Esc mid-drag) lets it go at once: the handle stays
//              where the hand left it, a held blend is said, and it is no dead end for the auto-DJ
//
//   python3 tools/make_mix_fixture.py /tmp/mb8-mix && cp docs/three.min.js /tmp/mb8-mix/
//   cp docs/index.html /tmp/mb8-mix/ && node tools/xfader_probe.mjs /tmp/mb8-mix
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync } from 'fs';
import { join, extname } from 'path';

const DIR = process.argv[2] || '/tmp/mb8-mix';
const MIME = { '.html': 'text/html', '.json': 'application/json', '.js': 'text/javascript',
  '.png': 'image/png', '.mp3': 'audio/wav' };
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
const results = [];
const R = (name, ok, detail) => { results.push(ok); console.log((ok ? '  ok  ' : '  FAIL') + ' ' + name + (detail ? '  · ' + detail : '')); };
const page = await (await browser.newContext()).newPage();
let errors = 0;
page.on('pageerror', e => { errors++; console.log('  [pageerror]', e.message.split('\n')[0]); });
await page.goto(base, { waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 15000 });
await page.evaluate(() => {
  const byTitle = new Map(allTracks().map(t => [t.title, t]));
  player.tracks = ['alpha', 'beta', 'gamma', 'e-one'].map(n => byTitle.get(n)).filter(Boolean);
  // the fixture's records are thirty seconds long, so the auto-DJ arms the
  // moment a record starts: it stands down for the hand-only checks (1-2) and
  // is switched on for the ones that are about it (3 on)
  player.cur = -1; player._bag = []; MIXER.setOn(false); player.playIndex(0);
  BOOTH.toggle(true);
});
await page.waitForFunction('player.playing && activeDeck() && activeDeck().a.currentTime > 0.5', null, { timeout: 15000 });
const wait = (fn, ms) => page.waitForFunction(fn, null, { timeout: ms || 8000 }).then(() => true, () => false);
const snap = () => page.evaluate(() => window.__mb8Decks());

// ---- 0 · the first record of the session lands on A, the handle at A's end
const s0 = await snap();
R('the first record is on deck A, the handle at rest at A', s0.active === 0 && s0.fader.x === 0 && s0.fader.mode === 'rest' && s0.slots[0].fader === 1 && s0.slots[1].fader === 0,
  JSON.stringify({ active: s0.active, fader: s0.fader.x, nodes: s0.slots.map(s => s.fader) }));

// ---- 1 · LOAD: a record onto the idle deck, by hand, leaves the air alone
const load = await page.evaluate(async () => {
  const before = AE.decks[0].gain.gain.value;
  const t = player.tracks[1];
  const ok = DECKS.load(1, t);
  /* the claim is WHERE the deck ends up, not how fast: wait for the load to
     land (metadata in, the cue seek settled) rather than reading it at a fixed
     600 ms, which raced the element's own events whenever the renderer had the
     main thread (measured: a hand LOAD lands in 20-480 ms on a software GPU) */
  const d = AE.decks[1];
  for (let w = 0; w < 60; w++){
    if (d.a.readyState >= 1 && !d.a.seeking && Math.abs(d.a.currentTime - DECKS.slots[1].cue) < 0.3) break;
    await new Promise(r => setTimeout(r, 50));
  }
  await new Promise(r => setTimeout(r, 150));
  return { ok, before, after: AE.decks[0].gain.gain.value, faderA: AE.decks[0].fader.gain.value, faderB: d.fader.gain.value,
    owner: DECKS.slots[1].owner, src: d.a.src.indexOf(encodeURI(t.url).split('/').pop()) >= 0, paused: d.a.paused,
    gainB: d.gain.gain.value, normB: d.norm, cue: DECKS.slots[1].cue, at: d.a.currentTime, active: AE.active, cur: player.cur };
});
R('a record loaded onto the idle deck by hand: the slot is the hand\'s, the deck holds it, paused at its cue',
  load.ok && load.owner === 'hand' && load.src && load.paused && Math.abs(load.at - load.cue) < 0.3 && load.active === 0 && load.cur === 0, JSON.stringify(load));
R('…and the record on air is untouched: its gain where it was, its fader open, the new deck\'s fader shut',
  Math.abs(load.after - load.before) < 1e-3 && Math.abs(load.faderA - 1) < 1e-3 && load.faderB < 1e-3 && Math.abs(load.gainB - load.normB) < 0.02, JSON.stringify(load));
const padB = await page.evaluate(() => ({ nmB: document.getElementById('boothNmB').textContent, nmA: document.getElementById('boothNmA').textContent }));
R('the booth shows it on lane B, the record on air on lane A', padB.nmB === 'beta' && padB.nmA === 'alpha', JSON.stringify(padB));

// ---- 2 · PUSH: play the hand's deck, take the handle, push it across, let go
const push = await page.evaluate(async () => {
  DECKS.play(1);
  await new Promise(r => setTimeout(r, 500));
  const rolling = !AE.decks[1].a.paused && AE.decks[1].a.currentTime > 0;
  const g1 = DECKS.faderGrab(0);
  DECKS.faderMove(0.5);
  await new Promise(r => setTimeout(r, 120));
  const law = xfaderGains(0.5, 'power');
  const mid = { fA: AE.decks[0].fader.gain.value, fB: AE.decks[1].fader.gain.value, law: law[0], mode: DECKS.fader.mode, hand: DECKS.fader.hand };
  DECKS.faderMove(1);
  const v = DECKS.faderRelease();
  await new Promise(r => setTimeout(r, 250));
  return { rolling, g1, mid, act: v.act, slot: v.slot, active: AE.active, cur: player.cur, curTitle: player.tracks[player.cur].title,
    faderA: AE.decks[0].fader.gain.value, faderB: AE.decks[1].fader.gain.value, aPaused: AE.decks[0].a.paused, x: DECKS.fader.x, mode: DECKS.fader.mode,
    ownerA: DECKS.slots[0].owner, ownerB: DECKS.slots[1].owner, playing: player.playing, laneA: DECKS.track(0) && DECKS.track(0).title };
});
R('the hand\'s record rolls; mid-way both fader nodes read the power law within 1 %', push.rolling && push.g1 && push.mid.mode === 'hand' && push.mid.hand
  && Math.abs(push.mid.fA - push.mid.law) < 0.01 && Math.abs(push.mid.fB - push.mid.law) < 0.01, JSON.stringify(push.mid));
R('pushed to B\'s end and let go: B commits — the on-air badge flips, player.cur is B\'s record', push.act === 'commit' && push.slot === 1 && push.active === 1 && push.curTitle === 'beta' && push.playing,
  JSON.stringify({ act: push.act, active: push.active, cur: push.curTitle }));
R('…A\'s fader is zero, A is stopped, the handle rests at B, the retired record stays on lane A', push.faderA < 1e-3 && Math.abs(push.faderB - 1) < 1e-3 && push.aPaused && push.x === 1 && push.mode === 'rest' && push.ownerB === 'free' && push.laneA === 'alpha',
  JSON.stringify({ faderA: push.faderA, faderB: push.faderB, aPaused: push.aPaused, x: push.x, mode: push.mode, laneA: push.laneA }));

// ---- 3 · ARM: the auto-DJ plans against a record the hand loaded and cued (B on air now; alpha back onto A)
const arm = await page.evaluate(async () => {
  const t = player.tracks[0];
  const ok = DECKS.load(0, t, { at: 4.0 });
  MIXER.setOn(true);
  const srcBefore = AE.decks[0].a.src;
  for (let k = 0; k < 40 && MIXER.phase !== 'armed'; k++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 300));
  const p = MIXER.plan;
  return { ok, phase: MIXER.phase, next: MIXER.next, plan: p && p.type, owner: DECKS.slots[0].owner, srcSame: AE.decks[0].a.src === srcBefore,
    paused: AE.decks[0].a.paused, at: AE.decks[0].a.currentTime, warm: p && p.type === 'beatmix' ? Math.max(0, p.startB - seamLeadFor(p)) : null,
    hasNext: player.hasNext(), pick: (() => { const i = player.pickNext(); return i; })(), pairB: conMixPair() && conMixPair().B.title };
});
R('the auto-DJ arms AGAINST the hand\'s cued record: a beatmix planned for it, the slot still the hand\'s, the deck not reloaded',
  arm.ok && arm.phase === 'armed' && arm.next === 0 && arm.plan === 'beatmix' && arm.owner === 'hand' && arm.srcSame && arm.paused, JSON.stringify(arm));
R('…only moved to the seam\'s warm point; and the hand\'s record is what "next" means everywhere', arm.warm != null && Math.abs(arm.at - arm.warm) < 0.3 && arm.hasNext && arm.pick === 0 && arm.pairB === 'alpha',
  JSON.stringify({ at: arm.at, warm: arm.warm, pick: arm.pick, pairB: arm.pairB }));

// ---- 4 · YIELD: mix now, then a hand lands on the running seam
const yld = await page.evaluate(async () => {
  const now = MIXER.tryMixNow();
  for (let k = 0; k < 120 && MIXER.phase !== 'running'; k++) await new Promise(r => setTimeout(r, 100));
  for (let k = 0; k < 100 && !(MIXER.lastF > 0.25); k++) await new Promise(r => setTimeout(r, 50));
  const outSlot = AE.decks.indexOf(MIXER.outDeck), xBefore = DECKS.fader.x;
  // where the seam IS, fresh — lastF is the last frame's, and a headless frame can be a fifth of a second old
  const fAt = Math.min(1, (AE.ctx.currentTime - MIXER.audioT0) / MIXER.overlap);
  const g = DECKS.faderGrab();
  const xAfter = DECKS.fader.x;
  await new Promise(r => setTimeout(r, 150));
  const law = xfaderGains(DECKS.fader.x, 'power');
  return { now, fAt, outSlot, xBefore, xAfter, g, phase: MIXER.phase, yielded: window.__mixYielded,
    gA: AE.decks[0].gain.gain.value, gB: AE.decks[1].gain.gain.value, nA: AE.decks[0].norm, nB: AE.decks[1].norm,
    fA: AE.decks[0].fader.gain.value, fB: AE.decks[1].fader.gain.value, law, active: AE.active, cur: player.tracks[player.cur].title,
    samplerOn: !!MIXER._sampleT, plan: !!MIXER.plan, out: !!MIXER.outDeck };
});
R('MIX NOW from the hand\'s cue runs a beatmix; a hand on the handle mid-seam YIELDS it: phase manual, the mixer keeps the plan and the lock',
  yld.now && yld.fAt > 0.2 && yld.g && yld.phase === 'manual' && yld.yielded >= 1 && yld.plan && yld.out && yld.samplerOn,
  JSON.stringify({ fAt: yld.fAt, phase: yld.phase, yielded: yld.yielded, sampler: yld.samplerOn }));
R('…both deck gains at their trim, the fader nodes carrying the blend where the seam was (the handle landed on it)',
  Math.abs(yld.gA - yld.nA) < 0.03 && Math.abs(yld.gB - yld.nB) < 0.03 && Math.abs(yld.fA - yld.law[0]) < 0.02 && Math.abs(yld.fB - yld.law[1]) < 0.02
  && Math.abs(yld.xAfter - xfaderPosFromSeamLocal(yld.fAt, yld.outSlot)) < 0.08,
  JSON.stringify({ gA: yld.gA, gB: yld.gB, nA: yld.nA, nB: yld.nB, fA: yld.fA, fB: yld.fB, law: yld.law, x: yld.xAfter, f: yld.fAt, out: yld.outSlot }));
function xfaderPosFromSeamLocal(f, outSlot){ return outSlot === 1 ? 1 - f : f; }

// ---- 5 · ABORT: pulled back to the outgoing end (B's), the commit is undone and the mixer re-arms from here
const abort = await page.evaluate(async () => {
  DECKS.faderMove(1);                       // B (slot 1) was leaving: its end is the outgoing end
  const v = DECKS.faderRelease();
  await new Promise(r => setTimeout(r, 300));
  const phase0 = MIXER.phase;
  for (let k = 0; k < 30 && MIXER.phase !== 'armed'; k++) await new Promise(r => setTimeout(r, 100));
  return { act: v.act, phase0, phase: MIXER.phase, active: AE.active, cur: player.tracks[player.cur].title, next: MIXER.next,
    aPaused: AE.decks[0].a.paused, bRolling: !AE.decks[1].a.paused, x: DECKS.fader.x, ownerA: DECKS.slots[0].owner,
    gB: AE.decks[1].gain.gain.value, nB: AE.decks[1].norm, fB: AE.decks[1].fader.gain.value, fA: AE.decks[0].fader.gain.value,
    committed: player._committedNext, laneA: DECKS.track(0) && DECKS.track(0).title };
});
R('pulled home and let go: the seam is ABORTED — B is on air again, alpha is the next, the incoming deck is stopped and still the hand\'s',
  abort.act === 'abort' && abort.active === 1 && abort.cur === 'beta' && abort.aPaused && abort.bRolling && abort.ownerA === 'hand' && abort.laneA === 'alpha',
  JSON.stringify(abort));
R('…B at full through its fader, the handle at B, and the auto-DJ re-armed against the same record from here',
  Math.abs(abort.gB - abort.nB) < 0.03 && Math.abs(abort.fB - 1) < 0.02 && abort.fA < 0.02 && abort.x === 1 && abort.phase === 'armed' && abort.next === 0,
  JSON.stringify({ gB: abort.gB, fB: abort.fB, fA: abort.fA, x: abort.x, phase: abort.phase, next: abort.next }));

// ---- 6 · COMMIT by hand with no seam in flight: play A by hand (the plan is dropped), push across
const commit = await page.evaluate(async () => {
  FX.set('filter', 0.7); FX.hand();            // something on the rack a hand set
  const played = DECKS.play(0);
  await new Promise(r => setTimeout(r, 400));
  const dropped = MIXER.phase;
  DECKS.faderGrab(1); DECKS.faderMove(0.4);
  await new Promise(r => setTimeout(r, 100));
  DECKS.faderMove(0);
  const v = DECKS.faderRelease();
  await new Promise(r => setTimeout(r, 300));
  return { played, dropped, act: v.act, active: AE.active, cur: player.tracks[player.cur].title, bPaused: AE.decks[1].a.paused,
    unit: FX.unit, amount: FX.amount, x: DECKS.fader.x, mode: DECKS.fader.mode, ownerA: DECKS.slots[0].owner, phase: MIXER.phase };
});
R('a hand starting the armed deck drops the plan; pushed across with no seam, the hand\'s record COMMITS and the rack it set is kept',
  commit.played && commit.dropped === 'idle' && commit.act === 'commit' && commit.active === 0 && commit.cur === 'alpha' && commit.bPaused
  && commit.unit === 'filter' && Math.abs(commit.amount - 0.7) < 1e-6 && commit.x === 0 && commit.mode === 'rest' && commit.ownerA === 'free',
  JSON.stringify(commit));

// ---- 7 · the idle stop: a record started by hand and left under a shut handle is stopped after the idle clock
const idle = await page.evaluate(async () => {
  DECKS.idleStopSec = 1.5;                      // the test's shorter clock (the law is faderIdleStop's, tested)
  const t = player.tracks[1];
  DECKS.load(1, t);
  await new Promise(r => setTimeout(r, 400));
  DECKS.play(1);
  await new Promise(r => setTimeout(r, 500));
  const rolling = !AE.decks[1].a.paused;
  const silent = AE.decks[1].fader.gain.value;
  await new Promise(r => setTimeout(r, 2600));
  return { rolling, silent, paused: AE.decks[1].a.paused, owner: DECKS.slots[1].owner, silentFor: DECKS.slots[1].silentFor, active: AE.active, aRolling: !AE.decks[0].a.paused };
});
R('a hand\'s record rolling silently under a shut handle is stopped after the idle clock, its slot free; the record on air plays on',
  idle.rolling && idle.silent < 0.01 && idle.paused && idle.owner === 'free' && idle.active === 0 && idle.aRolling, JSON.stringify(idle));

// ---- 8 · THE HAND ITSELF: the booth's band over the painted rail, dragged with a real pointer
//         (beta back onto B, rolling; the mouse lands on the band, crosses to the middle,
//          parks at B's end and lets go — the same commit as check 2, through the DOM)
await page.evaluate(() => {
  // the dialogs a first visit raises sit over the booth; a real pointer must reach the band
  const b = document.querySelector('#langGate .lg-opt.lean'); if (b) b.click();
  for (const id of ['onboard', 'firstRun', 'coach']){ const e = document.getElementById(id); if (e){ e.classList.remove('open', 'on'); e.style.display = 'none'; } }
});
await page.waitForTimeout(500);
const dom = await page.evaluate(async () => {
  DECKS.idleStopSec = 0;
  DECKS.load(1, player.tracks[1]);
  await new Promise(r => setTimeout(r, 400));
  DECKS.play(1);
  await new Promise(r => setTimeout(r, 400));
  const xf = document.getElementById('xfader'), r = xf.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, reach: XF_REACH, rolling: !AE.decks[1].a.paused,
    band: r.height, lamp: document.getElementById('xfAuto').classList.contains('on'), disabled: xf.getAttribute('aria-disabled') };
});
R('the band sits where a thumb needs it: 44 px tall, with reach past both ends, lit AUTO, enabled on the graph path',
  dom.band >= 44 && dom.w > 100 && dom.lamp && dom.disabled === 'false' && dom.rolling, JSON.stringify(dom));
const cy = dom.y + dom.h / 2, xA = dom.x + dom.reach + 1, xMid = dom.x + dom.w / 2, xB = dom.x + dom.w - dom.reach - 1;
await page.mouse.move(xA, cy); await page.mouse.down();
await page.mouse.move(xMid, cy, { steps: 6 });
await page.waitForTimeout(150);
const mid = await page.evaluate(() => ({ hand: DECKS.fader.hand, mode: DECKS.fader.mode, x: DECKS.fader.x,
  fA: AE.decks[0].fader.gain.value, fB: AE.decks[1].fader.gain.value, lamp: document.getElementById('xfAuto').classList.contains('on'),
  stA: document.getElementById('boothStA').textContent, stB: document.getElementById('boothStB').textContent,
  plan: document.getElementById('boothPlan').textContent, pressed: document.getElementById('xfAuto').getAttribute('aria-pressed') }));
R('a mouse on the band takes the handle: both fader nodes at the power law mid-way, the AUTO lamp dark, both rows in the hand\'s',
  mid.hand && mid.mode === 'hand' && Math.abs(mid.x - 0.5) < 0.04 && Math.abs(mid.fA - Math.cos(mid.x * Math.PI / 2)) < 0.03 && Math.abs(mid.fB - Math.sin(mid.x * Math.PI / 2)) < 0.03
  && !mid.lamp && mid.pressed === 'false' && /in your hands/.test(mid.stA) && /in your hands/.test(mid.stB) && /^HAND on the fader/.test(mid.plan), JSON.stringify(mid));
await page.mouse.move(xB, cy, { steps: 6 });
await page.mouse.up();
await page.waitForTimeout(300);
const park = await page.evaluate(() => ({ active: AE.active, cur: player.tracks[player.cur].title, x: DECKS.fader.x, mode: DECKS.fader.mode, hand: DECKS.fader.hand,
  aPaused: AE.decks[0].a.paused, lamp: document.getElementById('xfAuto').classList.contains('on'), plan: document.getElementById('boothPlan').textContent,
  value: +document.getElementById('xfader').value, vt: document.getElementById('xfader').getAttribute('aria-valuetext') }));
R('…parked at B\'s end and let go: B commits through the DOM exactly as through the API, the lamp relights, the line says done',
  park.active === 1 && park.cur === 'beta' && park.x === 1 && park.mode === 'rest' && !park.hand && park.aPaused && park.lamp && /^done — B is on air/.test(park.plan)
  && park.value === 1000 && park.vt === 'B', JSON.stringify(park));

// ---- 9 · the keys: [ nudges, \ recentres (and flashes the detent), AUTO glides the handle home
await page.keyboard.press('[');
await page.waitForTimeout(80);
const nudged = await page.evaluate(() => ({ x: DECKS.fader.x, mode: DECKS.fader.mode }));
await page.keyboard.press('\\');
await page.waitForTimeout(120);
const centred = await page.evaluate(() => ({ x: DECKS.fader.x, flash: !!BOOTH._xfFlash, lamp: document.getElementById('xfAuto').classList.contains('on'),
  fA: AE.decks[0].fader.gain.value, plan: document.getElementById('boothPlan').textContent }));
R('[ nudges the handle five percent; \\ recentres it and the detent flashes, the lamp dark — the hand\'s blend',
  Math.abs(nudged.x - 0.95) < 1e-6 && nudged.mode === 'rest' && Math.abs(centred.x - 0.5) < 1e-6 && centred.flash && !centred.lamp && Math.abs(centred.fA - Math.SQRT1_2) < 0.03,
  JSON.stringify({ nudged, centred }));
await page.click('#xfAuto');
await page.waitForTimeout(700);
// the lamp is repainted by the booth's frame (BOOTH._syncHud), so a starved renderer can paint it a
// frame after the glide lands: wait (up to 3 s) for the end state the check claims, not a fixed instant
await page.waitForFunction(() => DECKS.fader.mode === 'rest' && !DECKS.fader.hand && document.getElementById('xfAuto').classList.contains('on'),
  null, { timeout: 3000 }).catch(() => {});
const home = await page.evaluate(() => ({ x: DECKS.fader.x, mode: DECKS.fader.mode, hand: DECKS.fader.hand, active: AE.active,
  lamp: document.getElementById('xfAuto').classList.contains('on'), fB: AE.decks[1].fader.gain.value }));
R('AUTO glides the handle home to the record on air and relights', home.x === 1 && home.mode === 'rest' && !home.hand && home.active === 1 && home.lamp && Math.abs(home.fB - 1) < 0.02,
  JSON.stringify(home));

// ---- 10 · the transport row: PLAY A starts the retired record under the shut handle, the row says so inside 400 ms; CUT flips the curve
const tr = await page.evaluate(async () => {
  const st = document.getElementById('boothStA'), before = st.textContent, t0 = performance.now();
  document.getElementById('deckPlayA').click();
  let ms = Infinity;
  for (let k = 0; k < 60; k++){ await new Promise(r => setTimeout(r, 16)); if (st.textContent !== before){ ms = performance.now() - t0; break; } }
  await new Promise(r => setTimeout(r, 200));
  const lit = document.getElementById('deckPlayA').classList.contains('on');
  const pressed = document.getElementById('deckPlayA').getAttribute('aria-pressed');
  const word = st.textContent, rolling = !AE.decks[0].a.paused, owner = DECKS.slots[0].owner;
  document.getElementById('deckPlayA').click();
  await new Promise(r => setTimeout(r, 200));
  const paused = AE.decks[0].a.paused;
  document.getElementById('xfCut').click();
  const cut = DECKS.fader.curve, cutLit = document.getElementById('xfCut').classList.contains('on');
  document.getElementById('xfCut').click();
  return { ms, lit, pressed, word, rolling, owner, paused, cut, cutLit, back: DECKS.fader.curve };
});
R('PLAY A starts the retired record by hand, the row answers inside the Doherty threshold and names the shut fader; PLAY again pauses it',
  tr.ms <= 400 && tr.lit && tr.pressed === 'true' && /playing \(silent\)/.test(tr.word) && /fader is on B/.test(tr.word) && tr.rolling && tr.owner === 'hand' && tr.paused, JSON.stringify(tr));
R('CUT flips the curve and its lamp, and back', tr.cut === 'cut' && tr.cutLit && tr.back === 'power', JSON.stringify({ cut: tr.cut, lit: tr.cutLit, back: tr.back }));

// ---- 11 · the hand's mix stays the hand's: a handle left at a silent far end, a parked yield the
//          mixer steps away from, and a pause that stops both records of a held blend
const fix = await page.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // (a) the far end with nothing rolling there: the hand silenced the record on air; the auto-DJ keeps off it, AUTO brings it back
  if (MIXER.phase === 'armed') MIXER.cancel('hand');
  const far = 1 - AE.active;
  try { AE.decks[far].a.pause(); } catch (e){}
  DECKS.faderGrab(DECKS.fader.x); DECKS.faderMove(far);
  const rel = DECKS.faderRelease();
  await sleep(700);
  const a = { act: rel.act, x: DECKS.fader.x, far, mode: DECKS.fader.mode, phase: MIXER.phase, on: MIXER.on };
  a.auto = DECKS.faderAuto();
  await sleep(700);
  a.home = DECKS.fader.x === AE.active && DECKS.fader.mode === 'rest'; a.fOn = AE.decks[AE.active].fader.gain.value;
  // (b) a seam yielded and parked mid-way, then MIX switched off: the outgoing record is handed to the hand, still playing
  for (let k = 0; k < 40 && MIXER.phase !== 'armed'; k++) await sleep(100);
  /* the pair must be one that BEATMIXES — this is a check of a running seam's
     yield. Which record is on air here depends on how section 10 ended, and the
     fixture's 152 bpm record blends with nothing: there MIX NOW rightly performs
     its quick fade and the next seam is the new record's natural one, seconds
     away. So the draw is pointed at a partner the planner beatmixes from here. */
  {
    /* a hand's record left on the idle deck by the sections before IS the next
       (MIX NOW honours it, by design), and the one left here can be the 152 bpm
       record nothing beatmixes with: take it off, so the draw below decides */
    const idle = 1 - AE.active;
    if (DECKS.slots[idle].owner === 'hand') DECKS.eject(idle);
    const A0 = player.tracks[player.cur], t0 = activeDeck().a.currentTime;
    const blends = B => !!B && B !== A0 && planMixNow(mixOf(A0), mixOf(B), t0,
      { durA: activeDeck().a.duration, quickFade: 0.8, lead: BEATMIX_LEAD }).type === 'beatmix';
    if (!(MIXER.phase === 'armed' && MIXER.plan && MIXER.plan.type === 'beatmix' && blends(player.tracks[MIXER.next]))){
      let j = player.tracks.findIndex(blends);
      if (j < 0){ const B = allTracks().find(blends); if (B){ player.tracks.push(B); j = player.tracks.length - 1; } }
      if (j >= 0){ if (MIXER.phase === 'armed') MIXER.cancel('probe'); player._committedNext = j; }
    }
  }
  const now = MIXER.tryMixNow();
  for (let k = 0; k < 120 && MIXER.phase !== 'running'; k++) await sleep(100);
  for (let k = 0; k < 100 && !(MIXER.lastF > 0.15); k++) await sleep(50);
  const outSlot = AE.decks.indexOf(MIXER.outDeck), od = AE.decks[outSlot];
  // no seam ever ran: say so with the mixer's state, rather than reading a deck that is not there
  if (!od) return { a, noSeam: { now, phase: MIXER.phase, lastF: MIXER.lastF, plan: MIXER.plan && MIXER.plan.type, on: MIXER.on, playing: player.playing,
    loop: !!(typeof FX !== 'undefined' && FX.loop), x: DECKS.fader.x, mode: DECKS.fader.mode,
    // where the seam was waiting: A's clock against the plan's exit, and the incoming deck's readiness
    aT: +activeDeck().a.currentTime.toFixed(2), aDur: +activeDeck().a.duration.toFixed(2), aPaused: activeDeck().a.paused, aSeeking: activeDeck().a.seeking,
    startA: MIXER.plan && MIXER.plan.startA, fireAt: MIXER._fireAt, nRs: AE.decks[1 - AE.active].a.readyState, nSeeking: AE.decks[1 - AE.active].a.seeking,
    cue: typeof MIXER.cueing === 'function' ? MIXER.cueing(AE.decks[1 - AE.active]) : null, looper: typeof LOOPER !== 'undefined' ? { on: LOOPER.on, pending: LOOPER.pending, backing: !!LOOPER.backing } : null,
    hidden: document.hidden, repeat: player.repeat } };
  DECKS.faderGrab(); DECKS.faderMove(0.5);
  const hold = DECKS.faderRelease().act;
  const b = { now, outSlot, hold, manual: MIXER.phase, scene: typeof SEGUE !== 'undefined' ? !!SEGUE.seam : false };
  await sleep(150);
  // the fixture's 124 → 126 pair can sit at native tempo where it was parked: give it the glide a
  // 124 → 128 blend holds mid-way (written in the same task as the cancel, so no frame rewrites it)
  if (AE.decks.every(d => Math.abs(d.a.playbackRate - SPEED.rate) < 1e-6)){
    AE.decks[outSlot].a.playbackRate = SPEED.rate * 1.016; AE.decks[1 - outSlot].a.playbackRate = SPEED.rate * 0.984;
  }
  const rPre = AE.decks.map(d => d.a.playbackRate);
  MIXER.setOn(false);
  const rPost = AE.decks.map(d => d.a.playbackRate);
  await sleep(300);
  Object.assign(b, { rPre, rPost, rLate: AE.decks.map(d => d.a.playbackRate), speed: SPEED.rate, phase: MIXER.phase, outRolling: !od.a.paused, owner: DECKS.slots[outSlot].owner, x: DECKS.fader.x, mode: DECKS.fader.mode,
    gOut: od.gain.gain.value, nOut: od.norm, fOut: od.fader.gain.value });
  // (c) the transport paused under that held blend: both records stop, the hand's keeps its slot
  player.pause();
  await sleep(200);
  const c = { onPaused: AE.decks[AE.active].a.paused, handPaused: od.a.paused, owner: DECKS.slots[outSlot].owner, playing: player.playing };
  return { a, b, c };
});
R('a handle left at the far end with nothing rolling there is a hold, and the auto-DJ does not arm over the silenced record',
  fix.a.act === 'hold' && fix.a.x === fix.a.far && fix.a.mode === 'rest' && fix.a.on && fix.a.phase === 'idle', JSON.stringify(fix.a));
R('…AUTO from there brings the handle home to the record on air, its fader open', fix.a.auto && fix.a.home && Math.abs(fix.a.fOn - 1) < 0.02, JSON.stringify(fix.a));
if (fix.noSeam){
  // the mix-now never became a running seam: every check that needs one fails, with the mixer's word on why
  R('a running seam yielded and parked mid-way: a hold, the seam\'s room cue withdrawn', false, 'no seam ran: ' + JSON.stringify(fix.noSeam));
} else {
R('a running seam yielded and parked mid-way: a hold, the seam\'s room cue withdrawn', fix.b.now && fix.b.hold === 'hold' && fix.b.manual === 'manual' && !fix.b.scene, JSON.stringify(fix.b));
R('…MIX switched off hands the outgoing record to the hand: still playing at its trim, the handle and its fader where the hand left them',
  fix.b.phase === 'idle' && fix.b.outRolling && fix.b.owner === 'hand' && Math.abs(fix.b.x - 0.5) < 1e-6 && fix.b.mode === 'rest'
  && Math.abs(fix.b.gOut - fix.b.nOut) < 0.03 && Math.abs(fix.b.fOut - Math.SQRT1_2) < 0.03, JSON.stringify(fix.b));
R('…and keeps its tempo: neither record\'s rate moves when the mixer steps aside (the seam\'s glide carried into the decks\' pitch)',
  [0, 1].every(i => Math.abs(fix.b.rPost[i] - fix.b.rPre[i]) < 1e-6 && Math.abs(fix.b.rLate[i] - fix.b.rPre[i]) < 1e-6),
  JSON.stringify({ pre: fix.b.rPre, post: fix.b.rPost, late: fix.b.rLate, speed: fix.b.speed }));
// (the same check run on the previous commit's player fails: both rates snap back to SPEED.rate)
R('the transport paused under a held blend stops both records; the hand keeps its deck', fix.c.onPaused && fix.c.handPaused && fix.c.owner === 'hand' && !fix.c.playing,
  JSON.stringify(fix.c));
}

// ---- 12 · the transport's own crossfade is not the hand's to take; a record started under the handle takes the air
const own = await page.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  player.resume();
  for (let k = 0; k < 40 && !player.playing; k++) await sleep(50);
  await sleep(300);
  const nextI = player.tracks.findIndex((t, k) => k !== player.cur && t !== DECKS.track(0) && t !== DECKS.track(1));
  player.playIndex(nextI >= 0 ? nextI : (player.cur + 1) % player.tracks.length, { xfade: true, fadeSec: 3 });
  await sleep(250);
  const on = AE.active, r = 1 - on, rd = AE.decks[r];
  const d = { on, r, xfading: !!AE.xfading, retiringRolling: !rd.a.paused };
  d.grab = DECKS.faderGrab(r);
  BOOTH.key('cut', r);
  d.afterCut = { active: AE.active, x: DECKS.fader.x, mode: DECKS.fader.mode, hand: DECKS.fader.hand };
  const st = document.getElementById('boothSt' + (r ? 'B' : 'A'));
  BOOTH._tr.cue[r].down(); BOOTH._tr.cue[r].up();
  d.cueWord = st.textContent;
  await sleep(3400);
  Object.assign(d, { landed: !AE.xfading, active: AE.active, onRolling: !AE.decks[on].a.paused, playing: player.playing, rPaused: rd.a.paused });
  // the handle let go at the idle deck's end with nothing rolling there; PLAY on that deck commits it
  DECKS.faderGrab(DECKS.fader.x); DECKS.faderMove(r);
  const f = { rel: DECKS.faderRelease().act, x: DECKS.fader.x, mode: DECKS.fader.mode, want: DECKS.slots[r].trackIdx };
  f.play = DECKS.play(r);
  f.activeNow = AE.active; f.cur = player.cur;
  await sleep(300);
  Object.assign(f, { onPaused: AE.decks[on].a.paused, rRolling: !rd.a.paused, playing: player.playing, owner: DECKS.slots[r].owner });
  return { d, f };
});
R('the transport\'s own crossfade refuses the hand: no grab, CUT to the retiring deck leaves the handle at the incoming\'s end, CUE says busy',
  own.d.xfading && own.d.retiringRolling && own.d.grab === false && own.d.afterCut.active === own.d.on && own.d.afterCut.x === own.d.on
  && own.d.afterCut.mode === 'rest' && !own.d.afterCut.hand && /busy/.test(own.d.cueWord), JSON.stringify(own.d));
R('…and the fade lands on the incoming, still sounding, the retired record stopped', own.d.landed && own.d.active === own.d.on && own.d.onRolling && own.d.playing && own.d.rPaused,
  JSON.stringify(own.d));
R('PLAY on the deck the handle rests on takes the air at once: the transport\'s record follows, the silenced one stops',
  own.f.rel === 'hold' && own.f.x === own.d.r && own.f.play && own.f.activeNow === own.d.r && own.f.cur === own.f.want && own.f.onPaused && own.f.rRolling && own.f.playing
  && own.f.owner === 'free', JSON.stringify(own.f));

// ---- 13 · a HELD LOOP across a hand commit: the loop is the outgoing record's (cut in its timeline), so the
//          commit lets it go while that record is still on air — the handback lands on the deck it belongs
//          to, and the incoming record runs on from where it was, never yanked into the old one's loop time
const held = await page.evaluate(async () => {
  MIXER.setOn(false);
  const on = AE.active, other = 1 - on, od = AE.decks[on], nd = AE.decks[other];
  DECKS.focus = on;                               // the hand on the record on air: the tape is its
  FX.setLoop(4, false);
  const t = Date.now();
  while (!LOOPER.on && Date.now() - t < 15000) await new Promise(r => setTimeout(r, 30));
  const tape = LOOPER.on, loopStart = FX.loop ? FX.loop.start : null;
  FX.auto = true; FX._handT = 0;                  // the AUTO lamp tapped back on over the held loop (as its click does)
  DECKS.load(other, player.tracks[other === 0 ? 0 : 1]);
  await new Promise(r => setTimeout(r, 400));
  DECKS.play(other);
  await new Promise(r => setTimeout(r, 400));
  DECKS.faderGrab(on); DECKS.faderMove(0.5);
  await new Promise(r => setTimeout(r, 80));
  DECKS.faderMove(other);
  const ctBefore = nd.a.currentTime, t0 = performance.now();
  const v = DECKS.faderRelease();
  const after = { loop: !!FX.loop, on: LOOPER.on, backDeck: LOOPER.backing ? AE.decks.indexOf(LOOPER.backing.deck) : null, auto: FX.auto };
  await new Promise(r => setTimeout(r, 600));
  const dt = (performance.now() - t0) / 1000;
  return { tape, loopStart, act: v.act, active: AE.active, on, other, after, ctBefore, ctAfter: nd.a.currentTime, dt,
    loopNow: !!FX.loop, looperNow: LOOPER.on, gate: AE.busGate ? AE.busGate.gain.value : 1 };
});
R('a loop held on the record on air, the other pushed across: the commit lets the loop go ON THE OUTGOING DECK, and the incoming record runs on from where it was',
  held.tape && held.act === 'commit' && held.active === held.other && !held.after.loop
  && (!held.after.on || held.after.backDeck === held.on) && !held.loopNow && !held.looperNow
  && held.ctAfter > held.ctBefore && held.ctAfter - held.ctBefore < held.dt + 0.3 && held.gate > 0.9,
  JSON.stringify(held));
R('…and the commit is a deck action, not a hand on the rack: the AUTO the user turned back on over the loop stays on',
  held.after.auto === true, JSON.stringify({ autoAfterCommit: held.after.auto }));

// ---- 14 · THE BOOTH CLOSING UNDER THE HAND. Esc (or D) mid-drag hid the band under a gesture whose up
//          never came: for 320 ms boothOut draws it transformed, then it is display:none and 0 px wide,
//          and every later move read as B's end — the record on air silenced, or B committed on the up.
//          Each case waits 450 ms after the key, past the animation (at +80 ms the rect is still 344 px,
//          and a move that early passes even on the old code). These replay the four close scenarios
//          the finder's fuzzer raised: a blend held at 0.5, a press with A alone on air, the trace
//          (A on air, drawn to 0.3), and the long run after it (the held blend is no dead end).
await page.evaluate(() => {
  const an = AE.ctx.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0;
  AE.master.connect(an);
  window.__xfRms = () => { const b = new Float32Array(an.fftSize); an.getFloatTimeDomainData(b); let s = 0; for (const v of b) s += v * v; return Math.sqrt(s / b.length); };
  window.__xfOut = async (n, ms) => { let sum = 0, lo = Infinity; for (let k = 0; k < n; k++){ const r = window.__xfRms(); sum += r; lo = Math.min(lo, r); await new Promise(q => setTimeout(q, ms)); } return { mean: +(sum / n).toFixed(4), min: +lo.toFixed(4) }; };
});
// A on air at rest, the booth open; B rolling a hand's record under the shut handle (or stopped: rollB false).
// The booth is reopened the way a hand does it, with D: the key pokes the chrome, and a booth opened
// by toggle(true) alone in a room gone zen stays transparent to the pointer (#booth is .chrome)
const closeSetup = async rollB => {
  if (!(await page.evaluate(() => BOOTH.open))){ await page.keyboard.press('d'); await page.waitForTimeout(700); }
  return page.evaluate(async rollB => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    MIXER.setOn(false);
    if (MIXER.phase !== 'idle') MIXER.cancel('probe');
    for (let k = 0; k < 60 && AE.xfading; k++) await sleep(100);   // a transport fade still landing settles first
    if (!BOOTH.open){ BOOTH.toggle(true); await sleep(600); }
    if (AE.active !== 0){                         // a hand's commit puts deck A on air, wherever the checks above left it
      DECKS.load(0, player.tracks[0]); await sleep(400); DECKS.play(0); await sleep(300);
      DECKS.faderGrab(DECKS.fader.x); DECKS.faderMove(0); DECKS.faderRelease(); await sleep(400);
    }
    if (DECKS.fader.x !== 0 || DECKS.fader.mode !== 'rest'){ DECKS.faderGrab(DECKS.fader.x); DECKS.faderMove(0); DECKS.faderRelease(); }
    try { AE.decks[0].a.currentTime = 2; } catch (e){}
    const b = AE.decks[1];
    if (rollB){ if (b.a.paused){ DECKS.load(1, player.tracks[1]); await sleep(400); DECKS.play(1); } }
    else if (!b.a.paused) DECKS.pause(1);
    await sleep(400);
    // a real pointer must reach the band: whatever a key or a move raised over it is waited out (and named)
    const xf = document.getElementById('xfader');
    const name = n => n ? (n.id ? '#' + n.id : n.tagName.toLowerCase() + (n.className && typeof n.className === 'string' ? '.' + n.className.split(' ')[0] : '')) : null;
    const over = () => { const q = xf.getBoundingClientRect(); return document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2); };
    const first = name(over());
    for (let k = 0; k < 60 && over() !== xf; k++) await sleep(100);
    const r = xf.getBoundingClientRect();   // read once boothIn has landed: mid-animation the band is scaled
    return { x: r.left, y: r.top, w: r.width, h: r.height, reach: XF_REACH, active: AE.active, fx: DECKS.fader.x, mode: DECKS.fader.mode,
      rolling: [!AE.decks[0].a.paused, !b.a.paused], open: BOOTH.open, top: first === '#xfader' ? 'band' : first + ' → ' + (over() === xf ? 'band' : name(over())) };
  }, rollB);
};
const closeRead = () => page.evaluate(async () => ({ x: +DECKS.fader.x.toFixed(3), hand: DECKS.fader.hand, mode: DECKS.fader.mode, active: AE.active,
  rolling: AE.decks.map(d => !d.a.paused), faders: AE.decks.map(d => +d.fader.gain.value.toFixed(3)), out: await window.__xfOut(20, 15), open: BOOTH.open }));
const heldSaid = () => page.evaluate(() => [...document.querySelectorAll('#toasts .toast')].map(t => t.textContent).concat(TOAST_HELD.map(h => h.html))
  .some(t => /^Booth closed with the fader held at \d+% to B/.test(t)));
// a hand on the band drawn to f, Esc, and fader.hand read before any further pointer event
const dragThenEsc = async (s, f) => {
  const cy = s.y + s.h / 2, at = k => s.x + s.reach + k * (s.w - 2 * s.reach);
  await page.mouse.move(at(0), cy); await page.mouse.down();
  if (f > 0){ await page.mouse.move(at(f), cy, { steps: 6 }); await page.waitForTimeout(150); }
  const held = await page.evaluate(() => ({ hand: DECKS.fader.hand, x: +DECKS.fader.x.toFixed(3) }));
  await page.keyboard.press('Escape');
  const gone = await page.evaluate(() => ({ hand: DECKS.fader.hand, open: BOOTH.open }));
  await page.waitForTimeout(450);
  return { held, gone, cy, at };
};
{ // the blend held at 0.5 (xf-close-blend): the spec's case
  const s = await closeSetup(true);
  const g = await dragThenEsc(s, 0.5);
  const said = await heldSaid();
  await page.mouse.move(g.at(0.5) - 80, g.cy, { steps: 4 }); await page.mouse.up();
  await page.waitForTimeout(300);
  const a = await closeRead();
  R('Esc mid-blend lets the hand go at once (fader.hand false before any further pointer event), and the held blend is said',
    s.active === 0 && s.rolling[0] && s.rolling[1] && /band$/.test(s.top) && g.held.hand && Math.abs(g.held.x - 0.5) < 0.04 && !g.gone.hand && !g.gone.open && said,
    JSON.stringify({ setup: s, held: g.held, gone: g.gone, said }));
  R('…and a move and the up after the close read nothing: the blend stays at 0.5, A on air, both rolling at 0.707, the master sounding',
    Math.abs(a.x - 0.5) < 0.03 && !a.hand && a.active === 0 && a.rolling[0] && a.rolling[1] && a.faders.every(v => Math.abs(v - Math.SQRT1_2) < 0.05) && a.out.mean > 0.003,
    JSON.stringify(a));
}
{ // A alone on air, a press on the band, Esc, a move: A stays on air and sounding
  const s = await closeSetup(false);
  const g = await dragThenEsc(s, 0);
  await page.mouse.move(g.at(0) + 120, g.cy, { steps: 4 }); await page.mouse.up();
  await page.waitForTimeout(300);
  const a = await closeRead();
  R('A alone on air, the band pressed and the booth closed: the handle stays at A, the record on air sounding',
    s.active === 0 && s.rolling[0] && !s.rolling[1] && s.top !== null && /band$/.test(s.top) && g.held.hand && !g.gone.hand && a.x === 0 && a.active === 0 && a.rolling[0] && a.faders[0] > 0.99 && a.out.mean > 0.003,
    JSON.stringify({ setup: s, held: g.held, gone: g.gone, after: a }));
}
{ // the trace (xf-close-trace): A on air, the hand drew 0.3, Esc, then the hand went on to B's end and let go
  const s = await closeSetup(true);
  const g = await dragThenEsc(s, 0.3);
  await page.mouse.move(g.at(1), g.cy, { steps: 6 }); await page.mouse.up();
  await page.waitForTimeout(300);
  const a = await closeRead();
  R('the trace: drawn to 0.3 and closed, the hand gone at once; the moves to B\'s end after it change nothing — 0.3, faders 0.891 / 0.454, A on air',
    s.active === 0 && /band$/.test(s.top) && g.held.hand && Math.abs(g.held.x - 0.3) < 0.04 && !g.gone.hand && Math.abs(a.x - 0.3) < 0.03 && a.active === 0 && a.rolling[0] && a.rolling[1]
    && Math.abs(a.faders[0] - Math.cos(a.x * Math.PI / 2)) < 0.03 && Math.abs(a.faders[1] - Math.sin(a.x * Math.PI / 2)) < 0.03 && a.out.mean > 0.003,
    JSON.stringify({ setup: s, held: g.held, gone: g.gone, after: a }));
  // the long run after it (xf-close-long): the old code held the master at 0 for the rest of the record
  const long = await page.evaluate(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    MIXER.setOn(true);
    const on = AE.active, d = AE.decks[on], cur0 = player.cur;
    // the hand's record is re-cued, so the one on air is the first to run out: under load the hand's could
    // end first, the handle go home, and the auto-DJ rightly mix the record on air out before its end
    try { AE.decks[1 - on].a.currentTime = 2; d.a.currentTime = Math.max(0, d.a.duration - 5); } catch (e){}
    await sleep(200);
    const v = [], t0 = performance.now();
    while (!d.a.ended && !d.a.paused && AE.active === on && performance.now() - t0 < 9000){ v.push(window.__xfRms()); await sleep(100); }
    const end = { ended: d.a.ended, active: AE.active, x: +DECKS.fader.x.toFixed(3), hand: DECKS.fader.hand, phase: MIXER.phase };
    await sleep(1500);
    const next = { moved: player.cur !== cur0, cur: player.tracks[player.cur].title, playing: player.playing, active: AE.active, rolling: !activeDeck().a.paused,
      x: +DECKS.fader.x.toFixed(3), mode: DECKS.fader.mode, out: await window.__xfOut(20, 15) };
    let armed = false;
    for (let k = 0; k < 100 && !armed; k++){ armed = MIXER.phase === 'armed' || MIXER.phase === 'running'; if (!armed) await sleep(100); }
    let ran = MIXER.phase === 'running';
    if (armed && !ran){
      const nd = activeDeck(), exitAt = MIXER.exitTime(nd.a.duration, MIXER.plan, player.tracks[player.cur]);
      if (exitAt - 1 > nd.a.currentTime){ try { nd.a.currentTime = exitAt - 1; } catch (e){} }
      for (let k = 0; k < 120 && !ran; k++){ ran = MIXER.phase === 'running'; if (!ran) await sleep(100); }
    }
    return { n: v.length, quiet: v.filter(r => r < 0.002).length, mean: +(v.reduce((p, q) => p + q, 0) / Math.max(1, v.length)).toFixed(4), end, next, armed, ran };
  });
  R('…and the held blend is no dead end: the record on air sounds to its end, the next takes the air, and the transition after it is a mix again',
    long.n >= 5 && long.quiet <= 3 && long.mean > 0.003 && long.next.moved && long.next.playing && long.next.rolling && long.next.out.mean > 0.003 && long.armed && long.ran,
    JSON.stringify(long));
}

R('no page errors', errors === 0, errors + ' errors');
console.log(`\n${results.filter(Boolean).length}/${results.length} crossfader checks passed`);
await browser.close(); server.close();
process.exit(results.every(Boolean) ? 0 : 1);
