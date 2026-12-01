/* SONG READ BENCH — what the song tape's read costs the audio thread.
 *
 * The iPhone platter reads the SONG TAPE (the track pressed at 24 kHz, or
 * 32 kHz where memory allows) inside a worklet that WebKit runs off the
 * real-time thread. Where the tape is slower than the output it is read by a
 * 32-tap windowed sinc (vinylSincRead), faster than it by the four-point
 * Hermite or the air read. This runs the shipped vinylSongProcess — the
 * @vinyl block pulled straight out of index.html, as the suite does — for
 * one engaged deck at 48 kHz on a 24 kHz tape, at 1×, −1×, a 0.3× drag and
 * a 3× flick, and prints nanoseconds per output sample per channel (the
 * minimum of five runs, alternating with the comparison file when one is
 * given), then the two reads alone.
 *
 * The figures are this machine's, under node: an iPhone's JIT is slower, so
 * read them as a ratio, and on a quiet machine (the load average is printed;
 * above a few, the figures read 2-5× high).
 *
 *   node tools/song_read_bench.mjs [index.html] [older-index.html]
 *        (default: ./docs/index.html; the second, e.g. `git show
 *         main:docs/index.html > /tmp/old.html`, is timed beside it)
 */
import { readFileSync } from 'fs';
import { loadavg } from 'os';
import { basename } from 'path';
import { performance } from 'perf_hooks';

const files = process.argv.slice(2);
if (!files.length) files.push('docs/index.html');
const SR = 48000, TSR = 24000, BLOCK = 128, SECS = 2, RUNS = 5;

function load(file){
  const html = readFileSync(file, 'utf8');
  const m = html.match(/\/\/ @vinyl-start\n([\s\S]*?)\/\/ @vinyl-end/);
  if (!m) throw new Error(file + ': no @vinyl block');
  return new Function(m[1] + '\nreturn { makeVinylSong, vinylSongCommand, vinylSongProcess, vinylRead,'
    + ' sincTable: typeof vinylSincTable === "function" ? vinylSincTable : null, sincRead: typeof vinylSincRead === "function" ? vinylSincRead : null };')();
}
// a minute of stereo music-like noise: what the read sees is the same work whatever the samples are
const tapeL = new Int16Array(TSR * 60), tapeR = new Int16Array(TSR * 60);
{ let s = 12345; const r = () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296 - 0.5) * 20000; for (let i = 0; i < tapeL.length; i++){ tapeL[i] = r(); tapeR[i] = r(); } }

// one run: the deck engaged at `rate` (a hand holding the speed), SECS seconds of output, ns per sample per channel
function run(V, rate){
  const T = V.makeVinylSong(SR, tapeL, tapeR, TSR);
  V.vinylSongCommand(T, { op: 'clock', at: 30, rate: 1, hard: true });
  V.vinylSongCommand(T, { op: 'engage' });
  if (rate !== 1) V.vinylSongCommand(T, { op: 'hand', v: rate });
  const a = new Float32Array(BLOCK), b = new Float32Array(BLOCK), n = Math.round(SECS * SR / BLOCK);
  for (let k = 0; k < 40; k++) V.vinylSongProcess(T, a, b, BLOCK, k * BLOCK / SR);   // into the steady read (and warm)
  let sink = 0;
  const t0 = performance.now();
  for (let k = 0; k < n; k++){ V.vinylSongProcess(T, a, b, BLOCK, (k + 40) * BLOCK / SR); sink += a[0]; }
  const dt = performance.now() - t0;
  if (!isFinite(sink)) throw new Error('not finite');
  return dt * 1e6 / (n * BLOCK * 2);
}
// the reads alone, per channel, at a fractional head stepping half a frame (1× on a 24 kHz tape into 48 kHz)
function reads(V){
  const out = {}, cap = tapeL.length, n = 2e6;
  const time = (f, ch) => { let best = Infinity; for (let r = 0; r < RUNS; r++){ let s = 0, p = 1000.3; const t0 = performance.now(); for (let i = 0; i < n; i++){ s += f(p); p += 0.5; if (p > cap - 100) p = 1000.3; } const dt = performance.now() - t0; if (!isFinite(s)) throw new Error('nan'); best = Math.min(best, dt * 1e6 / (n * ch)); } return best; };
  out.hermite = time(p => V.vinylRead(tapeL, cap, p) + V.vinylRead(tapeR, cap, p), 2);
  if (V.sincRead){ const T = V.sincTable(), o = new Float64Array(2); out.sinc = time(p => { V.sincRead(tapeL, tapeR, cap, p, T, o); return o[0] + o[1]; }, 2); }   // one kernel, both channels
  return out;
}

const Vs = files.map(load);
const cases = [['1×', 1], ['−1×', -1], ['0.3×', 0.3], ['3× (air read)', 3]];
console.log('load average ' + loadavg().map(x => x.toFixed(2)).join(' ') + '; ns per output sample per channel, one deck, ' + TSR / 1000 + ' kHz tape into ' + SR / 1000 + ' kHz, min of ' + RUNS);
console.log('read'.padEnd(16) + files.map(f => basename(f).padStart(22)).join(''));
for (const [name, rate] of cases){
  const best = Vs.map(() => Infinity);
  for (let r = 0; r < RUNS; r++) Vs.forEach((V, i) => { best[i] = Math.min(best[i], run(V, rate)); });
  console.log(name.padEnd(16) + best.map(x => x.toFixed(1).padStart(22)).join(''));
}
Vs.forEach((V, i) => { const r = reads(V); console.log('reads alone (' + basename(files[i]) + '): Hermite ' + r.hermite.toFixed(1) + ' ns' + (r.sinc != null ? ', sinc ' + r.sinc.toFixed(1) + ' ns' : '')); });
console.log('load average ' + loadavg().map(x => x.toFixed(2)).join(' '));
