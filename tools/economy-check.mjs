// Economy smoke test and income measurement in headless Chromium (software WebGL).
//   node tools/economy-check.mjs [--seconds 120] [--seed 1] [--extra "maze=3"] [--shots out-dir]
// Builds a generator by clicking its plot, buys a trait and units through the HUD, runs the sim
// fast, then reports where the energy came from. Screenshots go to --shots (default tools/results).

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const seconds = Number(args.seconds || 120);
const seed = Number(args.seed || 1);
const extra = args.extra ? '&' + args.extra : '';
const shots = args.shots || 'tools/results';
fs.mkdirSync(shots, { recursive: true });
const port = 8190 + Math.floor(Math.random() * 50);
const server = await startServer(port);

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await page.goto(`http://localhost:${port}/index.html?seed=${seed}&fast=6${extra}`);
await page.waitForFunction(() => window.DNTD && (window.DNTD.error || (window.DNTD.sim && window.DNTD.sim.tick > 30)), null, { timeout: 60000 });

// With the run loop installed the page opens in the lab: start a run.
await page.evaluate(() => window.DNTD.run && window.DNTD.run.start());
await page.waitForTimeout(300);
// Click plot 4 (centre) to build a generator, at its on-screen position.
const pos = await page.evaluate(() => window.DNTD.eco.debugPlotScreen(4));
await page.mouse.move(pos.x, pos.y);
await page.waitForTimeout(150);
await page.screenshot({ path: path.join(shots, 'economy-hover.png') });
await page.mouse.down();
await page.mouse.up();
const afterBuild = await page.evaluate(() => window.DNTD.economy.snapshot());
console.log('after click on plot 4:', JSON.stringify(afterBuild.cells.map((c) => c && c.level)), 'energy', afterBuild.energy.toFixed(0));

const t0 = await page.evaluate(() => window.DNTD.sim.tick);
const target = t0 + seconds * 30;
const samples = [];
while (true) {
  const s = await page.evaluate(() => ({ tick: window.DNTD.sim.tick, maze: window.DNTD.sim.maze.n, e: window.DNTD.economy.snapshot(), units: window.DNTD.sim.activeUnits }));
  samples.push(s);
  if (s.tick >= target) break;
  // Spend like a simple player: units first, then a generator upgrade, then Jaws.
  await page.evaluate(() => {
    const d = window.DNTD;
    const eco = d.economy;
    if (eco.energy > eco.unitsCost() * 2) document.querySelector('.dn-btn.big').click();
    if (eco.upgradeCost(4) && eco.energy > eco.upgradeCost(4) * 1.5) eco.upgrade(4);
    const jaws = [...document.querySelectorAll('.dn-bar .dn-btn')][3];
    if (eco.traitCost('jaws') && eco.energy > eco.traitCost('jaws') * 1.5) jaws.click();
  });
  await page.waitForTimeout(2000);
}
await page.screenshot({ path: path.join(shots, 'economy-run.png') });
const last = samples[samples.length - 1];
const simSec = (last.tick - t0) / 30;
const earned = last.e.stats.earned;
console.log(`\n${simSec.toFixed(0)} sim s, maze ${last.maze}, units ${last.units}`);
console.log('earned:', JSON.stringify(earned), 'spent', last.e.stats.spent.toFixed(0), 'energy', last.e.energy.toFixed(0));
console.log('walls dug', last.e.stats.wallsDug, 'turrets killed', last.e.stats.turretsKilled, 'traits', JSON.stringify(last.e.traits));
console.log('digging per sim minute', ((earned.digging / simSec) * 60).toFixed(0), ' generators per sim minute', ((earned.generators / simSec) * 60).toFixed(0));
console.log('errors:', errors.length ? errors : 'none');
await browser.close();
server.close();
process.exit(errors.length ? 1 : 0);
