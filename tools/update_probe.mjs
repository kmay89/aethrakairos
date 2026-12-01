/* UPDATE PROBE — does a deploy actually reach the listener?
 *
 * The self-update path is the one piece of this app that cannot be unit-tested,
 * because the thing under test IS the browser: a service-worker registration,
 * a waiting worker, a byte-compared shell, a controllerchange, a reload. Every
 * part of it is pure and tested (updateGate, updateProgress, updateWatchdogStep,
 * updateReminder) and none of that would have caught the bug this tool was
 * written for — a tap on "Update now" that silently did nothing.
 *
 * So it serves a scratch copy of docs/ over a real origin, boots the real page,
 * simulates a deploy by rewriting MB8_BUILD (and sw.js's VERSION) on disk, and
 * then checks that a listener who taps Update ends up on the new build.
 *
 * The origin serves STRONG content-hash ETags and answers If-None-Match with
 * 304, like a real host: the worker's shell check trusts an unchanged strong
 * ETag before reading any body, so every deploy here is detected through that
 * path — a moved ETag — and the un-stamped deploy guards it.
 *
 * Scenarios (all run by default):
 *   stamped    a normal release — sw.js changes, a new worker waits
 *   unstamped  a deploy that forgot the stamp — only index.html differs, so
 *              only the worker's byte-compare can notice it
 *   current    no deploy at all — a correct app is silent, and a card raised in
 *              error can leave
 *   finger     a pending update never reloads under a tap (the ✕ report)
 *   quiet      a fresh page shows the badge, never reloads while young, swaps in the quiet
 *   again      the reported loop: the origin probe must reach the origin, and a
 *              swap already applied must never be offered a second time
 *   idle       a worker installed from a changed sw.js while the shell stayed
 *              put — it carries the running build and must be retired, not sold
 *   sibling    two clients open; ONE applies. The other — its own named worker
 *              offer up, mid-set in the booth — has its waiting worker
 *              consumed out from under it: the state that used to leave a
 *              dead Update button and a page stranded on old code. It must
 *              keep a live offer, hold it while the booth is open, and land
 *              it by itself in the quiet once the booth closes
 *   handover   the same, by a quieter road: a tab opened AFTER the deploy
 *              boots on the new shell, finds a waiting worker carrying its own
 *              build and hands it over silently at launch
 *   later      "Later" is a promise: it must survive a reload, show a badge,
 *              remind once when it expires, and clear when the update lands
 *
 *   node tools/update_probe.mjs [--only stamped,sibling] [--keep]
 */
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync, cpSync, rmSync } from 'fs';
import { join, extname } from 'path';
import { createHash } from 'crypto';

const args = process.argv.slice(2);
const flag = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const ONLY = (flag('--only') || '').split(',').filter(Boolean);
const KEEP = args.includes('--keep');
const NEW = 'probe0new0';
const SRC = 'docs';
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

let pass = 0, fail = 0;
const results = [];
function verdict(name, ok, detail){
  results.push({ name, ok, detail });
  if (ok) pass++; else fail++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  · ' + detail : ''}`);
}

/* a throwaway origin serving a COPY, so the probe can rewrite the deploy under
 * the browser's feet without touching the repo */
