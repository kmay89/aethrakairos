/* BOOTH PROBE — does the performance layer actually DO anything?
 *
 * A booth is the easiest thing in an app to fake. Pads light, knobs move, labels
 * update, and none of it reaches the sound; every unit test passes because the
 * arithmetic was never the hard part. So this measures OUTPUT — an analyser on
 * the rack's own out, after the effect — and asks whether the room changed.
 *
 * THE INSTRUMENT, and why it is built this way. The first version compared the
 * master's spectrum with an effect bypassed against the master's spectrum a
 * second later with it engaged, and the readings were nonsense: measured on the
 * fixture, the >4kHz band of the DRY signal alone ran 0 → 31554 → 1168 across
 * three consecutive reads. That is not an effect, that is music. A spectrum
 * taken at two different moments of a song compares two different songs.
 *
 * So the rack is characterised on a BENCH: its input is swapped off the bus and
 * onto a deterministic generated signal — pink noise for the filters and the
 * gate, a sine for the saturation — measured, and swapped back. The nodes, the
 * params and FX.apply() under test are the real ones; only the signal holds
 * still. Sharp thresholds become meaningful because the same signal goes in
 * every run.
 *
 * A bench can be wired to nothing, though, so it is paired with one check on the
 * REAL music: the gate, measured in the time domain. A gate's signature is that
 * the level repeatedly falls to near-silence and returns, which no amount of
 * musical variation imitates — so it proves the rack is in the path of the
 * actual playing track, which is what the bench cannot prove.
 *
 *   transport  a loop must actually hold the music it was cut from — judged
 *              at the output, lap against lap, at its own period — and a roll
 *              must return the playhead to real time: the one difference that
 *              makes them two controls rather than one.
 *   safety     nothing here may stop, mute or strand playback, and the whole
 *              rack must return to bypass on release. A booth that leaves the
 *              master filtered after a track change is worse than no booth.
 *
 * ONE MORE LESSON, PAID FOR: the fixture's tracks are 20-30s and the run is
 * longer than that, so playback used to walk off the end mid-measurement — and
 * a track change calls FX.release(), which parks the rack. Readings were being
 * taken with the effect switched off by the app, on a different song. Every
 * timed check now runs under deck(), which fails loudly if the track changed
 * underneath it rather than quietly reporting the wrong number.
 *
 *   node tools/booth_probe.mjs /tmp/mb8-mix                   # measurement conditions
 *   MB8_PROBE_RENDER=1 node tools/booth_probe.mjs /tmp/mb8-mix  # with the visualizer running
 *   MB8_CHROME=/path/to/chromium …                              # another browser binary
 */
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync, copyFileSync } from 'fs';
import { join, extname, dirname } from 'path';
import { fileURLToPath } from 'url';

