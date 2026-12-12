// Mobile test: loads the game in headless Chromium with phone emulation (touch, small viewport,
// high pixel ratio) and plays it with real touch events (Chrome DevTools Protocol), then checks
// desktop keyboard shortcuts still work.
//
//   node tools/test-mobile.mjs            screenshots go to tools/results/mobile-*.png
//
// Checks (exit code 1 if any fails):
//   - phone gets the 'mobile' quality profile (smaller unit capacity, capped resolution)
//   - tapping the play button starts a run
//   - HUD buttons are >= 44 px touch targets, inside the screen, and do not overlap each other
//   - tap "send units" buys units; press-and-hold a trait shows its tooltip and buys nothing
//   - tap an empty safe-zone plot builds a generator; a one-finger drag pans and builds nothing
//   - two-finger pinch zooms; double tap refits; the page itself never scrolls or zooms
//   - rotating to landscape moves the action bar to a right-hand column and reframes the maze
//   - desktop: Enter starts a run, V toggles the view, hover still shows tooltips
// Says nothing about real-phone frame rate: headless Chromium renders with SwiftShader (CPU).

import { createRequire } from 'node:module';
import fs from 'node:fs';
import { startServer } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const port = 8240 + Math.floor(Math.random() * 50);
const outDir = new URL('./results/', import.meta.url).pathname;
fs.mkdirSync(outDir, { recursive: true });
const server = await startServer(port);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

const failures = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failures.push(msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(contextOpts, query = '') {
  const ctx = await browser.newContext(contextOpts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 300)));
  // Fresh progress each time (meta persists in localStorage).
  await page.goto(`http://localhost:${port}/index.html?seed=1${query}`);
  await page.waitForFunction(() => window.DNTD && (window.DNTD.error || window.DNTD.sim), null, { timeout: 30000 });
  const err = await page.evaluate(() => window.DNTD.error);
  if (err) throw new Error(err);
  await page.waitForTimeout(800);
  return { ctx, page, errors };
}

// ---- touch helpers (CDP) -------------------------------------------------------------------------
async function touch(page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, i) => ({ x: p.x, y: p.y, id: p.id ?? i })) });
  return {
    async tap(x, y) {
      await send('touchStart', [{ x, y }]);
      await sleep(60);
      await send('touchEnd', []);
      await sleep(120);
    },
    async hold(x, y, ms = 700, during) {
      await send('touchStart', [{ x, y }]);
      await sleep(ms);
      if (during) await during();
      await send('touchEnd', []);
      await sleep(150);
    },
    async drag(x0, y0, x1, y1, steps = 8) {
      await send('touchStart', [{ x: x0, y: y0 }]);
      for (let i = 1; i <= steps; i++) {
        await send('touchMove', [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps }]);
        await sleep(16);
      }
      await send('touchEnd', []);
      await sleep(120);
    },
    async pinch(cx, cy, d0, d1, steps = 8) {
      const pts = (d) => [{ x: cx - d / 2, y: cy, id: 0 }, { x: cx + d / 2, y: cy, id: 1 }];
      await send('touchStart', pts(d0));
      for (let i = 1; i <= steps; i++) {
        await send('touchMove', pts(d0 + ((d1 - d0) * i) / steps));
        await sleep(16);
      }
      await send('touchEnd', []);
      await sleep(120);
    },
  };
}

