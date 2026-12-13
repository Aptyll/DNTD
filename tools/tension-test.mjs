// Tension test: is a run a tug of war or a steady march? Plays the real game page in headless
// Chromium with mazes advancing on each clear (run loop off, so no lab or replay pauses) and
// measures, per maze:
//   - clear time
//   - push-backs: the swarm's front (progress at the position of the leading 0.5% of live units,
//     sampled every 2 s) falls at least PUSH below its recent peak after reaching MIN_PEAK
//   - near misses: push-backs from a peak of at least NEAR
//   - front reversals: direction changes of the front larger than 0.1 (a zigzag count)
//   - Architect alarms and maze events (when those systems exist)
//
//   node tools/tension-test.mjs [--seconds 300] [--seeds 4,5,6] [--parallel 3] [--extra "architect=off"] [--label base]
//
// Headless Chromium renders WebGL in software, so this measures in simulated seconds.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import { startServer } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const seconds = Number(args.seconds || 300);
const seeds = (args.seeds || '4,5,6').split(',').map(Number);
const extra = args.extra ? '&' + args.extra : '';
const parallel = Number(args.parallel || 3);
const label = args.label || 'run';
const TPS = 30;
const PUSH = 0.15;
const MIN_PEAK = 0.35;
const NEAR = 0.8;
const port = 8180 + Math.floor(Math.random() * 50);

const server = await startServer(port);

async function run(seed) {
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = `http://localhost:${port}/index.html?genome=instincts&evolve=1&seed=${seed}&fast=10&advance=${args.advance ?? 1}&run=0${extra}`;
  await page.goto(url);
  // Every breeding round (2 s) record the swarm's front: the progress (static map) at the current
  // position of the leading 0.5% of live units. Unlike the best progress of units that died, this
  // falls when the leaders are killed and rises when a crowd advances.
  await page.waitForFunction(() => window.DNTD && window.DNTD.sim);
  await page.evaluate(() => {
    const { sim } = window.DNTD;
    window.__front = [];
    sim.on('breed', () => {
      const m = sim.maze;
      const S = sim.unitSide;
      const rows = Math.ceil(sim.activeUnits / S);
      const A = new Float32Array(S * rows * 4);
      const B = new Float32Array(S * rows * 4);
      const r = sim.renderer;
      r.readRenderTargetPixels(sim.units.read, 0, 0, S, rows, A, undefined, 0);
      r.readRenderTargetPixels(sim.units.read, 0, 0, S, rows, B, undefined, 1);
      const ps = [];
      for (let i = 0; i < sim.activeUnits; i++) {
        if (B[i * 4 + 1] <= 0) continue;
        const x = Math.floor(A[i * 4]);
        const y = Math.floor(A[i * 4 + 1]);
        ps.push(m.progress[y * m.width + x] || 0);
      }
      ps.sort((a, b) => b - a);
      const at = (f) => ps[Math.min(ps.length - 1, Math.floor(f * ps.length))] || 0;
      window.__front.push({ tick: sim.tick, maze: m.n, f: at(0.005), lead: at(0.0005) });
    });
  });
  await page.waitForFunction((t) => window.DNTD && (window.DNTD.error || window.DNTD.sim.tick >= t), seconds * TPS, { timeout: 0, polling: 1000 });
  const result = await page.evaluate(() => {
    const d = window.DNTD;
    if (d.error) return { error: d.error };
    return {
      rounds: d.state.rounds,
      wins: d.state.wins,
      events: d.state.events || [],
      front: window.__front,
      architect: d.state.architect.map((a) => ({ tick: a.tick, maze: a.maze, turrets: a.turrets, walls: a.walls, orders: a.orders, front: a.front, pace: a.pace, mercy: a.mercy, budget: a.budget, kills: a.kills })),
    };
  });
  await browser.close();
  return { seed, url, errors, ...result };
}