const DIR = process.argv[2] || '/tmp/mb8-mix';
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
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
  const headers = { 'Content-Type': MIME[extname(f)] || 'application/octet-stream',
    'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' };
  const range = req.headers.range && req.headers.range.match(/bytes=(\d+)-(\d*)/);
  if (range){
    const s0 = +range[1], e = range[2] ? +range[2] : data.length - 1;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${s0}-${e}/${data.length}`,
      'Content-Length': e - s0 + 1 });
    res.end(data.subarray(s0, e + 1));
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': data.length });
    res.end(data);
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ executablePath: process.env.MB8_CHROME || '/opt/pw-browsers/chromium',
  args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=swiftshader',
    '--enable-unsafe-swiftshader'] });
const page = await (await browser.newContext()).newPage();
let pass = 0, fail = 0, open = 0;
const R = (name, ok, detail) => {
  if (ok) pass++; else fail++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail ? '  · ' + detail : ''));
};
/* A KNOWN-OPEN DEFECT IS NOT A TEST FAILURE — it is a number with a name, same
 * convention as mix_probe. OPEN items print their measurement and do not affect
 * the exit code; when one starts holding, promote it to R(). */
const O = (name, ok, detail) => {
  open++;
  console.log((ok ? '  ok?  ' : '  OPEN ') + name + (detail ? '  · ' + detail : ''));
};
const errs = [];
const NOISE = /404|Failed to fetch|net::ERR|NotAllowedError|The play\(\) request/;
page.on('pageerror', e => { const m = String(e).split('\n')[0]; if (!NOISE.test(m.slice(0, 60))) errs.push(m); });
await page.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
await page.addInitScript(v => { window.__probeRender = v; }, process.env.MB8_PROBE_RENDER === '1');
await page.goto(base, { waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 40000 });
await page.evaluate(() => {
  for (const id of ['firstRun', 'help', 'coach', 'onboard', 'library', 'console', 'playlist', 'emptyState', 'splash'])
    { const n = document.getElementById(id); if (n) n.style.display = 'none'; }
  /* QUIET THE RENDERER, as mix_probe does. Under SwiftShader the visualizer
   * pins the main thread to a few frames a second and this run never finished
   * on a software GPU — it hung between the brake and the parked-state check.
   * Everything measured here is scheduled on the audio clock, so starving the
   * draw changes what can be SEEN, not what plays. MB8_PROBE_RENDER=1 leaves it
   * running, for the cases where frame rate is the thing under test. */
  if (!window.__probeRender){
    if (typeof POWER !== 'undefined') POWER.set('eco', false);
    const cv = document.getElementById('glcanvas');
    if (cv) cv.style.display = 'none';
    try { if (typeof renderer !== 'undefined' && renderer && renderer.render) renderer.render = () => {}; } catch (e){}
  }
});

const started = await page.evaluate(() => {
  if (!player.tracks.length) return null;
  /* repeat:'one' is the switch that disables the app's auto-crossfade (see the
     `player.repeat !== 'one'` guard on it). Without it the crate hands over to
     the next track a whole XFADE before the end, mid-measurement, and a hand-over
     calls FX.release(). Between this and the deck watchdog below, nothing can
     change track under a reading except the probe itself. */
  player.repeat = 'one'; player.shuffle = false;
  MIXER.setOn(false);                       // the seam is measured elsewhere; this is the booth
  player.playIndex(0);
  return player.tracks[0].title;
});
if (!started){ console.log('fixture has no tracks'); await browser.close(); server.close(); process.exit(1); }
await page.waitForFunction('player.playing && AE.fx && activeDeck() && activeDeck().a.currentTime > 0.5',
  null, { timeout: 40000 });
R('the FX rack is inserted on the master', await page.evaluate(() => !!(AE.fx && AE.fx.out && AE.fx.insIn && AE.fx.rvSend)),
  'bus → eq → filter → gate → insert slot → echo/reverb returns → master');

/* KEEP THE FIXTURE FROM RUNNING OUT UNDER A MEASUREMENT. Every track here is
   20-30 s and this run is minutes; a track that ends calls playIndex, which calls
   FX.release(), which parks the rack. That is correct behaviour and it was
   quietly destroying readings — a filter measured as "47% of dry kept" turned out
   to be a filter the app had switched off half way through. BOTH decks are held
   back, not just the active one: the idle deck is still rolling whatever it was
   playing, and its `ended` is what advances the crate underneath us. Nothing the
   booth does depends on where in a file the playhead sits, so this changes no
   measurement — it only stops the crate moving during one. */
await page.evaluate(() => {
  const act = AE.active;
  (AE.decks || []).forEach((d, i) => {          // an earlier hand-over may have left one rolling
    if (i !== act && d && d.a && !d.a.paused){ try { d.a.pause(); } catch (e){} }
  });
  setInterval(() => {
    for (const d of (AE.decks || [])){
      const a = d && d.a;
      if (FX.loop) continue;                    // never fight a loop the probe is measuring
      if (a && !a.paused && isFinite(a.duration) && a.duration > 8 && a.currentTime > a.duration - 4)
        { try { a.currentTime = 1; } catch (e){} }
    }
  }, 300);
});

await page.evaluate(() => {
  /* THE TAPS. Two, because the questions are different shapes: a spectrum
     analyser answers "which bands are here", and a short time-domain window
     answers "is the level being taken away and given back". Using the first for
     the second is what made the gate unmeasurable — an FFT over 2048 samples
     (46 ms) with smoothing on cannot see a 45 ms hole. */
  /* 16384 samples — 371 ms — because the bottom of the range is the point. A
     2048-sample window cannot resolve a 60 Hz cycle, so those bins wander by
     several percent between reads, and in linear power on a pink signal they are
     also the biggest contributors. That variance alone made a bypassed filter
     differ from a bypassed filter by 5%. Resolution, not averaging, is the fix. */
  const an = AE.ctx.createAnalyser();
  an.fftSize = 16384; an.smoothingTimeConstant = 0.3;
  AE.fx.out.connect(an);
  /* IN LINEAR POWER, NOT BYTES. getByteFrequencyData is a dB scale clamped at
     -100 dB, so a band the filter has cut by 46 dB still comes back as a
     respectable byte value — sum 800 of those and a demolished low end reads as
     "101% of dry". The first pass at this probe believed that number. Float dB
     converted back to power makes a cut a cut: -46 dB is 0.002 of the original,
     which is what the ear hears and what a threshold can be set against. */
  window.__spec = () => {
    const b = new Float32Array(an.frequencyBinCount);
    an.getFloatFrequencyData(b);
    const nyq = AE.ctx.sampleRate / 2, per = nyq / b.length;
    /* THREE BANDS, and the bottom of the range left out of all of them. Below
       ~60 Hz a 46 ms window cannot resolve a cycle, so those bins wander — and
       in LINEAR power they are also the largest, because the bench signal is
       pink. Including them made a bypassed filter differ from a bypassed filter
       by several percent. What is measured is what can be measured. */
    let lo = 0, mid = 0, hi = 0, all = 0;
    for (let i = 0; i < b.length; i++){
      const f = i * per;
      if (f < 60) continue;
      const p = b[i] <= -180 ? 0 : Math.pow(10, b[i] / 10);
      all += p;
      if (f < 500) lo += p; else if (f < 4000) mid += p; else hi += p;
    }
    return { lo, mid, hi, all };
  };
  const td = AE.ctx.createAnalyser();
  td.fftSize = 256; td.smoothingTimeConstant = 0;     // 5.8 ms, unsmoothed
  AE.fx.out.connect(td);
  window.__rms = () => {
    const b = new Float32Array(td.fftSize);
    td.getFloatTimeDomainData(b);
    let s = 0; for (let i = 0; i < b.length; i++) s += b[i] * b[i];
    return Math.sqrt(s / b.length);
  };

  /* THE BENCH. The rack's input is swapped off the bus and onto a signal that
     holds still, so a spectrum measured now and a spectrum measured in four
     seconds differ only by what the rack did to them. Everything under test —
     nodes, params, FX.apply() — is the shipping rack; only the source changes.
     The generator is seeded, so the same signal is measured every run. */
  /* TWO BENCHES. The master units are measured with the bench on the rack's
     input, as before. The FILTER moved onto the deck strip (the DJ norm: one
     per channel, driven by the hand on that deck through an arbiter), so it is
     measured with the bench on the hand deck's own chain — the element's source
     stepped off the strip, the bench in its place, the whole strip and the rack
     after it under test. */
  window.__benchOn = (mode, where) => {
    const ctx = AE.ctx, sr = ctx.sampleRate, len = Math.floor(sr * 2);
    const buf = ctx.createBuffer(1, len, sr);
    const d = buf.getChannelData(0);
    if (mode === 'sine'){
      // 900 Hz. A tanh is odd-symmetric, so saturation lands harmonics at 2700,
      // 4500, 6300 — a >4kHz band that is empty when clean and full when driven.
      for (let i = 0; i < len; i++) d[i] = Math.sin(2 * Math.PI * 900 * i / sr) * 0.9;
    } else {
      let s = 12345, b0 = 0, b1 = 0, b2 = 0;          // seeded LCG → pinkish noise
      for (let i = 0; i < len; i++){
        s = (s * 1103515245 + 12345) & 0x7fffffff;
        const w = s / 0x40000000 - 1;
        b0 = 0.99765 * b0 + w * 0.0990460;
        b1 = 0.96300 * b1 + w * 0.2965164;
        b2 = 0.57000 * b2 + w * 1.0526913;
        d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.22;     // ≈ −8.6 dBFS: programme level at this rack
      }
    }
    const src = ctx.createBufferSource();
    src.buffer = buf; src.loop = true;
    /* THE MUSIC STEPS ASIDE — off the strips, not off the bus. Since the
       platter took its seat the rack is fed by busGate → vinyl → fx.in, so
       `AE.bus.disconnect(AE.fx.in)` throws (caught, and silently) and the
       first version of this bench measured pink noise WITH the fixture's
       synth underneath it. Lifting each deck's source off its own strip is
       exact on both paths — and the strip now begins at the deck's loop tape
       when one is seated (src → tape → shelf), so the source is lifted off
       whichever node it feeds. */
    for (const d of AE.decks) if (d && d.src && d.shelf){ try { d.src.disconnect(d.tape || d.shelf); } catch (e){} }
    if (where === 'deck'){
      const d = AE.decks[DECKS.handSlot()];
      src.connect(d.shelf);
    } else src.connect(AE.fx.in);
    src.start();
    window.__masterWas = AE.master.gain.value;
    AE.master.gain.value = 0;                          // measured at fx.out, not heard
    window.__bench = src;
  };
  window.__benchOff = () => {
    try { window.__bench.stop(); window.__bench.disconnect(); } catch (e){}
    window.__bench = null;
    for (const d of AE.decks) if (d && d.src && d.shelf){ try { d.src.connect(d.tape || d.shelf); } catch (e){} }
    if (window.__masterWas != null) AE.master.gain.value = window.__masterWas;
  };
  window.__deckId = () => {
    const d = activeDeck();
    return player.cur + '|' + (d && d.a ? d.a.src : '') + '|' + (player.playing ? 1 : 0);
  };
});
// average a few reads: one frame of a spectrum is noise, several are a measurement
/* averaged over AUDIO time, not over a count of timer ticks: on a starved
   renderer a 40 ms interval stretches to 150, so "fifty reads" covered three
   times the stretch of signal it meant to and two windows over the same looped
   noise no longer saw the same noise — the detent read 0.1 % off bypass one run
   and 3.6 % the next with identical filter parameters on both sides */
const spec = async ms => page.evaluate(t => new Promise(res => {
  const acc = { lo: 0, mid: 0, hi: 0, all: 0 }; let n = 0;
  const t0 = AE.ctx.currentTime;
  const iv = setInterval(() => {
    const s = window.__spec();
    for (const k of ['lo', 'mid', 'hi', 'all']) acc[k] += s[k];
    n++;
    if (n * 40 >= t && (AE.ctx.currentTime - t0) * 1000 >= t){
      clearInterval(iv);
      const o = { n }; for (const k of ['lo', 'mid', 'hi', 'all']) o[k] = acc[k] / n;
      res(o);
    }
  }, 40);
}), ms);
// the envelope, sampled far faster than any beat division: 120 reads over 1.2 s
const env = () => page.evaluate(() => new Promise(res => {
  const v = []; let n = 0;
  const iv = setInterval(() => { v.push(window.__rms()); if (++n >= 120){ clearInterval(iv); res(v); } }, 10);
}));
/* THE CONTRAST, as the 5th percentile over the 95th. A gate drops the level to
   near-silence on every slice and gives it back; music that is merely loud and
   quiet does not repeatedly touch zero. Percentiles rather than min and max, so
   one unlucky read cannot decide the check either way — and against the 95th
   rather than the MEAN, because at full depth this gate is open for only 18% of
   each slice, which pulls the mean down into the hole and flatters the ratio
   until it means nothing. Top against bottom is what a gate does. */
const floor = a => {
  const s = a.slice().sort((x, y) => x - y);
  const hi = s[Math.floor(a.length * 0.95)];
  return hi > 0 ? s[Math.floor(a.length * 0.05)] / hi : 1;
};

const setFx = (unit, amount, div, mix) => page.evaluate(([u, a, d, m]) => {
  FX.auto = false;
  if (d) FX.div = d;
  FX.set(u, a, m == null ? undefined : m);
}, [unit, amount, div || null, mix == null ? null : mix]);
// restart the fixture's first track so a timed section has runway; these tracks
// are 20-30 s and a track change parks the rack
const freshTrack = async () => {
  await page.evaluate(() => { player.playIndex(0); });
  /* AND WAIT FOR THE DECK TO ACTUALLY BE THE NEW ONE. activeDeck() still points at
     the outgoing deck for a moment after playIndex, and that deck is seconds into
     its own track — so waiting for "currentTime > 0.4" was satisfied instantly by
     the track we were trying to leave, and the id captured here belonged to it.
     The upper bound is the whole fix: only a freshly started track is near zero. */
  await page.waitForFunction(
    'player.playing && player.cur === 0 && activeDeck() && activeDeck().a.currentTime > 0.4'
    + ' && activeDeck().a.currentTime < 5', null, { timeout: 20000 });
  return page.evaluate(() => window.__deckId());
};
// what the deck was doing when a timed measurement started, and whether it is
// still doing it — a reading taken across a track change is not a reading
const deckHeld = async id => {
  const now = await page.evaluate(() => window.__deckId()
    + '|t=' + (activeDeck() ? activeDeck().a.currentTime.toFixed(1) : '?'));
  if (now.slice(0, id.length) === id) return true;
  console.log('     (the deck changed under this measurement: ' + id + ' → ' + now + ')');
  return false;
};

console.log('\nthe rack — each unit measured against a signal that holds still');
// the FILTER lives on the deck strip now: its bench goes through the hand deck's chain
await page.evaluate(() => window.__benchOn('pink', 'deck'));
await setFx('', 0);
await page.waitForTimeout(400);
const dry = await spec(500);

// FILTER, hard left: a closed lowpass must take the top off the room
await setFx('filter', 0.02);
await page.waitForTimeout(400);
const lowpass = await spec(500);
const hiKept = dry.hi > 0 ? lowpass.hi / dry.hi : 1;
R('filter: hard left closes the top down', hiKept < 0.25,
  'high band kept ' + (hiKept * 100).toFixed(0) + '% of dry');
// FILTER, hard right: a high highpass must take the bottom out
await setFx('filter', 0.98);
await page.waitForTimeout(400);
const hipass = await spec(500);
const loKept = dry.lo > 0 ? hipass.lo / dry.lo : 1;
R('filter: hard right takes the bottom out', loKept < 0.35,
  'low band kept ' + (loKept * 100).toFixed(0) + '% of dry');
/* AND THE CENTRE IS A REAL DETENT — not "nearly open", which is the usual way a
   bipolar filter knob is wrong. On the bench this can be asserted tightly: the
   same noise through the centre position must come back the same shape. */
/* THE CENTRE IS A REAL DETENT — measured band by band, because "nearly open" is
   the usual way a bipolar filter knob is quietly wrong and a single summed number
   hides a tilt. Averaged over 2.04 s, one full turn of the 2 s noise loop, so
   both readings see the same signal; and against a bypass taken immediately
   before rather than four seconds and two filter sweeps earlier. */
await setFx('', 0); await page.waitForTimeout(300);
const dryNow = await spec(2040);
await setFx('filter', 0.5);
await page.waitForTimeout(300);
const centre = await spec(2040);
const bands = ['lo', 'mid', 'hi'].map(k => Math.abs(centre[k] - dryNow[k]) / Math.max(1e-12, dryNow[k]));
const worst = Math.max.apply(null, bands);
R('filter: the centre detent is genuinely bypass', worst < 0.03,
  'lo/mid/hi within ' + bands.map(x => (x * 100).toFixed(1) + '%').join(' / ') + ' of bypass');
// the resonance law: a half-closed lowpass lifts the band just under its corner (Q 1.5 at x = −0.5), and the detent is Butterworth.
// A LP/HP biquad reads its Q in dB, so the node carries qDb of the linear law (Butterworth = −3.01 dB)
const qRead = await page.evaluate(() => {
  const d = AE.decks[DECKS.handSlot()];
  return { q: +d.filter.Q.value.toFixed(2), hpq: +d.hp.Q.value.toFixed(2), lp: Math.round(d.filter.frequency.value), hp: Math.round(d.hp.frequency.value),
    want: +Q_FLAT_DB.toFixed(2) };
});
R('filter: the detent is Butterworth on both biquads, wide open', Math.abs(qRead.q - qRead.want) < 0.05 && Math.abs(qRead.hpq - qRead.want) < 0.05 && qRead.lp > 18000 && qRead.hp < 40,
  JSON.stringify(qRead));
await setFx('filter', 0.25); await page.waitForTimeout(350);
const qHalf = await page.evaluate(() => { const d = AE.decks[DECKS.handSlot()]; return { q: +d.filter.Q.value.toFixed(2), lp: Math.round(d.filter.frequency.value), want: +qDb(fxFilterQ(-0.5)).toFixed(2) }; });
R('filter: half way left the corner squelches — the Q law reaches the deck', Math.abs(qHalf.q - qHalf.want) < 0.08 && qHalf.lp < 3000 && qHalf.lp > 300, JSON.stringify(qHalf));
await setFx('', 0); await page.waitForTimeout(300);
await page.evaluate(() => { window.__benchOff(); window.__benchOn('pink'); });   // the master units: the bench on the rack's input
await page.waitForTimeout(300);

// THE EQ: a kill must take its band out of the room and leave the others alone;
// FLAT must be bypass to the same standard as the filter's detent
await setFx('', 0); await page.waitForTimeout(300);
const dryEq = await spec(1020);
await page.evaluate(() => FX.setEq('lo', EQ_KILL_DB)); await page.waitForTimeout(400);
const killLo = await spec(1020);
R('eq: KILL LOW takes the bottom out of the mix', dryEq.lo > 0 && killLo.lo / dryEq.lo < 0.15 && killLo.hi / dryEq.hi > 0.8,
  'low kept ' + (100 * killLo.lo / dryEq.lo).toFixed(1) + '% · high kept ' + (100 * killLo.hi / dryEq.hi).toFixed(0) + '%');
await page.evaluate(() => { FX.setEq('lo', EQ_KILL_DB); FX.setEq('hi', EQ_KILL_DB); }); await page.waitForTimeout(400);
const killHi = await spec(1020);
R('eq: KILL HI takes the top off, and pressing KILL LOW again gave the bottom back', dryEq.hi > 0 && killHi.hi / dryEq.hi < 0.15 && killHi.lo / dryEq.lo > 0.8,
  'high kept ' + (100 * killHi.hi / dryEq.hi).toFixed(1) + '% · low kept ' + (100 * killHi.lo / dryEq.lo).toFixed(0) + '%');
await page.evaluate(() => FX.flatEq()); await page.waitForTimeout(400);
const flat = await spec(2040);
const flatBands = ['lo', 'mid', 'hi'].map(k => Math.abs(flat[k] - dryEq[k]) / Math.max(1e-12, dryEq[k]));
// (8%, not the detent's 3%: this reading is four seconds and two kills away from
// its dry, and under load the sampler misses enough of the 2 s noise loop to
// move a low band by a few percent on its own)
R('eq: FLAT is bypass', Math.max.apply(null, flatBands) < 0.08,
  'lo/mid/hi within ' + flatBands.map(x => (x * 100).toFixed(1) + '%').join(' / ') + ' of dry');

// DRIVE: saturation adds harmonics — energy above a tone that had none
await page.evaluate(() => { window.__benchOff(); window.__benchOn('sine'); });
await setFx('', 0);
await page.waitForTimeout(400);
const clean = await spec(500);
await setFx('drive', 1);
await page.waitForTimeout(400);
const driven = await spec(500);
// as a share of the tone's own energy, so the reading does not depend on level
const upTop = x => x.all > 0 ? x.hi / x.all : 0;
R('drive: saturation puts energy up top that was not there', upTop(driven) > upTop(clean) * 4,
  'above 4k: ' + (upTop(clean) * 100).toFixed(3) + '% of a clean 900 Hz tone → '
    + (upTop(driven) * 100).toFixed(3) + '% driven');
/* …AND AT THE SAME LOUDNESS, measured on programme-shaped material: the makeup
   table is RMS-matched on a pink reference at programme level, which is what
   music is. A 0.9-peak sine is hotter than any mastered record and a
   saturator squashes it (that is a limiter's behaviour, not a volume jump),
   so the loudness question is asked of the pink bench, not the tone. */
const lvl = x => 10 * Math.log10(Math.max(1e-12, x.all));
await page.evaluate(() => { window.__benchOff(); window.__benchOn('pink'); });
await setFx('', 0); await page.waitForTimeout(400);
const pinkClean = await spec(1020);
await setFx('drive', 1); await page.waitForTimeout(400);
const pinkDriven = await spec(1020);
R('drive: and at the same loudness — a colour, not a volume jump', Math.abs(lvl(pinkDriven) - lvl(pinkClean)) < 1.5,
  (lvl(pinkDriven) - lvl(pinkClean)).toFixed(2) + ' dB driven against clean, on pink at programme level');
// the insert slot is exact bypass: with DRIVE parked the unit is not even connected
await setFx('', 0); await page.waitForTimeout(400);
const slot = await page.evaluate(() => ({ insert: AE.fx.insert, wet: +AE.fx.insWet.gain.value.toFixed(3), dry: +AE.fx.insDry.gain.value.toFixed(3) }));
R('the insert slot is empty and dry when no unit is up', slot.insert === '' && slot.wet < 0.01 && Math.abs(slot.dry - 1) < 0.01, JSON.stringify(slot));
// ECHO: a real tail that the parked rack does not carry — fed a sine, then the send pulled, the return keeps ringing and then dies
await setFx('echo', 0.7, null, 0.5); await page.waitForTimeout(900);
const echoed = await page.evaluate(() => ({ send: +AE.fx.send.gain.value.toFixed(3), fb: +Math.max(AE.fx.fb.gain.value, AE.fx.fbX.gain.value).toFixed(3), wet: +AE.fx.wet.gain.value.toFixed(3),
  law: fxEchoGains(0.7), delay: +AE.fx.delay.delayTime.value.toFixed(3), want: +fxTime(FX.div, FX.bpm()).toFixed(3) }));
R('echo: the gain law reaches the nodes — send, feedback and the return, on the beat', Math.abs(echoed.send - echoed.law.send) < 0.02 && Math.abs(echoed.fb - echoed.law.fb) < 0.02
  && echoed.wet > 0.05 && Math.abs(echoed.delay - echoed.want) < 0.01, JSON.stringify(echoed));
await setFx('', 0);
await page.waitForTimeout(1500);
const rung = await page.evaluate(() => ({ fb: +Math.max(AE.fx.fb.gain.value, AE.fx.fbX.gain.value).toFixed(3), wet: +AE.fx.wet.gain.value.toFixed(3), send: +AE.fx.send.gain.value.toFixed(3) }));
R('echo: switched off, the feedback and the return are parked — no tail outlives the unit', rung.fb < 0.02 && rung.wet < 0.02 && rung.send < 0.01, JSON.stringify(rung));
// REVERB: the convolver is seated only while the unit is up, and gone after
await setFx('reverb', 0.5, null, 0.6); await page.waitForTimeout(600);
const rvOn = await page.evaluate(() => ({ on: !!AE.fx.rvOn, conv: !!(AE.fx.rvConv && AE.fx.rvConv.buffer), len: AE.fx.rvConv ? +(AE.fx.rvConv.buffer.duration).toFixed(2) : 0, wet: +AE.fx.rvWet.gain.value.toFixed(3) }));
R('reverb: the room is built on first use and seated while REVERB is up', rvOn.on && rvOn.conv && rvOn.len > 1 && rvOn.wet > 0.05, JSON.stringify(rvOn));
await setFx('', 0); await page.waitForTimeout(3000);
const rvOff = await page.evaluate(() => ({ on: !!AE.fx.rvOn, wet: +AE.fx.rvWet.gain.value.toFixed(3) }));
R('reverb: and unseated once its tail has gone', !rvOff.on && rvOff.wet < 0.02, JSON.stringify(rvOff));

/* GATE: the point is not that it is quieter, it is that the sound is
   PERIODICALLY taken away — a fader lowers the level, a gate removes it and
   gives it back in time. Measured on the bench first, where noise has an almost
   constant envelope and the hole is unmistakable. */
await page.evaluate(() => { window.__benchOff(); window.__benchOn('pink'); });
await setFx('', 0); await page.waitForTimeout(400);
const openB = floor(await env());
await setFx('gate', 1, 0.5);
await page.waitForTimeout(400);
const gateB = floor(await env());
R('gate: the sound is taken away and given back, not just turned down',
  gateB < 0.25 && gateB < openB * 0.4,
  'quiet/loud ' + openB.toFixed(2) + ' open → ' + gateB.toFixed(2) + ' gated');
await setFx('', 0);
await page.evaluate(() => window.__benchOff());
await page.waitForTimeout(400);

/* ---- and the bench is wired to the real thing ---- */
console.log('\nthe music — the bench proves the rack works, this proves it is in the path');
let id = await freshTrack();
await setFx('', 0); await page.waitForTimeout(300);
const openM = floor(await env());
await setFx('gate', 1, 1);
await page.waitForTimeout(400);
const gateM = floor(await env());
R('the gate reaches the actual playing track, not a test signal',
  (await deckHeld(id)) && gateM < openM * 0.4,
  'quiet/loud ' + openM.toFixed(2) + ' open → ' + gateM.toFixed(2) + ' gated on the music');
await setFx('', 0);

/* ---- transport: the one difference that makes loop and roll two controls ---- */
console.log('\nthe transport — a loop latches on the grid, a roll returns you to real time');
id = await freshTrack();
await page.evaluate(() => FX.release());
await page.waitForTimeout(300);
/* THE LOOP IS JUDGED BY WHAT THE ROOM HEARS. This check used to read the
   deck's playhead, and then the loop's own schedule — and both were believed
   while the speaker played something else. The old tape (a ScriptProcessor on
   the master, its blocks handed to the main thread) drifted 130–150 ms off its
   own clock under a busy renderer, cut its loop across the re-seek's first
   wrap, and looped THAT splice on every lap — three onsets a cycle where the
   music has two — while the schedule this check computed its position from
   said the period was perfect. A position the code computes cannot catch the
   code being wrong. So the OUTPUT is recorded, by an AudioWorklet on AE.out
   whose frames are stamped on the audio thread (a ScriptProcessor here would
   drop exactly the blocks a busy main thread drops), and judged three ways:
     · every lap after the out-point is the SAME AUDIO as the lap before it,
       sample for sample, give or take what the master limiter breathes — the
       one honest meaning of "the loop holds the music inside it";
     · nothing in the held stretch is a hole, and the deck is not touched;
     · the kick comes round with the loop's period, read off the onsets in the
       recording: a lap that runs long by a seek is a lap whose onsets land late. */
await page.evaluate(async () => {
  const src = `class ProbeEar extends AudioWorkletProcessor {
    constructor(){ super(); this.on = false; this.buf = new Float32Array(1024); this.n = 0; this.f = 0;
      this.port.onmessage = e => { this.on = !!e.data; if (!this.on && this.n){ this.port.postMessage({ f: this.f, x: this.buf.slice(0, this.n) }); this.n = 0; } }; }
    process(inputs){
      if (!this.on) return true;
      const ch = inputs[0] && inputs[0][0];
      for (let i = 0; i < 128; i++){
        if (this.n === 0) this.f = currentFrame + i;
        this.buf[this.n++] = ch ? ch[i] : 0;
        if (this.n === 1024){ this.port.postMessage({ f: this.f, x: this.buf }); this.buf = new Float32Array(1024); this.n = 0; }
      }
      return true;
    }
  }
  registerProcessor('probe-ear', ProbeEar);`;
  await AE.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  const ear = new AudioWorkletNode(AE.ctx, 'probe-ear', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
  AE.out.connect(ear);
  window.__ear = { node: ear, chunks: [] };
  ear.port.onmessage = e => window.__ear.chunks.push(e.data);
  window.__earOn = () => { window.__ear.chunks = []; ear.port.postMessage(true); };
  // messages queue rather than drop, so the recording is whole however late the main thread collects it
  window.__earOff = () => new Promise(res => { ear.port.postMessage(false); setTimeout(() => {
    const ch = window.__ear.chunks.slice().sort((p, q) => p.f - q.f);
    if (!ch.length) return res(null);
    const f0 = ch[0].f, last = ch[ch.length - 1];
    const x = new Float32Array(last.f + last.x.length - f0);
    let gaps = 0, want = f0;
    for (const c of ch){ if (c.f !== want) gaps++; x.set(c.x, c.f - f0); want = c.f + c.x.length; }
    res({ f0, x, gaps });
  }, 400); });
  // what was heard between frames a and b, for a loop of n frames
  window.__heard = (rec, a, b, n, sr) => {
    const x = rec.x, i0 = Math.max(1, a - rec.f0), i1 = Math.min(x.length, b - rec.f0);
    let peak = 0, diff = 0;
    for (let i = i0 + n; i < i1; i++){ const v = Math.abs(x[i]); if (v > peak) peak = v; const d = Math.abs(x[i] - x[i - n]); if (d > diff) diff = d; }
    let holes = 0, run = 0; const w = Math.round(0.005 * sr);
    for (let i = i0; i < i1; i++){ if (Math.abs(x[i]) < 1e-4){ if (++run === w) holes++; } else run = 0; }
    // onsets off a first difference (the hats, not the chord), its energy against its own slow average
    const on = []; let x1 = 0, env = 0, slow = 1e-6, ref = -1e9;
    for (let i = 0; i < x.length; i++){
      const h = x[i] - x1; x1 = x[i]; const e2 = h * h;
      env += (e2 - env) * 0.02; slow += (e2 - slow) * 0.0002;
      if (env > slow * 6 && env > 1e-6 && i - ref > sr * 0.15){ ref = i; if (i >= i0 && i < i1) on.push(i); }
    }
    // the period: each onset to the one that comes round a loop later
    const per = [];
    for (let k = 0; k < on.length; k++) for (let j = k + 1; j < on.length; j++){
      const d = on[j] - on[k];
      if (d > n * 1.3) break;
      if (Math.abs(d - n) < n * 0.3){ per.push(d); break; }
    }
    per.sort((p, q) => p - q);
    const iv = []; for (let k = 1; k < on.length; k++) iv.push(Math.round((on[k] - on[k - 1]) / sr * 1000));
    return { lapDiff: peak > 0 ? diff / peak : 1, peak, holes, onsets: on.length, laps: per.length,
             period: per.length ? per[per.length >> 1] / sr : 0, spread: per.length ? (per[per.length - 1] - per[0]) / sr : 0, iv };
  };
});
const looped = await page.evaluate(() => new Promise(res => {
  const d = activeDeck(), sr = AE.ctx.sampleRate;
  // every write to the playhead while the loop is held is counted, wherever it comes from
  const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  let seeks = 0, counting = false;
  Object.defineProperty(d.a, 'currentTime', { configurable: true,
    get(){ return desc.get.call(this); }, set(v){ if (counting) seeks++; desc.set.call(this, v); } });
  /* THE FRAME TICK, reported alongside: the loop no longer depends on it, but
     the hot cue below is judged against the tick it can fire on, and this is
     where that tick is measured, under the same load. */
  const ticks = []; let last = performance.now(), ticking = true;
  const raf = () => { if (!ticking) return; const t = performance.now(); ticks.push(t - last); last = t; requestAnimationFrame(raf); };
  requestAnimationFrame(raf);
  window.__earOn();
  setTimeout(() => {
    counting = true;
    FX.setLoop(2, false);                       // two beats, latched
    const L = FX.loop, rate = d.a.playbackRate || 1, pressF = Math.round(AE.ctx.currentTime * sr);
    setTimeout(async () => {
      const taped = LOOPER.engaged() && LOOPER.deck === AE.active;
      const N = taped ? LOOPER.N : Math.round(L.len / rate * sr);
      const outF = taped ? LOOPER.A + LOOPER.N : Math.round(pressF + (L.start + L.len - L.heldFrom) / rate * sr);
      const endF = Math.round(AE.ctx.currentTime * sr);
      counting = false; ticking = false;
      FX.clearLoop();
      delete d.a.currentTime;
      const rec = await window.__earOff();
      // judged from a full lap after the out-point (the chain's few ms of latency well inside) up to the release
      const h = rec ? window.__heard(rec, outF + N + Math.round(0.05 * sr), endF - Math.round(0.05 * sr), N, sr) : null;
      ticks.sort((p, q) => p - q);
      res({ start: L.start, len: L.len, rate, N, taped, seeks, gaps: rec ? rec.gaps : -1, h, refused: LOOPER.refused,
        tick: ticks.length ? ticks[ticks.length >> 1] / 1000 : 0.05 });
    }, 7200);
  }, 400);
}));
const lh = looped.h || { lapDiff: 1, holes: -1, laps: 0, period: 0, spread: 0, iv: [] };
R('a loop holds the music inside it — every lap after the out-point is the same audio, no hole, the deck untouched',
  (await deckHeld(id)) && looped.taped && looped.gaps === 0 && lh.lapDiff < 0.02 && lh.holes === 0 && looped.seeks === 0,
  (looped.taped ? 'on the deck\'s tape' : 'NOT on the tape (re-seek fallback)') + ' · lap against lap ' + (lh.lapDiff * 100).toFixed(2)
    + '% of peak · holes ' + lh.holes + ' · seeks while held ' + looped.seeks + ' · recorder gaps ' + looped.gaps);
/* THE CYCLE IS THE CYCLE. Measured on the re-seek loop this ran 968 ms to
   1.4 s for a 968 ms loop: each wrap cost whatever the decoder took to come
   back, 0–450 ms on this renderer, and no arithmetic on the playhead could buy
   it back. The loop now wraps inside the deck's tape, between two samples on
   the audio thread, so the onsets in the recording come round every N frames
   exactly — the spread across the laps is the onset detector's, not the loop's,
   and the claim is held to two milliseconds against a 968 ms cycle. */
R('and its cycles do not walk late as it repeats',
  lh.laps >= 4 && Math.abs(lh.period - looped.len / looped.rate) < 0.002 && lh.spread < 0.002,
  lh.laps + ' laps heard, a median ' + (lh.period * 1000).toFixed(1) + 'ms apart for a '
    + (looped.len / looped.rate * 1000).toFixed(1) + 'ms loop, spread ' + (lh.spread * 1000).toFixed(1)
    + 'ms · onsets ' + lh.iv.slice(0, 10).join('/') + 'ms');

/* AND THE BOOTH MAY NOT TAKE A RATE IT DOES NOT OWN. release() puts playbackRate
   back, which is right after a brake and wrong during a seam — the mixer sets
   both decks' rates to tempo-match, and commitMix() calls release() immediately
   afterwards. That collision only showed up as an occasional blown beat lock in
   mix_probe, roughly one seam in three, so it is pinned here instead: state the
   rule directly and let it fail every time rather than sometimes. */
const owns = await page.evaluate(() => {
  const d = activeDeck(), out = {};
  FX.brakeT = -1;                                   // no brake: the rate is not ours
  d.a.playbackRate = 1.031;                         // as a tempo match would leave it
  FX.release();
  out.matchKept = +d.a.playbackRate.toFixed(4);
  FX.brakeT = 0; FX._brakeSec = 1; FX._brakeFrom = 1;   // a brake: the rate IS ours
  d.a.playbackRate = 0.4;
  FX.release();
  out.brakeUndone = +d.a.playbackRate.toFixed(4);
  out.want = +SPEED.rate.toFixed(4);
  return out;
});
R('release hands back a rate the brake took, and leaves a tempo match alone',
  Math.abs(owns.matchKept - 1.031) < 1e-3 && Math.abs(owns.brakeUndone - owns.want) < 1e-3,
  JSON.stringify(owns));

id = await freshTrack();
const rolled = await page.evaluate(() => new Promise(res => {
  const d = activeDeck();
  const before = d.a.currentTime;
  const t0 = performance.now();
  FX.setLoop(1, true);                        // the same length, as a ROLL
  setTimeout(() => {
    const held = (performance.now() - t0) / 1000;
    FX.clearLoop();
    setTimeout(() => res({ before, after: d.a.currentTime, held }), 60);
  }, 1400);
}));
/* THE CLAIM: the track ran on underneath while the music stalled, so releasing
   lands roughly where it would have been — not back at the loop's in-point. If
   these ever agreed, one of the two controls would be pointless. */
const advanced = rolled.after - rolled.before;
R('a roll returns the playhead to real time, not to the loop',
  (await deckHeld(id)) && advanced > rolled.held * 0.6,
  'held ' + rolled.held.toFixed(2) + 's, playhead advanced ' + advanced.toFixed(2) + 's');

/* ---- safety: a booth may never strand the music ---- */
console.log('\nsafety — the booth hands everything back');
id = await freshTrack();
/* THE BRAKE RUNS WHERE THE PLATTER IS. With the vinyl worklet seated the brake
   is the platter's (VINYL.brake — the element keeps rolling at 1× underneath
   the tape), so the rate to read is the platter's; the element's rate is the
   fallback path's, taken only where there is no worklet. The first version of
   this check read the element every time, and a seated platter made it fail
   on a brake that was audibly working. */
const braked = await page.evaluate(() => new Promise(res => {
  const d = activeDeck();
  FX.brake(0.8);
  setTimeout(() => res({ mid: VINYL.engaged ? VINYL.rate : d.a.playbackRate, playing: !d.a.paused, where: VINYL.engaged ? 'platter' : 'element' }), 400);
}));
R('brake: the deck slows without ever pausing',
  braked.mid < 0.85 && braked.mid > -0.05 && braked.playing,
  'rate ' + braked.mid.toFixed(3) + ' on the ' + braked.where + ' · still rolling ' + braked.playing);
// the fallback brake darkens the DECK's filter through the arbiter, never the master pair
const braking = await page.evaluate(() => { const d = activeDeck(); return { where: VINYL.engaged ? 'platter' : 'element', deckLp: Math.round(d.filter.frequency.value), masterLp: Math.round(AE.fx.lp.frequency.value), brake: d._fxBrake || 0 }; });
R('brake: the tone follows on the deck strip, and the master lowpass stays open', braking.masterLp > 18000 && (braking.where === 'platter' || (braking.deckLp < 15000 && braking.brake > 0)),
  JSON.stringify(braking));
await page.waitForFunction(() => !VINYL.engaged && FX.brakeT < 0 && Math.abs(activeDeck().a.playbackRate - 1) < 0.02, null, { timeout: 6000 }).catch(() => {});
await page.waitForTimeout(400);
const after = await page.evaluate(() => ({
  rate: activeDeck().a.playbackRate, platter: VINYL.engaged ? VINYL.rate : 1, playing: !activeDeck().a.paused, brakeT: FX.brakeT,
  deckLp: Math.round(activeDeck().filter.frequency.value),
}));
R('brake: and comes back to unity on its own, the filter open again',
  (await deckHeld(id)) && Math.abs(after.rate - 1) < 0.02 && Math.abs(after.platter - 1) < 0.03 && after.playing && after.brakeT < 0 && after.deckLp > 18000,
  'rate ' + after.rate.toFixed(3) + ' · platter ' + after.platter.toFixed(3) + ' · deck lp ' + after.deckLp);

await setFx('filter', 0.02);
await page.waitForTimeout(300);
await setFx('echo', 0.9);
await page.waitForTimeout(300);
await page.evaluate(() => FX.release());
await page.waitForTimeout(500);
const parked = await page.evaluate(() => ({
  lp: Math.round(AE.fx.lp.frequency.value), hp: Math.round(AE.fx.hp.frequency.value),
  gate: +AE.fx.gate.gain.value.toFixed(3), send: +AE.fx.send.gain.value.toFixed(3),
  wet: +AE.fx.driveWet.gain.value.toFixed(3), unit: FX.unit, loop: !!FX.loop,
  // the first rack forgot these: a 0.62 feedback rang the last track under the next for half a minute
  fb: +Math.max(AE.fx.fb.gain.value, AE.fx.fbX.gain.value).toFixed(3), echoWet: +AE.fx.wet.gain.value.toFixed(3),
  rvWet: +AE.fx.rvWet.gain.value.toFixed(3), insert: AE.fx.insert,
  deckLp: Math.round(AE.decks[DECKS.handSlot()].filter.frequency.value), deckHp: Math.round(AE.decks[DECKS.handSlot()].hp.frequency.value),
}));
R('release parks the whole rack at bypass — the echo\'s feedback and return included',
  parked.lp > 18000 && parked.hp < 40 && parked.gate > 0.95 && parked.send < 0.02
    && parked.wet < 0.02 && parked.fb < 0.02 && parked.echoWet < 0.02 && parked.rvWet < 0.02 && !parked.insert
    && parked.deckLp > 18000 && parked.deckHp < 40 && !parked.unit && !parked.loop,
  JSON.stringify(parked));
const audible = await page.evaluate(() => new Promise(res => {
  const v = []; let n = 0;
  const iv = setInterval(() => { v.push(window.__rms()); if (++n >= 40){ clearInterval(iv); res(v); } }, 10);
})).then(v => v.reduce((a, b) => a + b, 0) / v.length);
R('and the music is still there afterwards', audible > 0.005,
  'rms ' + audible.toFixed(4) + ' at the rack out');

/* A TRACK CHANGE MUST HAND THE BOOTH OVER TOO. A loop or an effect belonged to
   the track that just left; carrying it into the next one is the fault this
   check exists to catch. */
await setFx('echo', 0.9);
await page.evaluate(() => FX.setLoop(4, false));
await page.evaluate(() => player.playIndex(1));
await page.waitForTimeout(1200);
const handed = await page.evaluate(() => ({
  unit: FX.unit, loop: !!FX.loop, send: +AE.fx.send.gain.value.toFixed(3),
  fb: +Math.max(AE.fx.fb.gain.value, AE.fx.fbX.gain.value).toFixed(3),
  rate: activeDeck().a.playbackRate,
}));
R('a new track never inherits the last one\'s booth',
  !handed.unit && !handed.loop && handed.send < 0.02 && handed.fb < 0.05 && Math.abs(handed.rate - 1) < 0.02,
  JSON.stringify(handed));

/* ---- the room's own hands ---- */
console.log('\nAUTO — the room reaches for an effect only where the song earns it');
const auto = await page.evaluate(() => {
  const calm = fxAutoPick({ ceil: 0.3, act: 0, phase: 'flow', energy: 0.2, bar: 2 });
  const build = fxAutoPick({ ceil: 1, act: 1, phase: 'build', energy: 0.8, bar: 2 });
  const seam = fxAutoPick({ ceil: 1, act: 2, phase: 'peak', energy: 0.9, bar: 2, toSeam: 1.5 });
  return { calm, build, seam };
});
R('AUTO stays out of a quiet passage and reaches at a build or a hand-off',
  auto.calm === 'none' && auto.build === 'filter' && auto.seam === 'echo',
  JSON.stringify(auto));
/* A HAND TAKES THE BOOTH AND KEEPS IT. Handing control back on a timer sounds
   considerate and is a footgun — a performer holding a filter would watch the
   room undo it, and the room never tires. It stays off until the listener arms
   it again, which is one visible, deliberate tap. */
const handWins = await page.evaluate(() => new Promise(res => {
  FX.auto = true;
  FX.hand();
  const immediately = FX.auto;
  setTimeout(() => res({ immediately, later: FX.auto }), 1200);
}));
R('a hand takes the booth and keeps it until AUTO is armed again',
  handWins.immediately === false && handWins.later === false, JSON.stringify(handWins));

if (errs.length){
  console.log('\n  page errors:');
  for (const e of errs.slice(0, 6)) console.log('   ' + e.slice(0, 200));
}
/* THE TRANSPORT'S NEW HANDS, on the real track: a beat jump moves the playhead
   by exactly the beats asked for, and a hot cue set mid-beat snaps to the grid,
   then jumps back to it ON the beat line rather than the instant the pad went
   down — quantised, the way a CDJ quantises. */
const jumpId = await freshTrack();
await page.evaluate(() => { FX.release(); FX.auto = false; });
await page.waitForTimeout(600);
const bj = await page.evaluate(async () => {
  const d = activeDeck(), spb = 60 / FX.bpm();
  const t0 = d.a.currentTime, c0 = AE.ctx.currentTime;
  FX.beatJump(4);
  await new Promise(r => setTimeout(r, 350));
  const moved = d.a.currentTime - t0 - (AE.ctx.currentTime - c0) * (d.a.playbackRate || 1);
  return { moved, want: 4 * spb, grid: CLOCK.haveGrid, bpm: FX.bpm() };
});
R('beat jump: four beats forward is four beats forward', Math.abs(bj.moved - bj.want) < 0.12,
  'moved ' + bj.moved.toFixed(3) + ' s, four beats at ' + bj.bpm.toFixed(1) + ' bpm is ' + bj.want.toFixed(3) + ' s');
const cue = await page.evaluate(async () => {
  const d = activeDeck(), spb = 60 / FX.bpm(), grid = FX.grid();
  const here = d.a.currentTime;
  const at = CUES.set(0);                               // snapped
  if (!(at >= 0) || !isFinite(spb)) return { bad: { at, spb, here, grid, bpm: FX.bpm(), have: CLOCK.haveGrid, key: CUES.key, slots: CUES.slots, playing: player.playing } };
  const onGrid = Math.abs(((at - grid) / spb) - Math.round((at - grid) / spb)) < 1e-6;
  const near = Math.abs(at - here) <= spb / 2 + 0.01;
  // walk away, then press mid-beat: it must wait for the line
  d.a.currentTime = at + 3.1 * spb;
  await new Promise(r => setTimeout(r, 400));
  const pos = d.a.currentTime;
  const phase = ((pos - grid) % spb + spb) % spb;
  CUES.press(0);
  const waited = !!FX.jump;
  const t = Date.now();
  window.__mb8LastSeek = null;
  while (FX.jump && Date.now() - t < 3000) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 400));
  /* TWO QUESTIONS, on the audio clock rather than a wall clock this renderer
     starves: where did the ENGINE aim (the seek it issued, against the cue's
     beat — its own correctness), and where did the ELEMENT land (its playhead
     now, less what the audio clock says has elapsed since the seek — which
     carries the decoder's own seek latency, the one cost a media element
     cannot be argued out of). */
  const sk = window.__mb8LastSeek, rate = d.a.playbackRate || 1;
  const aimed = sk ? sk.to - at : NaN;                          // lateness the engine carried onto the landing
  const back = d.a.currentTime;
  const land = sk ? back - (AE.ctx.currentTime - sk.ctx) * rate : NaN;
  const fold = e => { const f = ((e % spb) + spb) % spb; return Math.min(f, spb - f); };
  CUES.del(0);
  return { at, onGrid, near, waited, phaseAtPress: phase / spb, aimed, aimErr: fold(aimed), landErr: land - at, phaseErr: fold(land - at), spb, grid: CLOCK.haveGrid };
});
if (cue.bad) console.log('     (the cue check could not run: ' + JSON.stringify(cue.bad) + ')');
R('hot cue: set mid-beat, it snaps to the nearest beat line', !cue.bad && cue.onGrid && cue.near, cue.bad ? 'no cue' : 'cue at ' + cue.at.toFixed(3) + ' s');
R('hot cue: pressed mid-beat, the jump waits for the line', !cue.bad && (!cue.grid || cue.waited || cue.phaseAtPress < 0.05),
  cue.bad ? 'no cue' : 'phase at press ' + cue.phaseAtPress.toFixed(2) + ' beat · waited=' + cue.waited);
// a jump may now go up to half a frame EARLY on a slow frame clock (carrying
// the lead, exactly as it carries lateness), so "aimed" may be a little negative
/* …measured against the clock the jump can actually fire on (the frame tick,
   timed during the loop above): a jump taken at the top of a frame is within half a frame of
   its line at best (it goes early rather than a whole frame late — see
   FX.jumpTick), so the promise is "within 30 ms, or within a frame's half on a
   renderer too slow to offer 30". On a real GPU the frame is 16 ms and this is
   the 30 ms it always was; the phase is carried exactly either way. */
const cueSlack = Math.max(0.03, looped.tick * 0.6);
R('…and aims at the cue with the beat phase intact — lateness carried, never lost', !cue.bad && isFinite(cue.aimed) && cue.aimed >= -looped.tick && cue.aimErr < cueSlack,
  cue.bad ? 'no cue' : 'aimed ' + (cue.aimed * 1000).toFixed(0) + ' ms past the cue, ' + (cue.aimErr * 1000).toFixed(0) + ' ms off the beat, against a ' + (cueSlack * 1000).toFixed(0) + ' ms allowance');
// the element's landing carries its own seek latency — reported, and held only
// to a bound a software decoder on a software rasteriser can meet
R('…and the element lands within a seek of it', !cue.bad && isFinite(cue.landErr) && Math.abs(cue.landErr) < 0.5 && cue.phaseErr < 0.2,
  cue.bad ? 'no cue' : 'landed ' + (cue.landErr * 1000).toFixed(0) + ' ms from the cue · beat phase off by ' + (cue.phaseErr * 1000).toFixed(0) + ' ms');
await deckHeld(jumpId);

/* THE BOOTH CLOSING UNDER A SCRUB. A lane or a deck-wave strip held as Esc
   closed the booth went on seeking the record on air: after boothOut's 320 ms
   the panel is display:none, its rect 0 px at the origin, and every move read
   against it. Each case waits 500 ms past the key (at +80 ms the rect is still
   drawn, and an early move passes on the old code too), then moves — once
   where the hand was, once where a 0 px rect reads as the lane — and counts
   the 'seeking' events on the record after the close. */
console.log('\nthe booth closing under a scrub — the record on air is never sought by a hand that has gone');
const closeCase = async which => {
  // opened the way a hand opens it, with D: the key pokes the chrome, and a booth opened by toggle(true)
  // alone in a room gone zen is transparent to the pointer (#booth is .chrome)
  await page.evaluate(() => {
    for (const id of ['help', 'overflow']){ const n = document.getElementById(id); if (n) n.classList.remove('open'); }
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    const lg = document.querySelector('#langGate .lg-opt.lean'); if (lg) lg.click();   // a first visit's gate sits over the booth
  });
  if (!(await page.evaluate(() => BOOTH.open))){ await page.keyboard.press('d'); await page.waitForTimeout(800); }
  await page.evaluate(() => { if (typeof pokeChrome === 'function') pokeChrome(); });   // what any key or move does: the chrome is awake
  const s = await page.evaluate(async which => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    if (!BOOTH.open){ BOOTH.toggle(true); await sleep(700); }
    const slot = AE.active, d = AE.decks[slot];
    try { d.a.currentTime = 5; } catch (e){}      // far from the end, where the deck watchdog above would seek
    await sleep(400);
    BOOTH.draw();
    window.__seeks = [];
    if (!d._probeSeekTap){ d._probeSeekTap = true; d.a.addEventListener('seeking', () => window.__seeks.push({ t: performance.now(), open: BOOTH.open })); }
    if (which === 'lane'){
      const L = BOOTH._laneA, cv = el.boothCv, r = cv.getBoundingClientRect();
      if (!L) return null;
      const px = r.left + L.x + L.w * 0.3, py = r.top + L.y + L.h / 2;
      for (let k = 0; k < 40 && document.elementFromPoint(px, py) !== cv; k++) await sleep(100);   // a real pointer must reach it
      return { ok: !!(L.deck && L.dur > 0) && document.elementFromPoint(px, py) === cv, top: (n => n ? (n.id ? '#' + n.id : n.tagName + '.' + n.className) : null)(document.elementFromPoint(px, py)), zen: document.body.classList.contains('zen'), open: BOOTH.open, px, py, zx: L.x + L.w * 0.6, zy: L.y + L.h / 2, slot, w: r.width };
    }
    if (DECKWAVE.stripModeOf(slot) !== 'scrub') DECKWAVE.toggleStripMode(slot);
    BOOTH.draw();
    const g = DECKWAVE._geom, cv = el.boothWave, r = cv.getBoundingClientRect(), yTop = slot ? g.yB : 0;
    if (!g) return null;
    const px = r.left + g.w * 0.5, py = r.top + yTop + g.sh * 0.5;
    for (let k = 0; k < 40 && document.elementFromPoint(px, py) !== cv; k++) await sleep(100);
    return { ok: DECKWAVE.stripModeOf(slot) === 'scrub' && document.elementFromPoint(px, py) === cv, top: (n => n ? (n.id ? '#' + n.id : n.tagName + '.' + n.className) : null)(document.elementFromPoint(px, py)), zen: document.body.classList.contains('zen'), open: BOOTH.open, px, py, zx: g.w * 0.5, zy: yTop + g.sh * 0.5, slot, w: r.width };
  }, which);
  if (!s || !s.ok) return { s, ran: false };
  await page.mouse.move(s.px, s.py); await page.mouse.down();
  await page.mouse.move(s.px + 4, s.py, { steps: 2 });   // the hand is really on it: a seek while the booth is open
  await page.waitForTimeout(120);
  await page.keyboard.press('Escape');
  const closedAt = await page.evaluate(() => ({ t: performance.now(), open: BOOTH.open, before: window.__seeks.length }));
  await page.waitForTimeout(500);
  await page.mouse.move(s.px - 3, s.py, { steps: 2 });
  await page.mouse.move(s.zx, s.zy, { steps: 3 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const after = await page.evaluate(t => ({ late: window.__seeks.filter(k => k.t > t).length, all: window.__seeks.length,
    rolling: !activeDeck().a.paused, scrubbing: FX._scrubbing != null }), closedAt.t);
  return { s, closedAt, after, ran: true };
};
const lane = await closeCase('lane');
R('lane A held as Esc closes the booth: no seek of the record on air after the close',
  lane.ran && lane.closedAt.before > 0 && !lane.closedAt.open && lane.after.late === 0 && lane.after.rolling && !lane.after.scrubbing, JSON.stringify(lane));
const strip = await closeCase('strip');
R('the deck-wave strip in scrub mode, held as Esc closes the booth: no seek after the close',
  strip.ran && strip.closedAt.before > 0 && !strip.closedAt.open && strip.after.late === 0 && strip.after.rolling, JSON.stringify(strip));

R('no page errors across the run', errs.length === 0, errs.length + ' errors');
console.log('\n' + pass + ' passed, ' + fail + ' failed, ' + open + ' tracked as open');
await browser.close(); server.close();
process.exit(fail ? 1 : 0);
