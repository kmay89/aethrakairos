/* SONG LEVEL PROBE — does the iPhone's platter play the record at the record's level?
 *
 * On an iPhone the music plays element-direct, and the booth's platter reads
 * the SONG TAPE (the track pressed into a worklet) while the element plays on
 * muted underneath. The element ignores the volume slider there (iOS keeps an
 * element's volume read-only: the hardware buttons own the level) and never
 * carries the record's loudness trim (only the graph does), so the tape that
 * stands in for it under a finger must do neither — or every grab is a drop
 * in level: the slider's square times the trim behind the master, 3.6 dB at
 * the default slider, 12 dB at half, silence at zero. This listens at
 * AE.out (where the tape is heard; the element goes straight to the
 * speaker) with the platter engaged at 1×, against a tone of known level:
 *
 *   deaf     an iPhone: the element's volume is read-only (stubbed the way
 *            iOS has it). The tape must sit at the tone's own level at every
 *            slider, for a record trimmed −3.4 dB and one trimmed +1.1 dB;
 *            M must mute the element itself and the tape, and a platter let
 *            go under M must leave the element muted. The piano (IVORY, on
 *            the master) must still follow the slider and the mute.
 *   hearing  an element that does hear its volume (the slider is then the
 *            element's level, once): the tape follows the slider, never its
 *            square, and still never the trim.
 *
 *   node tools/song_level_probe.mjs [docs-dir]     (default: ./docs)
 */
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync } from 'fs';
import { join, extname } from 'path';

const DIR = process.argv[2] || 'docs';
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript' };
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = join(DIR, p === '/' ? 'index.html' : p.slice(1));
  if (!existsSync(f) || statSync(f).isDirectory()){ res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(readFileSync(f));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const TOL = 0.3;                                   // dB
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium',
  args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
let pass = 0, fail = 0;
const R = (name, ok, detail) => {
  if (ok) pass++; else fail++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail ? ' — ' + detail : ''));
};
const db = x => x > 0 ? (20 * Math.log10(x)).toFixed(2) + ' dB' : 'silence';

