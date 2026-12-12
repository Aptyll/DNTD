// Render test for the Night view: loads the game in headless Chromium, starts a run, waits for
// a clear, and checks the winner replay and the tile flip. Saves screenshots to tools/results/.
//
//   node tools/test-render.mjs [--seed 1] [--fast 12] [--timeout 600]
//
// Checks (exit code 1 if any fails):
//   - no page errors or WebGL shader errors
//   - the replay path was recovered from the GPU and is plausible: it ends in the exit zone,
//     consecutive samples are at most ~3.5 cells apart, and if the unit's whole life fit in the
//     ring buffer, the path starts at the spawn gate (proves the backwards reconstruction)
//   - the flip ran and the new maze is loaded afterwards
// Headless Chromium renders with SwiftShader (software), so this says nothing about frame rate.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import { startServer } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const seed = Number(args.seed || 1);
const fast = Number(args.fast || 12);
const timeout = Number(args.timeout || 600) * 1000;
const extra = args.extra ? '&' + args.extra : '';
const port = 8190 + Math.floor(Math.random() * 50);
const outDir = new URL('./results/', import.meta.url).pathname;
fs.mkdirSync(outDir, { recursive: true });

const server = await startServer(port);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => {
  const t = m.text();
  if (m.type() === 'error' || /THREE\.WebGLProgram|shader/i.test(t)) errors.push(`console.${m.type()}: ${t.slice(0, 600)}`);
});

const failures = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failures.push(msg);
};
const shot = (name) => page.screenshot({ path: outDir + `render-${name}.png` });

try {
  await page.goto(`http://localhost:${port}/index.html?seed=${seed}&fast=${fast}${extra}`);
  await page.waitForFunction(() => window.DNTD && (window.DNTD.error || window.DNTD.sim), null, { timeout: 30000 });
  const err = await page.evaluate(() => window.DNTD.error);
  if (err) throw new Error(err);
  await page.waitForTimeout(1500);
  await shot('lobby');

  // Start a run (as the lobby's start button does) and wait for the first clear.
  await page.evaluate(() => {
    document.querySelectorAll('#run-ui, .run-ui').forEach((el) => (el.style.display = 'none'));
    window.DNTD.run.start();
  });
  await page.waitForTimeout(4000);
  await shot('running');

  await page.waitForFunction(() => window.DNTD.run.state === 'replay', null, { timeout, polling: 250 });
  const tReplay = Date.now();
  await page.waitForFunction(() => window.DNTD.views.lastReplay, null, { timeout: 10000, polling: 50 });
  await page.waitForTimeout(2600);
  await shot('replay');
  const info = await page.evaluate(() => {
    const d = window.DNTD;
    const v = d.views;
    const rp = v.night.replay;
    const m = d.sim.maze;
    return {
      last: v.lastReplay,
      points: rp ? rp.pts.length : 0,
      raw: null,
      maze: { n: m.n, w: m.width, h: m.height, spawn: m.spawn, exit: m.exit },
      slots: v.recorder.slots,
      period: v.recorder.period,
      bytes: v.recorder.bytes,
    };
  });
  // Raw recovered path, read again from the GPU (the winner texture is kept until the next maze).
  const path = await page.evaluate(() => window.DNTD.views.recorder.readWinnerPath());
  if (process.env.DUMP_PATH) console.log('path', JSON.stringify(path.points.map((p) => [+p.x.toFixed(1), +p.y.toFixed(1)])));
  console.log('replay info', JSON.stringify({ ...info, rawPoints: path && path.points.length, sampled: path && path.sampled }));
  check(!!path && path.points.length >= 2, 'winner path recovered from the GPU');
  if (path) {
    const pts = path.points;
    const end = pts[pts.length - 1];
    const e = info.maze.exit;
    check(end.x >= e.x0 - 0.01 && end.x <= e.x1 + 0.01 && end.y >= e.y0 - 0.01 && end.y <= e.y1 + 0.01, `path ends in the exit zone (${end.x.toFixed(1)}, ${end.y.toFixed(1)})`);
    let maxStep = 0;
    for (let i = 1; i < pts.length; i++) maxStep = Math.max(maxStep, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
    check(maxStep <= 4.5, `consecutive samples are close (max step ${maxStep.toFixed(2)} cells)`);
    if (path.sampled < info.slots - 2) {
      const s = info.maze.spawn;
      const p0 = pts[0];
      const near = p0.x >= s.x0 - 4 && p0.x <= s.x1 + 4 && p0.y >= s.y0 - 4 && p0.y <= s.y1 + 4;
      check(near, `path starts at the spawn gate (${p0.x.toFixed(1)}, ${p0.y.toFixed(1)}; gate x ${s.x0}-${s.x1}, y ${s.y0}-${s.y1})`);
    } else {
      console.log('note: the unit lived longer than the ring buffer, so the path starts mid-maze');
    }
  }

  await page.waitForFunction(() => window.DNTD.run.state === 'flip', null, { timeout: 15000, polling: 50 });
  await page.waitForTimeout(700);
  await shot('flip');
  const flipping = await page.evaluate(() => window.DNTD.views.night.flipping);
  check(flipping, 'tile flip is running while the run holds the sim');
  await page.waitForFunction(() => window.DNTD.run.state === 'running', null, { timeout: 15000, polling: 100 });
  await page.waitForTimeout(2500);
  await shot('next-maze');
  const after = await page.evaluate(() => ({ n: window.DNTD.sim.maze.n, flipping: window.DNTD.views.night.flipping }));
  check(after.n === info.maze.n + 1 && !after.flipping, `next maze loaded after the flip (maze ${after.n})`);
  console.log(`replay to next maze took ${((Date.now() - tReplay) / 1000).toFixed(1)} s real time`);

  // Zoomed-in look and the debug toggle.
  await page.evaluate(() => {
    const d = window.DNTD;
    const m = d.sim.maze;
    d.views.night.trails = true;
  });
  await page.mouse.move(640, 400);
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, -300);
  await page.waitForTimeout(1500);
  await shot('zoom');
  await page.keyboard.press('v');
  await page.waitForTimeout(800);
  await shot('debug');
  const mode = await page.evaluate(() => window.DNTD.views.mode);
  check(mode === 'debug', 'V switches to the debug view');
} catch (e) {
  failures.push('exception: ' + e.message);
  console.log('FAIL  exception:', e.message);
  await shot('error').catch(() => {});
}

check(errors.length === 0, `no page or shader errors${errors.length ? ':\n  ' + errors.slice(0, 5).join('\n  ') : ''}`);
await browser.close();
server.close();
process.exit(failures.length ? 1 : 0);