function site(tag){
  const dir = join('tests', '_tmp_update_' + tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const f of ['index.html', 'sw.js', 'three.min.js', 'manifest.webmanifest', 'news.json', 'catalog.json'])
    if (existsSync(join(SRC, f))) cpSync(join(SRC, f), join(dir, f));
  if (existsSync(join(SRC, 'icons'))) cpSync(join(SRC, 'icons'), join(dir, 'icons'), { recursive: true });
  const hits = [];                          // every request that reached the ORIGIN
  const server = createServer((req, res) => {
    hits.push(req.url);
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const f = join(dir, p === '/' ? 'index.html' : p.slice(1));
    if (!existsSync(f) || statSync(f).isDirectory()){ res.writeHead(404); res.end(); return; }
    // no-cache on everything: the probe measures the SERVICE WORKER's update
    // machinery, and an HTTP cache in the way would measure the wrong thing.
    // A strong ETag of the bytes, and a 304 when it still matches — a real host
    const body = readFileSync(f);
    const tag = '"' + createHash('sha1').update(body).digest('hex').slice(0, 20) + '"';
    if (req.headers['if-none-match'] === tag){
      res.writeHead(304, { ETag: tag, 'Cache-Control': 'no-cache' }); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(f)] || 'application/octet-stream',
      'Cache-Control': 'no-cache', ETag: tag });
    res.end(body);
  });
  return { dir, server, hits, close(){ server.close(); if (!KEEP) rmSync(dir, { recursive: true, force: true }); } };
}
function deploy(dir, stampSw){
  writeFileSync(join(dir, 'index.html'), readFileSync(join(dir, 'index.html'), 'utf8')
    .replace(/const MB8_BUILD = '[^']*';/, `const MB8_BUILD = '${NEW}';`));
  if (stampSw) writeFileSync(join(dir, 'sw.js'), readFileSync(join(dir, 'sw.js'), 'utf8')
    .replace(/const VERSION = '[^']*';/, `const VERSION = '${NEW}';`));
}
/* A DEPLOY OF THE WORKER ALONE. sw.js and index.html are separate objects with
 * separate journeys through a CDN, so this is not a hypothetical: a worker
 * installs from a changed sw.js while the edge still serves the previous shell,
 * and then waits — carrying the build already running. */
function bumpWorkerOnly(dir){
  writeFileSync(join(dir, 'sw.js'), readFileSync(join(dir, 'sw.js'), 'utf8')
    .replace(/const VERSION = '[^']*';/, `const VERSION = '${NEW}';`));
}
/* Clear the curtains and hold auto-apply off. SHOW mode is the app's own
 * "never yank a performance" switch, which is exactly the gate needed to test
 * what a deliberate TAP does rather than what the timer does. */
async function prep(page){
  await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 40000 });
  await page.evaluate(() => {
    for (const id of ['firstRun', 'coach', 'onboard', 'emptyState', 'help']){
      const n = document.getElementById(id);
      if (n){ n.classList.remove('open', 'in'); n.style.display = 'none'; }
    }
    if (typeof POWER !== 'undefined') POWER.set('show', false);
  });
}
/* Press the control, not the pixel. Playwright's click is viewport-aware and
   began timing out with "element is outside of the viewport" as the HUD grew —
   which says something about layout on a 1280x720 headless window and nothing
   about the update machinery this tool exists to test. Dispatching the click on
   the element runs the same handler a tap runs. */
const build = page => page.evaluate(() => (typeof MB8_BUILD === 'string' ? MB8_BUILD : '?')).catch(() => '?');

async function run(tag, stampSw, fn){
  const s = site(tag);
  await new Promise(r => s.server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${s.server.address().port}`;
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium',
    args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
  const ctx = await browser.newContext();
  // a first run opens on the language picker, and a pending update rightly
  // waits while a person is choosing — these scenarios are about what comes after
  await ctx.addInitScript(() => { try { localStorage.setItem('mb8_lang', 'en'); } catch (e){} });
  try { await fn({ origin, ctx, dir: s.dir, stampSw, hits: s.hits }); }
  finally { await browser.close(); s.close(); }
}

const want = n => !ONLY.length || ONLY.includes(n);

// ---------------------------------------------------------------- one client
for (const [tag, stampSw, label] of [['stamped', true, 'stamped'], ['unstamped', false, 'unstamped']]){
  if (!want(tag)) continue;
  console.log(`\n${label} deploy — a listener taps Update now`);
  await run(tag, stampSw, async ({ origin, ctx, dir, stampSw }) => {
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await prep(page);
    await page.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    const from = await build(page);
    deploy(dir, stampSw);
    await page.evaluate(() => checkForUpdate());
    const offered = await page.waitForFunction('!document.getElementById("btnUpdate").hidden', null,
      { timeout: 30000 }).then(() => true).catch(() => false);
    verdict(`${label}: the update is offered`, offered);
    if (!offered) return;
    await page.evaluate(() => document.getElementById('btnUpdate').click());
    await page.waitForTimeout(300);
    verdict(`${label}: the card opens`, await page.evaluate(() =>
      document.getElementById('updateCard').classList.contains('in')));
    await page.evaluate(() => document.getElementById('upNow').click());
    await page.waitForTimeout(5000);
    await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 25000 }).catch(() => {});
    const to = await build(page);
    verdict(`${label}: the tap lands the new build`, to === NEW, `${from} -> ${to}`);
  });
}

/* ------------------------------------------------- AN IDLE PAGE UPDATES IN THE QUIET
 * A fresh page used to read as quiet-forever, so a ready update applied itself
 * seconds after the page had painted: every launch after a deploy opened and
 * then refreshed under the listener's eyes. Now the launch counts as a touch and
 * the quiet is counted from boot: the badge shows (no toast in the first
 * minute), nothing reloads while the page is young — and once the room has
 * genuinely been quiet and hands-off for the gate's two minutes (simulated here
 * by backdating the stamps), the page swaps itself with no card and no toast. */
if (want('quiet')){
  console.log('\nidle page, fresh deploy — the badge, no reload while young; the swap lands in the quiet');
  await run('quiet', true, async ({ origin, ctx, dir }) => {
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await prep(page);
    await page.evaluate(() => { if (typeof POWER !== 'undefined') POWER.set('auto', false); });
    await page.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    // watch for any card or toast the moment one appears, across the reload
    await page.addInitScript(() => { window.__sawCard = false; });
    await page.evaluate(() => {
      window.__sawCard = false;
      new MutationObserver(() => {
        const b = document.getElementById('btnUpdate');
        if (b && !b.hidden && !b.disabled) window.__sawCard = true;
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden', 'disabled'] });
    });
    const toastsBefore = await page.evaluate(() => [...document.getElementById('toasts').children].map(t => t.textContent));
    const from = await build(page);
    deploy(dir, true);
    await page.evaluate(() => checkForUpdate());
    // the badge arrives; the young page does not reload under the eyes that just opened it
    const young = await page.evaluate(() => new Promise(r => setTimeout(() => r({
      card: window.__sawCard, build: typeof MB8_BUILD === 'string' ? MB8_BUILD : '?',
      requested: typeof updateRequested !== 'undefined' ? updateRequested : null,
    }), 8000))).catch(() => null);
    const toastsYoung = await page.evaluate(() => [...document.getElementById('toasts').children].map(t => t.textContent)).catch(() => []);
    verdict('quiet: a fresh page shows the badge and does not reload itself while young',
      !!young && young.card && young.build === from && young.requested === false,
      young ? `card ${young.card} · still ${young.build} · requested ${young.requested}` : 'page gone');
    verdict('quiet: …and no toast in the first minute (the badge is the word)',
      !toastsYoung.some(t => /new version/i.test(t) && !toastsBefore.includes(t)), 'toasts: ' + toastsYoung.join(' | '));
    // the quiet has passed (backdated: two minutes of silence, a minute hands-off) — the 5 s poll swaps the page
    const nav = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    await page.evaluate(() => { UPDATE._lastPlayingAt = Date.now() - 3 * 60 * 1000; UPDATE._lastTouchAt = Date.now() - 2 * 60 * 1000; });
    await nav;
    await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 25000 }).catch(() => {});
    verdict('quiet: once the room has been quiet and hands-off, the page lands the new build by itself', (await build(page)) === NEW, `${from} -> ${await build(page)}`);
  });
}

/* ------------------------------------------------- NEVER UNDER A FINGER
 * The report: "right after I play the first track it pops up the [queue] and
 * when I hit the x it refreshes". A lesson opened a panel, an update was
 * pending, nothing had been playing long, and the gate's only question was
 * "is music playing?" — so the tap on the close box was followed by a reload.
 * A person touching the app, or anything open on screen, holds the swap; put
 * the app down and it lands by itself. */
if (want('finger')){
  console.log('\na pending update and a finger on a close box — no reload under the hand');
  await run('finger', true, async ({ origin, ctx, dir }) => {
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await prep(page);
    await page.evaluate(() => { if (typeof POWER !== 'undefined') POWER.set('auto', false); });
    await page.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    const running = await build(page);
    let navs = 0;
    page.on('framenavigated', f => { if (f === page.mainFrame()) navs++; });
    await page.evaluate(() => openPlaylist(true));          // what the heart lesson does
    await page.waitForTimeout(900);                          // let the panel finish sliding in
    deploy(dir, true);
    await page.evaluate(() => checkForUpdate());
    await page.waitForFunction('UPDATE.ready()', null, { timeout: 30000 }).catch(() => {});
    // the page reloading out from under the panel IS the failure — report it,
    // don't crash on the destroyed context
    // the page is aged past its boot grace first: a young page holds the swap on its own,
    // and this scenario is about the open panel and the tap — only they may hold it now
    await page.evaluate(() => { const t = Date.now() - 3 * 60 * 1000; UPDATE._bootAt = t; UPDATE._lastTouchAt = t; UPDATE._lastPlayingAt = t; });
    const x = await page.evaluate(() => { const r = document.getElementById('plClose').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }).catch(() => null);
    if (x) await page.mouse.click(x.x, x.y);                 // a real pointer, as a finger would
    await page.waitForTimeout(7000);                         // longer than the 5 s auto-apply tick
    verdict('finger: the tap on ✕ is not followed by a reload', !!x && navs === 0 && (await build(page)) === running,
      navs + ' navigation(s), on ' + await build(page));
    if (!x || navs) return;
    verdict('finger: the ✕ closed the panel', await page.evaluate(() => !el.playlist.classList.contains('open')));
    verdict('finger: the update waits on the button instead',
      await page.evaluate(() => !document.getElementById('btnUpdate').hidden && UPDATE.ready()));
    // put the app down: a minute with no touch and nothing open → it lands by itself
    const nav = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
    // put down: hands off for a minute AND quiet for the gate's two — a fresh page is quiet since boot, not forever
    await page.evaluate(() => { UPDATE._lastTouchAt = Date.now() - 61000; UPDATE._lastPlayingAt = Date.now() - 3 * 60 * 1000; maybeAutoApply(); });
    await nav;
    const landed = await page.waitForFunction(n => typeof MB8_BUILD === 'string' && MB8_BUILD === n && window.__mb8Booted === true,
      NEW, { timeout: 25000 }).then(() => true).catch(() => false);
    verdict('finger: once the app is put down, the update lands by itself', landed, 'on ' + await build(page));
  });
}

/* ------------------------------------------------- NO DEPLOY, NO OFFER
 * The failure a listener actually reported, and the one nothing here was
 * watching for: a card reading "05d9b7a1af → new" for the build they were
 * already running. Applying it changed nothing, the next check raised it again,
 * and the loop brake in updateGate — which only ever rate-limited the AUTOMATIC
 * apply — let it keep coming back by hand.
 *
 * So: boot, settle, then check for updates repeatedly WITHOUT deploying
 * anything. A correct app is silent. This also re-checks after a reload, because
 * every new worker starts with an empty versioned cache and the byte-compare
 * used to fire against that nothing and call it a fresh shell. */
if (want('current')){
  console.log('\nno deploy at all — the app must not offer an update to itself');
  await run('current', true, async ({ origin, ctx }) => {
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await prep(page);
    await page.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    const running = await build(page);
    for (let i = 0; i < 4; i++){
      await page.evaluate(() => checkForUpdate());
      await page.waitForTimeout(1200);
    }
    const quiet = await page.evaluate(() => ({
      hidden: document.getElementById('btnUpdate').hidden,
      source: UPDATE.source, newBuild: UPDATE.newBuild,
    }));
    verdict('current: four checks, no deploy, no offer', quiet.hidden === true,
      'button hidden ' + quiet.hidden + ' · source "' + quiet.source + '" · target "' + quiet.newBuild + '"');

    // ...and again after a reload, which is when a fresh worker's cache is cold
    await page.reload({ waitUntil: 'domcontentloaded' });
    await prep(page);
    await page.waitForTimeout(1500);
    for (let i = 0; i < 3; i++){
      await page.evaluate(() => checkForUpdate());
      await page.waitForTimeout(1200);
    }
    const after = await page.evaluate(() => ({
      hidden: document.getElementById('btnUpdate').hidden, build: MB8_BUILD,
    }));
    verdict('current: still silent after a reload', after.hidden === true && after.build === running,
      'button hidden ' + after.hidden + ' · still on ' + after.build);

    /* AND A CARD RAISED IN ERROR MUST BE ABLE TO LEAVE. Forcing the exact claim
     * that caused the report — a controllerchange nobody asked for, which carries
     * no build id and measured nothing — must end with the button withdrawn once
     * the deployed shell is checked and found to be this very build, not with a
     * card the listener has to dismiss forever. */
    await page.evaluate(() => offerUpdate('claim', ''));
    const withdrawn = await page.waitForFunction('document.getElementById("btnUpdate").hidden === true',
      null, { timeout: 15000 }).then(() => true).catch(() => false);
    verdict('current: an unmeasured claim is checked and withdrawn, not shown', withdrawn,
      withdrawn ? 'verified against the deployed shell and dropped' : 'the card stayed up');

    /* AND A FINGERPRINT NAMING NOTHING NEW IS ASKED, NOT BELIEVED. This used to
     * stand on sight — so that an un-stamped deploy (new bytes, old id) could be
     * offered — and that rule was the reported loop: every release reached
     * production twice (merge un-stamped, stamp commit minutes later), and any
     * byte-compare that disagreed with a cache became a card offering the build
     * already running. Every deploy is now stamped at build time, so the origin
     * is asked; with no deploy behind the claim, the card never stays. */
    await page.evaluate(() => { withdrawOffer('probe reset', true); offerUpdate('shell', '', 'probe0print0'); });
    const printGone = await page.waitForFunction('document.getElementById("btnUpdate").hidden === true',
      null, { timeout: 15000 }).then(() => true).catch(() => false);
    verdict('current: a fingerprint that names nothing new is checked and dropped', printGone,
      printGone ? 'asked the origin, found this very build' : 'offered the running build');

    /* AND A CLAIM WITH NEITHER FINGERPRINT NOR BUILD IS A GHOST. Retired worker
     * generations announce SHELL_FRESH with no print — before the print existed —
     * and a listener's ACTIVE worker can be exactly that old, because a waiting
     * worker only activates on an apply or a full close. That voice is what kept
     * rendering "→ new" after everything else was fixed. It gets verified against
     * the origin and, with no deploy behind it, withdrawn — and since the card is
     * OPEN when it happens, the card must turn into the status the loop never
     * had: "You're up to date". */
    await page.evaluate(() => { withdrawOffer('probe reset', true); offerUpdate('shell', '', ''); });
    const ghostGone = await page.waitForFunction('document.getElementById("btnUpdate").hidden === true',
      null, { timeout: 15000 }).then(() => true).catch(() => false);
    verdict('current: a nameless, unprinted shell claim is verified away, not believed', ghostGone,
      ghostGone ? 'asked the origin, found this very build, stood down' : 'the ghost was believed');
    await page.evaluate(() => { updateCardOpen(true); offerUpdate('shell', '', ''); });
    const saysSo = await page.waitForFunction(
      "document.getElementById('upTitle').textContent.indexOf('up to date') >= 0", null,
      { timeout: 15000 }).then(() => true).catch(() => false);
    verdict('current: with the card open, the verdict is spoken — "You\'re up to date"', saysSo,
      'title "' + await page.evaluate(() => document.getElementById('upTitle').textContent) + '"');
    await page.evaluate(() => updateCardOpen(false));
  });
}

/* ------------------------------------------------- THE OFFER THAT KEPT COMING
 * The report, in the listener's words: "update is working but not knowing it has
 * and keeps offering it". Three separate mechanisms let that happen, and each
 * gets a scenario here, because each is invisible to the other two.
 */
if (want('again')){
  console.log('\napplied once — the same swap must never be offered again');
  await run('again', false, async ({ origin, ctx, dir, hits }) => {
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await prep(page);
    await page.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});

    /* 1 · THE ORIGIN PROBE MUST REACH THE ORIGIN. verifyShell() is the whole
     * verification layer, and it fetched `index.html?_v=…` — which the worker's
     * shell route matches, because that route compares PATHS and a query string
     * is not one. The probe was answered out of the cache, by the worker, and
     * every verdict it produced was the cache's opinion of itself. */
    const before = hits.length;
    await page.evaluate(() => verifyShell('claim'));
    await page.waitForTimeout(1500);
    const probed = hits.slice(before).filter(u => /mb8probe/.test(u));
    verdict('again: the origin probe reaches the origin, not our own cache', probed.length > 0,
      probed.length + ' request(s) past the service worker');

    /* 2 · AN UN-STAMPED DEPLOY IS NOT DANGLED AS AN UPDATE TO THE RUNNING BUILD.
     * Same build id, different bytes: it cannot say what it is, and offering it
     * is the card that "never knew you were on the latest". Production stamps
     * every deploy at build time now, so this only happens to a host that skips
     * the stamp — and even there nothing is lost: the worker has recached the
     * new shell, so the NEXT launch simply runs it, without a card. */
    writeFileSync(join(dir, 'index.html'), readFileSync(join(dir, 'index.html'), 'utf8')
      .replace('</html>', '<!-- probe-unstamped --></html>'));
    for (let i = 0; i < 3; i++){ await page.evaluate(() => checkForUpdate()); await page.waitForTimeout(1500); }
    verdict('again: an un-stamped deploy is not offered as an update to the running build',
      await page.evaluate(() => document.getElementById('btnUpdate').hidden === true),
      'source "' + await page.evaluate(() => UPDATE.source) + '"');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await prep(page);
    const arrived = await page.evaluate(() => document.documentElement.outerHTML.includes('probe-unstamped'));
    verdict('again: it still arrives — the next launch runs the new bytes', arrived);

    // now replay the announcement the worker would make about those bytes. A
    // correct app has nothing to say: the origin serves this very build.
    await page.evaluate(() => offerUpdate('shell', MB8_BUILD, 'probe0print1'));
    await page.waitForTimeout(800);
    for (let i = 0; i < 3; i++){ await page.evaluate(() => checkForUpdate()); await page.waitForTimeout(1200); }
    verdict('again: the same claim, replayed, is not a card',
      await page.evaluate(() => document.getElementById('btnUpdate').hidden === true),
      'source "' + await page.evaluate(() => UPDATE.source) + '"');
  });
}

/* 3 · A WAITING WORKER WITH NOTHING TO BRING. sw.js changed and index.html did
 * not — a real CDN state, and one that used to raise a card on every single
 * launch reading "<build> → new", because a waiting worker was believed on
 * sight. Applying it activated a worker whose cache held the shell already
 * running, changed nothing, and left the next launch to find the next one. */
if (want('idle')){
  console.log('\na waiting worker that carries this very build — retire it, do not offer it');
  await run('idle', false, async ({ origin, ctx, dir }) => {
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await prep(page);
    await page.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    const running = await build(page);
    bumpWorkerOnly(dir);
    /* AWAIT the registration's own update job. checkForUpdate() fires it and
     * walks away, which is right for the app and wrong for a probe: in a
     * headless page nobody is looking at, Chromium is in no hurry to run an
     * update job for a promise nothing holds, and forty seconds of polling
     * found an install that had never started. Awaiting the same call the app
     * makes changes the harness's patience, not the app's behaviour — from here
     * on it is the page's own updatefound/statechange listeners doing the work.
     *
     * The retirement is then read out of the ACTIVITY log rather than by
     * watching registration.waiting: the fix is faster than a poll can be — the
     * worker is handed over within a round-trip of installing — so waiting for
     * `waiting` to be non-null is a race the CORRECT app wins. The log is the
     * receipt it leaves behind. */
    await page.evaluate(() => swReg.update().catch(() => {}));
    const retired = await page.waitForFunction(
      "ACTIVITY.list.some(e => /handed over quietly/.test(e.m || ''))", null,
      { timeout: 40000 }).then(() => true).catch(() => false);
    verdict('idle: a worker carrying the running build is retired, not sold', retired,
      retired ? 'handed over without a word' : 'no handover in the log');
    verdict('idle: and it never became a card',
      await page.evaluate(() => document.getElementById('btnUpdate').hidden === true),
      'target was "' + await page.evaluate(() => UPDATE.newBuild || 'new') + '"');
    verdict('idle: nothing is left waiting to ask again next launch',
      await page.evaluate(() => !(swReg && swReg.waiting)));
    verdict('idle: the listener is still on the build they booted', (await build(page)) === running);
  });
}

// ------------------------------------------------------------ two clients
/* the stale tab, mid-set: its offer must come back to life after a sibling's
 * handover, hold while the booth is open, and land by itself once the booth
 * closes and the room has been quiet (backdated, as in 'quiet') */
async function staleTabHolds(P, tag){
  await P.bringToFront();
  await P.waitForTimeout(2500);
  const st = await P.evaluate(() => ({ ready: UPDATE.ready(), source: UPDATE.source,
    waiting: !!(swReg && swReg.waiting), build: UPDATE.newBuild })).catch(() => null);
  verdict(`${tag}: the stale tab still has a live offer`, !!st && st.ready && st.source === 'shell',
    JSON.stringify(st));
  let navs = 0;
  P.on('framenavigated', f => { if (f === P.mainFrame()) navs++; });
  const quiet = () => { UPDATE._lastPlayingAt = Date.now() - 3 * 60 * 1000; UPDATE._lastTouchAt = Date.now() - 2 * 60 * 1000; };
  await P.evaluate(`(${quiet})(); POWER.set('auto', false); (${quiet})();`);
  await P.waitForTimeout(11000);                // two 5 s polls, in the quiet, with the booth open
  const held = await P.evaluate(() => ({ build: MB8_BUILD, verdict: autoApplyVerdict(),
    booth: BOOTH.open, requested: updateRequested })).catch(() => null);
  verdict(`${tag}: …held while the booth is open`,
    !!held && navs === 0 && held.build !== NEW && held.verdict === 'wait' && !held.requested,
    JSON.stringify(held) + ' · navigations ' + navs);
  const nav = P.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
  await P.evaluate(`BOOTH.toggle(false); (${quiet})();`);
  await nav;
  await P.waitForFunction('window.__mb8Booted === true', null, { timeout: 25000 }).catch(() => {});
  const to = await build(P);
  verdict(`${tag}: …and lands by itself in the quiet once the booth closes`, to === NEW, 'ended on ' + to);
}
/* a tab names its own waiting-worker offer, the way a live page does when the
 * install lands under it — the state the stale-offer bug needed */
async function namedWorkerOffer(P, tag){
  await P.evaluate(() => swReg && swReg.update().catch(() => {}));
  await P.waitForFunction('!!(swReg && swReg.waiting)', null, { timeout: 40000 }).catch(() => {});
  await P.evaluate(() => { if (UPDATE.source !== 'worker' || !UPDATE.newBuild) offerUpdate('worker', ''); });
  const ok = await P.waitForFunction(`UPDATE.source === 'worker' && UPDATE.newBuild === '${NEW}'`, null,
    { timeout: 20000 }).then(() => true).catch(() => false);
  verdict(`${tag}: the stale tab raised its own named worker offer`, ok,
    await P.evaluate(() => 'source=' + UPDATE.source + ' newBuild=' + UPDATE.newBuild).catch(() => '?'));
  await P.evaluate(() => BOOTH.toggle(true));   // mid-set: the booth is open
}
if (want('sibling')){
  console.log('\nsibling deploy — one client applies, the other must not be stranded');
  await run('sibling', true, async ({ origin, ctx, dir }) => {
    const A = await ctx.newPage(); await A.goto(origin + '/', { waitUntil: 'domcontentloaded' }); await prep(A);
    await A.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    const B = await ctx.newPage(); await B.goto(origin + '/', { waitUntil: 'domcontentloaded' }); await prep(B);
    await B.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    deploy(dir, true);
    await A.evaluate(() => checkForUpdate());
    await A.waitForFunction('UPDATE.ready()', null, { timeout: 30000 }).catch(() => {});
    await namedWorkerOffer(B, 'sibling');
    // evaluate() can reject as the page navigates out from under it — that IS
    // the swap working, so the throw is the expected case, not a failure
    await A.bringToFront();
    await A.evaluate(() => applyUpdate()).catch(() => {});
    await A.waitForFunction(`typeof MB8_BUILD === 'string' && MB8_BUILD === '${NEW}'`, null,
      { timeout: 25000 }).catch(() => {});
    verdict('sibling: the client that applied is updated', (await build(A)) === NEW);
    // the whole point: B's waiting worker is gone, so B must have noticed that
    // the shell it is running is now stale — and say so with a live offer
    await staleTabHolds(B, 'sibling');
  });
}
/* ---------------------------------------------- THE LAUNCH-TIME HANDOVER
 * Nobody taps anything. The old worker recaches the new shell on its check, so
 * a tab opened after the deploy boots on the NEW build, finds a waiting worker
 * carrying that very build, and retires it quietly (shellIsCurrent) — which is
 * a controllerchange for every older tab, exactly as if a sibling had tapped. */
if (want('handover')){
  console.log('\nlaunch-time handover — a tab opened after the deploy hands the worker over quietly');
  await run('handover', true, async ({ origin, ctx, dir }) => {
    const A = await ctx.newPage(); await A.goto(origin + '/', { waitUntil: 'domcontentloaded' }); await prep(A);
    await A.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    deploy(dir, true);
    await A.evaluate(() => checkForUpdate());     // the old worker recaches the new shell; the new worker installs
    await A.waitForFunction(`UPDATE.newBuild === '${NEW}'`, null, { timeout: 30000 }).catch(() => {});
    await namedWorkerOffer(A, 'handover');
    const C = await ctx.newPage(); await C.goto(origin + '/', { waitUntil: 'domcontentloaded' }); await prep(C);
    const quietly = await C.waitForFunction("ACTIVITY.list.some(e => /handed over quietly/.test(e.m || ''))", null,
      { timeout: 40000 }).then(() => true).catch(() => false);
    verdict('handover: the new tab boots on the new build and retires the worker quietly',
      quietly && (await build(C)) === NEW, 'C on ' + await build(C) + (quietly ? ' · handed over' : ' · no handover in its log'));
    await C.close();
    await staleTabHolds(A, 'handover');
  });
}

// ------------------------------------------------------------------- later
if (want('later')){
  console.log('\n"Later" — a promise that outlives the page');
  await run('later', true, async ({ origin, ctx, dir }) => {
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' }); await prep(page);
    await page.waitForFunction('navigator.serviceWorker.controller !== null', null, { timeout: 25000 }).catch(() => {});
    deploy(dir, true);
    await page.evaluate(() => checkForUpdate());
    await page.waitForFunction('!document.getElementById("btnUpdate").hidden', null, { timeout: 30000 });
    verdict('later: a waiting update wears a dot',
      await page.evaluate(() => document.getElementById('upBadge').textContent) === '•');
    await page.evaluate(() => document.getElementById('btnUpdate').click()); await page.waitForTimeout(250);
    await page.evaluate(() => document.getElementById('upLater').click()); await page.waitForTimeout(400);
    verdict('later: the badge becomes the count',
      await page.evaluate(() => document.getElementById('upBadge').textContent) === '1');
    await page.reload({ waitUntil: 'domcontentloaded' }); await prep(page);
    await page.waitForTimeout(1500);
    const kept = await page.evaluate(() => ({ d: UPDATE.deferrals, s: UPDATE.snoozedUntil > Date.now() }));
    verdict('later: the deferral survives a reload', kept.d === 1 && kept.s, JSON.stringify(kept));
    // the reminder: due once when the snooze runs out, never twice
    const r = await page.evaluate(() => {
      UPDATE.source = 'shell';                 // a pending update to be reminded about
      UPDATE.deferrals = 2; UPDATE.lastRemindAt = 0;
      UPDATE.snoozedUntil = Date.now() - 1000; UPDATE._persist();
      const host = document.getElementById('toasts');
      UPDATE.remind();
      const first = { toasts: host.children.length, stamped: UPDATE.lastRemindAt > 0 };
      UPDATE.remind();
      return { ...first, after: host.children.length };
    });
    verdict('later: the reminder fires exactly once per expiry',
      r.stamped && r.toasts === r.after, JSON.stringify(r));
    await page.evaluate(() => { const c = document.getElementById('updateCard'); if (c) c.classList.remove('in'); });
    await page.evaluate(() => document.getElementById('btnUpdate').click()); await page.waitForTimeout(250);
    await page.evaluate(() => document.getElementById('upNow').click()); await page.waitForTimeout(5000);
    await page.waitForFunction('window.__mb8Booted === true', null, { timeout: 25000 }).catch(() => {});
    const done = await page.evaluate(() => ({ b: MB8_BUILD, d: UPDATE.deferrals })).catch(() => ({}));
    verdict('later: applying clears the deferral count', done.b === NEW && done.d === 0, JSON.stringify(done));
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