const center = (r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

async function hudRects(page) {
  return page.evaluate(() => {
    const r = (el) => {
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    };
    return {
      discs: [...document.querySelectorAll('.dn-bar .dn-btn .disc')].map(r),
      btns: [...document.querySelectorAll('.dn-bar .dn-btn')].map(r),
      bar: r(document.querySelector('.dn-bar')),
      energy: r(document.querySelector('.dn-top')),
      flag: r(document.querySelector('.rl-flag')),
      vw: innerWidth,
      vh: innerHeight,
    };
  });
}

function checkLayout(h, label) {
  const small = h.discs.filter((d) => d.width < 43.5 || d.height < 43.5);
  check(small.length === 0, `${label}: all action discs >= 44 px (smallest ${Math.min(...h.discs.map((d) => d.width)).toFixed(0)} px)`);
  const outside = [...h.btns, h.flag, h.energy].filter((b) => b.x < 0 || b.y < 0 || b.x + b.width > h.vw + 0.5 || b.y + b.height > h.vh + 0.5);
  check(outside.length === 0, `${label}: HUD inside the screen`);
  let clash = false;
  for (let i = 0; i < h.btns.length; i++) for (let j = i + 1; j < h.btns.length; j++) if (overlap(h.btns[i], h.btns[j])) clash = true;
  for (const b of h.btns) if (overlap(b, h.flag) || overlap(b, h.energy)) clash = true;
  if (overlap(h.flag, h.energy)) clash = true;
  check(!clash, `${label}: bar buttons, end-run flag and energy do not overlap`);
}

/** Is the maze's on-screen box inside the area the HUD leaves free (allowing a few px)? */
async function mazeFramed(page) {
  return page.evaluate(() => {
    const { controls, sim, eco } = window.DNTD;
    const ins = eco.hud.insets();
    const m = sim.maze;
    const toScreen = (x, y) => ({
      x: innerWidth / 2 + (x - controls.center.x) / controls.cellsPerPixel,
      y: innerHeight / 2 - (y - controls.center.y) / controls.cellsPerPixel,
    });
    const a = toScreen(0, m.height);
    const b = toScreen(m.width, 0);
    return { ok: a.x >= ins.left - 2 && a.y >= ins.top - 2 && b.x <= innerWidth - ins.right + 2 && b.y <= innerHeight - ins.bottom + 2, box: [a, b], ins };
  });
}

let exitCode = 0;
try {
  // ============================== phone, portrait ==============================
  const phone = devices['iPhone 13'];
  const { page, errors } = await open({ ...phone });
  const t = await touch(page);

  const q = await page.evaluate(() => ({ profile: DNTD.quality.profile, cap: DNTD.sim.capacity, ratio: DNTD.quality.ratio, dpr: devicePixelRatio }));
  check(q.profile === 'mobile', `phone gets the mobile quality profile (${q.profile})`);
  check(q.cap < 262144, `phone unit capacity reduced (${q.cap.toLocaleString()})`);
  check(q.ratio <= 1.5 && q.dpr === 3, `render resolution capped (${q.ratio}x on a ${q.dpr}x screen)`);

  await page.screenshot({ path: outDir + 'mobile-portrait-lab.png' });
  const play = await page.evaluate(() => {
    const b = document.querySelector('.rl-play').getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  });
  await t.tap(play.x, play.y);
  await page.waitForTimeout(600);
  check((await page.evaluate(() => DNTD.run.state)) === 'running', 'tap on play starts a run');

  const h = await hudRects(page);
  checkLayout(h, 'portrait');
  const framed = await mazeFramed(page);
  check(framed.ok, `portrait: maze framed inside the HUD-free area ${JSON.stringify(framed.ins)}`);

  // Tap: send units.
  await page.evaluate(() => (DNTD.economy.energy = 5000));
  const u0 = await page.evaluate(() => DNTD.sim.activeUnits);
  const send = center(h.discs[0]);
  await t.tap(send.x, send.y);
  const u1 = await page.evaluate(() => DNTD.sim.activeUnits);
  check(u1 > u0, `tap "send units" buys units (${u0} -> ${u1})`);
  const tipAfterTap = await page.evaluate(() => document.querySelector('.dn-tip').classList.contains('show'));
  check(!tipAfterTap, 'a quick tap shows no tooltip');

  // Hold: trait tooltip, no purchase.
  const speed = center(h.discs[1]);
  const lvl0 = await page.evaluate(() => DNTD.economy.traits.speed);
  let tipShown = null;
  await t.hold(speed.x, speed.y, 700, async () => {
    tipShown = await page.evaluate(() => {
      const el = document.querySelector('.dn-tip');
      const r = el.getBoundingClientRect();
      return { show: el.classList.contains('show'), text: el.textContent, bottom: r.bottom };
    });
    await page.screenshot({ path: outDir + 'mobile-portrait-hold.png' });
  });
  const lvl1 = await page.evaluate(() => DNTD.economy.traits.speed);
  check(tipShown && tipShown.show && /Speed/i.test(tipShown.text), `press and hold a trait shows its tooltip ("${tipShown && tipShown.text.slice(0, 30)}")`);
  check(tipShown && tipShown.bottom < speed.y - 20, 'the tooltip sits above the finger');
  check(lvl1 === lvl0, 'releasing a hold does not buy the trait');
  check(!(await page.evaluate(() => document.querySelector('.dn-tip').classList.contains('show'))), 'tooltip hides when the finger lifts');
  await t.tap(speed.x, speed.y);
  check((await page.evaluate(() => DNTD.economy.traits.speed)) === lvl0 + 1, 'tap on a trait buys a level');

  // Safe zone: tap a plot to build. Plots are small on a phone, so tap slightly off-centre.
  const plot = await page.evaluate(() => DNTD.eco.debugPlotScreen(4));
  const cells0 = await page.evaluate(() => DNTD.economy.cells.filter(Boolean).length);
  await t.tap(plot.x + 6, plot.y + 5);
  const cells1 = await page.evaluate(() => DNTD.economy.cells.filter(Boolean).length);
  check(cells1 === cells0 + 1, `tap on an empty plot builds a generator (${cells0} -> ${cells1})`);

  // Pan: one-finger drag moves the camera, builds nothing, page does not scroll.
  const cam0 = await page.evaluate(() => ({ x: DNTD.controls.center.x, y: DNTD.controls.center.y, cpp: DNTD.controls.cellsPerPixel }));
  const p2 = await page.evaluate(() => DNTD.eco.debugPlotScreen(0));
  await t.drag(p2.x, p2.y, p2.x + 120, p2.y + 60);
  const cam1 = await page.evaluate(() => ({ x: DNTD.controls.center.x, y: DNTD.controls.center.y, cpp: DNTD.controls.cellsPerPixel }));
  check(Math.abs(cam1.x - cam0.x) > 10, `one-finger drag pans (${(cam1.x - cam0.x).toFixed(1)} cells)`);
  check((await page.evaluate(() => DNTD.economy.cells.filter(Boolean).length)) === cells1, 'a drag that starts on a plot builds nothing');

  // Pinch zoom in.
  await t.pinch(200, 420, 80, 240);
  const cam2 = await page.evaluate(() => DNTD.controls.cellsPerPixel);
  check(cam2 < cam1.cpp * 0.5, `two-finger pinch zooms in (${cam1.cpp.toFixed(3)} -> ${cam2.toFixed(3)} cells/px)`);
  check((await page.evaluate(() => DNTD.economy.cells.filter(Boolean).length)) === cells1, 'a pinch builds nothing');
  await page.screenshot({ path: outDir + 'mobile-portrait-zoomed.png' });

  // Double tap on the maze refits.
  await t.tap(300, 300);
  await sleep(40);
  await t.tap(300, 300);
  await page.waitForTimeout(600);
  const cam3 = await page.evaluate(() => DNTD.controls.cellsPerPixel);
  check(Math.abs(cam3 - cam0.cpp) / cam0.cpp < 0.05, `double tap refits (${cam3.toFixed(3)} vs fit ${cam0.cpp.toFixed(3)})`);

  const pageState = await page.evaluate(() => ({ sx: scrollX, sy: scrollY, scale: visualViewport ? visualViewport.scale : 1 }));
  check(pageState.sx === 0 && pageState.sy === 0 && pageState.scale === 1, `page never scrolled or zoomed (${JSON.stringify(pageState)})`);
  await page.screenshot({ path: outDir + 'mobile-portrait-run.png' });

  // ============================== rotate to landscape ==============================
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(700);
  const hl = await hudRects(page);
  check(hl.bar.height > hl.bar.width, 'landscape: action bar becomes a column');
  checkLayout(hl, 'landscape');
  const framedL = await mazeFramed(page);
  check(framedL.ok, `landscape: maze reframed inside the HUD-free area ${JSON.stringify(framedL.ins)}`);
  await page.screenshot({ path: outDir + 'mobile-landscape-run.png' });

  // Small Android phone, portrait: everything still fits.
  await page.setViewportSize({ width: 360, height: 740 });
  await page.waitForTimeout(500);
  checkLayout(await hudRects(page), '360 px portrait');

  // End of run screen fits a landscape phone.
  await page.setViewportSize({ width: 844, height: 390 });
  await page.evaluate(() => DNTD.run.end('quit'));
  await page.waitForTimeout(900);
  const sum = await page.evaluate(() => {
    const els = [...document.querySelectorAll('.rl-summary .rl-big, .rl-summary .rl-actions .rl-btn')];
    return els.map((e) => e.getBoundingClientRect()).every((r) => r.top >= 0 && r.bottom <= innerHeight);
  });
  check(sum, 'landscape: end-of-run screen fits the height');
  await page.screenshot({ path: outDir + 'mobile-landscape-summary.png' });

  check(errors.length === 0, `no page errors on the phone${errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''}`);
  await page.context().close();

  // ============================== desktop ==============================
  const d = await open({ viewport: { width: 1280, height: 800 } });
  const dq = await d.page.evaluate(() => ({ profile: DNTD.quality.profile, cap: DNTD.sim.capacity }));
  check(dq.profile === 'high' && dq.cap === 262144, `desktop keeps full quality (${dq.profile}, ${dq.cap.toLocaleString()} units)`);
  await d.page.keyboard.press('Enter');
  await d.page.waitForTimeout(500);
  check((await d.page.evaluate(() => DNTD.run.state)) === 'running', 'desktop: Enter starts a run');
  const v0 = await d.page.evaluate(() => DNTD.views.mode);
  await d.page.keyboard.press('v');
  const v1 = await d.page.evaluate(() => DNTD.views.mode);
  await d.page.keyboard.press('v');
  check(v0 !== v1, `desktop: V toggles the view (${v0} -> ${v1})`);
  const dh = await hudRects(d.page);
  const sp = center(dh.btns[1]);
  await d.page.mouse.move(sp.x, sp.y);
  await d.page.mouse.move(sp.x + 2, sp.y + 1);
  await d.page.waitForTimeout(200);
  check(await d.page.evaluate(() => document.querySelector('.dn-tip').classList.contains('show')), 'desktop: hover still shows the tooltip');
  check(d.errors.length === 0, `no page errors on desktop${d.errors.length ? ': ' + d.errors.slice(0, 3).join(' | ') : ''}`);
  await d.ctx.close();
} catch (err) {
  console.error(err);
  failures.push(String(err));
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll mobile checks passed');
exitCode = failures.length ? 1 : 0;
await browser.close();
server.close();
process.exit(exitCode);
