/* RESTORE PROBE — does a restart give the set back?
 *
 * A reload the app did not choose (a phone out of memory, a pull-to-refresh,
 * Cmd-R, a tab closed and reopened) must hand the listener back the set as it
 * was. None of that can be unit-tested: the thing under test is the browser
 * tearing a document down — whether the last IndexedDB write lands, which
 * sessionStorage a new document sees, which page holds a Web Lock — so this
 * serves a copy of the mix fixture over a real origin and does it for real.
 *
 * Modes (all run by default):
 *   pagehide  a set playing, then each door out and back in: a browser reload,
 *             Back from another page, save-then-reload, close and reopen. The
 *             saved position is compared with where the record was at the
 *             moment it left (a stale save is seconds behind).
 *   boot      a saved set, then a reload INSIDE the boot window: the catalog is
 *             held back 4 s and the page reloaded again 1.5 s in, while the
 *             queue is still empty. The stored set must survive it whole.
 *   clone     the pages that are NOT a restart: a stage window, a corner window
 *             (a frame) and a duplicated booth all find a mark in the
 *             sessionStorage they share or inherit, and none may log a restart,
 *             count one, or take the booth's mark. Then a kill is named
 *             exactly once.
 *
 * A KILL, HERE, is a document that goes without a word: what its pagehide and
 * hidden handlers would do on the way out (take the mark away, save, write the
 * session mirror) is disarmed first, then the tab reloads. The mark stays,
 * nothing newer than the last timed write is kept, and the old document's lock
 * is let go as it is destroyed — what an iOS WebContent kill leaves behind.
 * (CDP Page.crash is the truer kill, but a crashed page cannot be driven again
 * from here: Playwright refuses every call on it, a navigation included; and a
 * capturing listener cannot stop pagehide ahead of the page's own.)
 *
 *   node tools/restore_probe.mjs <mix fixture dir> [--only pagehide,boot] [--runs 5]
 *   (build the fixture with tools/make_mix_fixture.py; docs/index.html is copied in)
 */
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync, copyFileSync } from 'fs';
import { join, extname, dirname } from 'path';
import { fileURLToPath } from 'url';