async function bench(label, deaf){
  console.log(label);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, userAgent: IPHONE });
  await ctx.addInitScript(d => {
    try { localStorage.setItem('mb8_lang', 'en'); } catch (e){}
    if (d){
      // iOS: an element's volume is read-only — a write is dropped and it reads 1
      const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
      Object.defineProperty(HTMLMediaElement.prototype, 'volume', { configurable: true,
        get(){ return 1; }, set(v){ desc.set.call(this, 1); } });
    }
  }, deaf);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(e.message.split('\n')[0]));
  await page.goto(origin + '/?decks=direct', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 45000 });
  await page.evaluate(async () => {
    const o = document.getElementById('onboard'); if (o) o.classList.remove('open');
    if (typeof firstRunClose === 'function') try { firstRunClose(); } catch (e){}
    director.setAuto(false);
    ensureCtx();
    if (AE.ctx.state !== 'running') await AE.ctx.resume().catch(() => {});
    try { renderer.render = () => {}; } catch (e){}
    // the record: a 440 Hz tone at −12 dBFS peak, 20 s, trimmed −3.4 dB by its loudness tag
    const sr = 44100, n = sr * 20, buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, 2, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 4, true);
    for (let i = 0; i < n; i++){ const s = Math.round(0.25 * 32767 * Math.sin(2 * Math.PI * 440 * i / sr)); v.setInt16(44 + i * 4, s, true); v.setInt16(46 + i * 4, s, true); }
    const tr = { id: 99001, title: 'Level Tone', artist: 'probe', album: 'probe', genre: 'Test Tone', year: null, art: null, ext: 'WAV',
                 url: URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })), duration: 20, local: true, gain: -3.4 };
    player.tracks.push(tr);
    player.playIndex(player.tracks.length - 1);
    BOOTH.toggle(true);
    // an ear at AE.out: the tape (and the piano) are heard there; the element goes straight to the speaker
    const sp = AE.ctx.createScriptProcessor(2048, 2, 1);
    window.__ear = { on: false, q: 0, n: 0, win: null };
    sp.onaudioprocess = e => {
      const E = window.__ear, x = e.inputBuffer.getChannelData(0);
      // a window on the AUDIO clock (a note's): the same samples whatever the main thread's lateness
      if (E.win){ const W = E.win, t0 = e.playbackTime, dt = 1 / AE.ctx.sampleRate;
        for (let i = 0; i < x.length; i++){ const t = t0 + i * dt; if (t >= W.a && t < W.b) W.q += x[i] * x[i]; }
        if (t0 + x.length * dt >= W.b){ E.win = null; W.done(W.q); } }
      if (!E.on) return;
      for (let i = 0; i < x.length; i++) E.q += x[i] * x[i]; E.n += x.length; };
    const z = AE.ctx.createGain(); z.gain.value = 0; AE.out.connect(sp); sp.connect(z); z.connect(AE.ctx.destination);
    const wait = ms => new Promise(r => setTimeout(r, ms));
    // a piano note on the audio clock: struck at a, its energy summed until b, then let go
    window.__note = () => new Promise(res => { const a = AE.ctx.currentTime + 0.15, b = a + 1.2;
      window.__ear.win = { a, b, q: 0, done: q => { __pn.noteOff(60); res(q); } }; __pn.noteOn(60, 0.7, undefined, a); });
    window.__listen = async ms => { const E = window.__ear; E.q = 0; E.n = 0; E.on = true; await wait(ms); E.on = false; return { rms: E.n ? Math.sqrt(E.q / E.n) : 0, sum: E.q }; };
    window.__slider = pct => { el.vol.value = String(pct); el.vol.dispatchEvent(new Event('input')); };
    // the tape's level at 1× under a held platter, against the tone's own RMS
    window.__tape = async () => {
      const h = VINYL.for(AE.active);
      window.__clk = [];
      h.engage(false);
      await wait(250);
      const r = await window.__listen(600);
      h.drop();
      await wait(150);
      return { k: r.rms / (0.25 * 32767 / 32768 / Math.SQRT2), clk: window.__clk.join(' ') };
    };
  });
  const ready = await page.waitForFunction('player.playing && activeDeck().a.currentTime > 0.3 && VINYL.songReady()', null, { timeout: 30000 })
    .then(() => true).catch(() => false);
  R('the tone plays element-direct, pressed into the song tape', ready && await page.evaluate(() => !AE.graphLive),
    JSON.stringify(await page.evaluate(() => ({ graph: AE.graphLive, song: window.__mb8VinylSong, why: VINYL.why() }))));
  if (!ready){ await ctx.close(); return; }
  await page.evaluate(() => {
    activeDeck().a.loop = true;
    // what the tape is told while it is measured: a stall or a jump there would freeze or cross the head
    const port = VINYL.songNode.port, post = port.postMessage.bind(port);
    port.postMessage = (m, t) => { if (m && m.op === 'clock' && window.__clk) window.__clk.push((m.hard ? 'H' : m.stall ? 'S' : m.jump ? 'J' : 's') + '@' + m.at.toFixed(3) + '/rs' + activeDeck().a.readyState); return post(m, t); };
  });
  const honours = await page.evaluate(() => typeof elementHonoursVolume === 'function' ? elementHonoursVolume() : null);
  if (honours !== null) R('the element says whether it hears its volume', honours === !deaf, String(honours));
  for (const trim of [-3.4, 1.1]){
    await page.evaluate(t => { const d = activeDeck(); player.tracks[player.cur].gain = t; d.norm = normLin(player.tracks[player.cur]); }, trim);
    for (const pct of (deaf ? [80, 100, 50, 0] : [80, 50])){
      await page.evaluate(p => window.__slider(p), pct);
      await page.waitForTimeout(120);
      const { k, clk } = await page.evaluate(() => window.__tape());
      const want = deaf ? 1 : pct / 100;
      const off = k > 0 ? 20 * Math.log10(k / want) : -Infinity;
      R('trim ' + (trim > 0 ? '+' : '') + trim + ' dB, slider ' + pct + ': the tape is at the element\'s level', Math.abs(off) <= TOL,
        'tape ' + db(k) + ' vs element ' + db(want) + ' (' + (isFinite(off) ? (off >= 0 ? '+' : '') + off.toFixed(2) + ' dB' : 'silent') + ')' + (Math.abs(off) > TOL ? '; clocks ' + clk : ''));
    }
  }
  if (deaf){
    await page.evaluate(() => window.__slider(80));
    await page.waitForTimeout(100);
    // M: the element itself goes quiet, and so does the tape under a grab; a platter let go leaves the mute alone
    await page.evaluate(() => toggleMute());
    await page.waitForTimeout(100);
    const m1 = await page.evaluate(() => activeDeck().a.muted);
    R('M mutes the element itself (its volume is deaf)', m1);
    const { k } = await page.evaluate(() => window.__tape());
    R('…and the tape under a grab', k < 1e-3, db(k));
    R('…and a platter let go leaves the element muted', await page.evaluate(() => activeDeck().a.muted));
    await page.evaluate(() => toggleMute());
    await page.waitForTimeout(100);
    R('M again: the element sounds', await page.evaluate(() => !activeDeck().a.muted));
    // THE PIANO is on the master, and the master still follows the slider and the mute
    // the piano's own engine, wired as PIANO.ensureAudio wires it: into the master
    await page.evaluate(() => { player.pause(); const e = new PnAudio(); e.init(AE.ctx, AE.master || AE.ctx.destination, null); e.setReverb(0); window.__pn = e; });
    await page.waitForTimeout(300);
    const note = async pct => {
      await page.evaluate(p => window.__slider(p), pct);
      await page.waitForTimeout(150);
      return page.evaluate(() => window.__note());   // the note's energy on the audio clock: a main-thread window jitters under load
    };
    await page.waitForTimeout(1500);                          // the tape's last drop and any tail are gone
    const e100 = await note(100), e50 = await note(50);
    const rel = 10 * Math.log10(e50 / e100);
    R('the piano sounds at the speaker', e100 > 1e-3, 'energy ' + e100.toExponential(2));
    R('…and follows the slider: half is −6 dB', Math.abs(rel + 6.02) < 0.5, rel.toFixed(2) + ' dB');
    await page.evaluate(() => window.__slider(100));
    await page.evaluate(() => toggleMute());
    await page.waitForTimeout(150);
    const em = await page.evaluate(() => window.__note());
    R('…and the mute', em < e100 * 1e-5, 'energy ' + em.toExponential(2));
    await page.evaluate(() => toggleMute());
  }
  R('no page errors', errs.length === 0, errs.slice(0, 3).join(' | '));
  await ctx.close();
}

await bench('deaf (an iPhone: the element\'s volume is read-only)', true);
await bench('hearing (an element that answers its volume)', false);
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close(); server.close();
process.exit(fail ? 1 : 0);