function analyse(r) {
  const mazes = [];
  const byMaze = new Map();
  for (const x of r.front) {
    if (!byMaze.has(x.maze)) byMaze.set(x.maze, []);
    byMaze.get(x.maze).push(x);
  }
  for (const [n, rounds] of byMaze) {
    let f = 0;
    let peak = 0;
    let push = 0;
    let near = 0;
    let rev = 0;
    let dir = 0;
    let pivot = 0;
    for (const x of rounds) {
      f = x.f;
      if (f > peak) peak = f;
      if (peak >= MIN_PEAK && peak - f >= PUSH) {
        push++;
        if (peak >= NEAR) near++;
        peak = f;
      }
      const d = f - pivot;
      if (dir >= 0 && d < -0.1) { if (dir > 0) rev++; dir = -1; pivot = f; }
      else if (dir <= 0 && d > 0.1) { if (dir < 0) rev++; dir = 1; pivot = f; }
      else if ((dir > 0 && f > pivot) || (dir < 0 && f < pivot)) pivot = f;
    }
    const win = r.wins.find((w) => w.maze === n);
    const ev = r.events.filter((e) => e.maze === n);
    const count = (k) => ev.filter((e) => e.kind === k).length;
    mazes.push({ maze: n, clear: win ? win.seconds : null, push, near, rev, alarms: count('alarm'), quakes: count('quake'), blooms: count('bloom') });
  }
  return mazes;
}

const results = [];
let next = 0;
async function worker() {
  while (next < seeds.length) {
    const seed = seeds[next++];
    const t0 = Date.now();
    const r = await run(seed);
    r.mazes = r.error ? [] : analyse(r);
    results.push(r);
    console.error(`done seed ${seed} in ${((Date.now() - t0) / 1000).toFixed(0)} s${r.errors.length ? ' ERRORS ' + r.errors.join('; ') : ''}`);
  }
}
await Promise.all(Array.from({ length: parallel }, worker));
server.close();

const lines = [];
lines.push(`Tension test "${label}": ${seconds} s per run, seeds ${seeds.join(',')}${extra ? ', ' + extra.slice(1) : ''}`);
lines.push('');
lines.push('| seed | maze | clear (s) | push-backs | near misses | front reversals | alarms | quakes | blooms |');
lines.push('|---|---|---|---|---|---|---|---|---|');
const all = [];
for (const r of results.sort((a, b) => a.seed - b.seed)) {
  if (r.error) { lines.push(`| ${r.seed} | error: ${r.error} |`); continue; }
  for (const m of r.mazes) {
    all.push(m);
    lines.push(`| ${r.seed} | ${m.maze} | ${m.clear == null ? 'none' : m.clear.toFixed(0)} | ${m.push} | ${m.near} | ${m.rev} | ${m.alarms} | ${m.quakes} | ${m.blooms} |`);
  }
}
const cleared = all.filter((m) => m.clear != null);
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);
const sd = (xs) => Math.sqrt(mean(xs.map((x) => (x - mean(xs)) ** 2)));
const perMin = (k) => all.reduce((s, m) => s + m[k], 0) / ((seconds * results.length) / 60);
lines.push('');
lines.push(`Mazes cleared per run: ${(cleared.length / Math.max(1, results.length)).toFixed(2)}. Clear time mean ${mean(cleared.map((m) => m.clear)).toFixed(0)} s, sd ${sd(cleared.map((m) => m.clear)).toFixed(0)} s.`);
lines.push(`Per minute of play: push-backs ${perMin('push').toFixed(2)}, near misses ${perMin('near').toFixed(2)}, front reversals ${perMin('rev').toFixed(2)}, alarms ${perMin('alarms').toFixed(2)}.`);
console.log(lines.join('\n'));
fs.mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
const file = new URL(`./results/tension-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url);
fs.writeFileSync(file, JSON.stringify({ seconds, seeds, extra, label, results }, null, 1));
console.error('saved', file.pathname);