const args = process.argv.slice(2);
const flag = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const DIR = args[0] && !args[0].startsWith('--') ? args[0] : '/tmp/mb8-mix';
const ONLY = (flag('--only') || '').split(',').filter(Boolean);
const RUNS = Math.max(1, Number(flag('--runs')) || 5);
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
for (const f of ['index.html', 'sw.js', 'three.min.js', 'mac.html']){
  const from = join(ROOT, 'docs', f);
  if (existsSync(from) && existsSync(DIR)) copyFileSync(from, join(DIR, f));
}
const MIME = { '.html': 'text/html', '.json': 'application/json', '.js': 'text/javascript',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.mp3': 'audio/wav' };
let catalogDelay = 0;                         // ms the catalog is held back (the boot window)
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = join(DIR, p === '/' ? 'index.html' : p.slice(1));
  if (!existsSync(f) || statSync(f).isDirectory()){ res.writeHead(404); res.end(); return; }
  const send = () => {
    const data = readFileSync(f);
    const headers = { 'Content-Type': MIME[extname(f)] || 'application/octet-stream',
      'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
    const range = req.headers.range && req.headers.range.match(/bytes=(\d+)-(\d*)/);
    if (range){
      const s0 = +range[1], e = range[2] ? +range[2] : data.length - 1;
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${s0}-${e}/${data.length}`, 'Content-Length': e - s0 + 1 });
      res.end(data.subarray(s0, e + 1));
    } else { res.writeHead(200, { ...headers, 'Content-Length': data.length }); res.end(data); }
  };
  if (p.endsWith('catalog.json') && catalogDelay > 0) setTimeout(send, catalogDelay); else send();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ executablePath: process.env.MB8_CHROME || '/opt/pw-browsers/chromium',
  args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });

let pass = 0, fail = 0;
const R = (name, ok, detail) => {
  if (ok) pass++; else fail++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail ? '  · ' + detail : ''));
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const booted = page => page.waitForFunction(() => window.__mb8Booted === true, null, { timeout: 30000 });
// the service worker would serve the catalog from its cache and close the boot window: blocked
const newCtx = () => browser.newContext({ serviceWorkers: 'block' });
const stored = page => page.evaluate(async () => {
  const s = await DB.kvGet('transport');
  return s ? { q: (s.queue || []).length, cur: s.cur, pos: s.pos, ts: s.ts } : null;
});
// a fresh record from its top, playing: every run compares against the same record (alpha, wherever the queue put it)
async function playFresh(page, secs){
  await page.evaluate(() => { const i = player.tracks.findIndex(t => /alpha/i.test(t.title || '')); player.playIndex(Math.max(0, i)); });
  await page.waitForFunction(() => player.playing && activeDeck() && activeDeck().a.currentTime > 0.3, null, { timeout: 15000 });
  await sleep(secs * 1000);
}
/* where the record was at the moment the page left: read inside pagehide itself (this listener runs after
   the app's own, in the same task), so the time a loaded machine takes to start the navigation is not counted */
const markLeave = page => page.evaluate(() => {
  localStorage.removeItem('__probe_left');
  window.addEventListener('pagehide', () => {
    const d = activeDeck();
    localStorage.setItem('__probe_left', JSON.stringify({ pos: d ? d.a.currentTime : NaN, key: trackKey(player.tracks[player.cur]) }));
  });
});
const leftAt = page => page.evaluate(() => JSON.parse(localStorage.getItem('__probe_left') || 'null'));

async function modePagehide(){
  console.log('pagehide — the saved position is the position at the moment of leaving');
  const ctx = await newCtx();
  let page = await ctx.newPage();
  await page.goto(base); await booted(page);
  const doors = {
    reload: async () => { await page.reload(); },
    back: async () => { await page.goto(base + 'mac.html'); await page.goBack(); },
    saveReload: async () => { await page.evaluate(() => PERSIST.save()); await page.reload(); },
    reopen: async () => { await page.close({ runBeforeUnload: true }); page = await ctx.newPage(); await page.goto(base); },
  };
  for (const [name, go] of Object.entries(doors)){
    const lost = [];
    for (let r = 0; r < (name === 'reopen' ? 1 : RUNS); r++){
      // 3.2 s past a periodic save (every 5 s): a stale save is seconds behind
      await playFresh(page, 3.2 + Math.random());
      await markLeave(page);
      await go();
      await booted(page);
      const s = await stored(page), at = await leftAt(page);
      lost.push(s && at && s.cur === at.key ? at.pos - s.pos : NaN);
    }
    const ok = lost.every(x => Number.isFinite(x) && Math.abs(x) < 0.25);
    R(`${name}: the save landed (${lost.length} run${lost.length > 1 ? 's' : ''})`, ok,
      'lost ' + lost.map(x => Number.isFinite(x) ? x.toFixed(2) + ' s' : 'other record').join(', '));
  }
  await ctx.close();
}

async function modeBoot(){
  console.log('boot — a reload inside the boot window keeps the set');
  const ctx = await newCtx();
  const page = await ctx.newPage();
  await page.goto(base); await booted(page);
  await playFresh(page, 2);
  await page.evaluate(() => { player.pause(); PERSIST.save(); });
  await sleep(400);
  const before = await stored(page);
  catalogDelay = 4000;
  await page.reload();
  // the boot window: the store is open, the catalog is still on its way, the queue empty
  await page.waitForFunction(() => typeof DB !== 'undefined' && DB._db && catalog.loading && !player.tracks.length, null, { timeout: 10000 });
  await sleep(1200);
  await page.reload();
  await page.waitForFunction(() => typeof DB !== 'undefined' && DB._db, null, { timeout: 10000 });
  const during = await stored(page);
  catalogDelay = 0;
  await booted(page);
  const after = await stored(page);
  const cur = await page.evaluate(() => trackKey(player.tracks[player.cur]) || null);
  R('the stored queue survives the reload in the boot window', !!(before && during && during.q === before.q),
    `queue ${before ? before.q : '?'} → ${during ? during.q : 'nothing'}`);
  R('and the set comes back on its record', !!(after && after.q === before.q && cur === before.cur),
    `cur ${cur === before.cur ? 'kept' : 'lost (' + cur + ')'}, queue ${after ? after.q : '?'}`);
  await ctx.close();
}

async function kill(page){
  await page.evaluate(() => {
    aliveMark();
    const rm = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function(k){ if (k !== 'mb8_alive') return rm.call(this, k); };
    PERSIST.save = () => {};
    if (PERSIST.mirror) PERSIST.mirror = () => {};
  });
  await page.reload();
}

async function modeClone(){
  console.log('clone — screens, corner windows and copies are not restarts; a kill is, once');
  const ctx = await newCtx();
  const page = await ctx.newPage();
  await page.goto(base); await booted(page);
  await playFresh(page, 1.5);
  const count = () => page.evaluate(() => Number(localStorage.getItem('mb8_restarts')) || 0);
  const mark = p => p.evaluate(() => JSON.parse(sessionStorage.getItem('mb8_alive') || 'null'));
  // (written to run against a build without ALIVE too — 7aa26f4 — for the before figure)
  const boothId = await page.evaluate(() => typeof ALIVE !== 'undefined' ? ALIVE.id : null);
  const verdictOf = p => p.evaluate(async () => { if (typeof ALIVE === 'undefined') return null; await ALIVE.ready; return ALIVE.verdict; });
  const n0 = await count();
  // a stage window, opened from the booth: it inherits the booth's sessionStorage, mark and all
  const [scr] = await Promise.all([ctx.waitForEvent('page'), page.evaluate(() => { STAGE.wins.push(window.open(STAGE.url(1, 1, false, 's1'), 'mb8stage1', 'width=640,height=360')); })]);
  await booted(scr); await sleep(800);
  R('a stage window logs no restart', (await count()) === n0 && !(await verdictOf(scr)), `count ${n0} → ${await count()}`);
  // a corner window: a frame in the booth's own page, sharing its sessionStorage
  await page.evaluate(() => STAGE.openPip({ n: 1 }));
  await page.waitForFunction(() => STAGE.pips.length > 0, null, { timeout: 10000 }); await sleep(2500);
  let m = await mark(page);
  R('a corner window logs no restart and leaves the booth\'s mark alone', (await count()) === n0 && !!m && (!boothId || m.id === boothId) && m.playing === true,
    `count ${await count()}, mark ${m ? (!boothId || m.id === boothId ? 'the booth\'s' : 'another page\'s') + (m.playing ? ', playing' : ', idle') : 'gone'}`);
  await page.evaluate(() => STAGE.stop()); await sleep(800);
  m = await mark(page);
  R('the booth\'s mark survives the stage stopping', !!m && (!boothId || m.id === boothId), m ? 'kept' : 'gone');
  try { await scr.close(); } catch (e){}
  await sleep(3200);                         // the activity log's own save has run
  const opened = await page.evaluate(async () => ((await DB.kvGet('activity')) || []).filter(e => /^Opened/.test(e.m)).map(e => e.n || 1));
  R('the stored activity is the booth\'s own (no screen wrote over it)', opened.length === 1 && opened[0] === 1, 'Opened ×' + opened.join('+'));
  // a duplicated booth: a window.open copy of the booth's own address inherits the mark while the booth lives
  const [dup] = await Promise.all([ctx.waitForEvent('page'), page.evaluate(() => { window.open(location.href, '_blank'); })]);
  await booted(dup); await sleep(1000);
  const dupN = await dup.evaluate(() => ACTIVITY.list.filter(e => /restarted this page on its own/.test(e.m)).length);
  R('a duplicated booth logs no restart', !dupN && (await count()) === n0, `count ${n0} → ${await count()}`);
  await dup.close();
  // and a real kill: the page vanishes without its pagehide (see kill())
  await kill(page);
  await booted(page); await verdictOf(page);
  const named = await page.evaluate(() => ACTIVITY.list.filter(e => /restarted this page on its own/.test(e.m)).map(e => e.m));
  const playing = named.length === 1 && /, playing/.test(named[0]);
  R('a real kill is named exactly once', playing && (await count()) === n0 + 1,
    `count ${n0} → ${await count()}, logged ${named.length}×, ${playing ? 'playing' : 'not playing'}`);
  await ctx.close();
}

const MODES = { pagehide: modePagehide, boot: modeBoot, clone: modeClone };
for (const [name, run] of Object.entries(MODES)){
  if (ONLY.length && !ONLY.includes(name)) continue;
  try { await run(); } catch (e){ R(name + ' ran to the end', false, e.message.split('\n')[0]); }
}
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close(); server.close();
process.exit(fail ? 1 : 0);
