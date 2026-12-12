// Learning test: does evolution make the swarm better at reaching the exit, compared with
// the same swarm without breeding? Runs the real game page in headless Chromium.
//
//   node tools/learning-test.mjs [--seconds 240] [--seeds 1,2,3] [--conditions a,b,c,d] [--parallel 3] [--extra "scent=24"]
//
// Requires Playwright with a Chromium build (pre-installed in Claude's cloud sessions;
// elsewhere: `npm i -g playwright && npx playwright install chromium`).
// Headless Chromium renders WebGL in software (SwiftShader), so this measures learning in
// simulated seconds, not frame rate. Results print as a table and are saved as JSON.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import { startServer } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const seconds = Number(args.seconds || 240);
const seeds = (args.seeds || '1,2,3').split(',').map(Number);
const extra = args.extra ? '&' + args.extra : '';
const parallel = Number(args.parallel || 3);
const CONDITIONS = {
  a: { name: 'instincts + evolution', q: 'genome=instincts&evolve=1&architect=off' },
  b: { name: 'instincts, no evolution', q: 'genome=instincts&evolve=0&architect=off' },
  c: { name: 'random + evolution', q: 'genome=random&evolve=1&architect=off' },
  d: { name: 'random, no evolution', q: 'genome=random&evolve=0&architect=off' },
  // The Architect (maze-side AI) against an evolving swarm; see docs/ENEMY.md.
  e: { name: 'evolution vs learning architect', q: 'genome=instincts&evolve=1&architect=learn' },
  f: { name: 'evolution vs greedy architect', q: 'genome=instincts&evolve=1&architect=heat' },
  g: { name: 'evolution vs random architect', q: 'genome=instincts&evolve=1&architect=random' },
};
const conds = (args.conditions || 'a,b,c,d').split(',');
const ticksPerSecond = 30;
const port = 8130 + Math.floor(Math.random() * 50);

const server = await startServer(port);
const jobs = [];
for (const c of conds) for (const seed of seeds) jobs.push({ c, seed });

async function run({ c, seed }) {
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = `http://localhost:${port}/index.html?${CONDITIONS[c].q}&seed=${seed}&fast=10&advance=0${extra}`;
  await page.goto(url);
  const target = seconds * ticksPerSecond;
  await page.waitForFunction((t) => window.DNTD && (window.DNTD.error || window.DNTD.sim.tick >= t), target, { timeout: 0, polling: 1000 });
  const result = await page.evaluate(() => {
    const d = window.DNTD;
    if (d.error) return { error: d.error };
    const b = d.architect && d.architect.brain;
    const builds = b && b.structures ? b.structures.filter((s) => s.owner === 'architect') : [];
    return {
      rounds: d.state.rounds,
      wins: d.state.wins,
      meanGenome: d.evolution.meanGenome(),
      architect: d.state.architect,
      architectBuilds: builds.map((s) => ({ action: s.action, level: s.level, value: s.value, alive: s.alive })),
      architectWeights: b ? Object.fromEntries(Object.entries(b.models).map(([k, m]) => [k, Array.from(m.w)])) : null,
    };
  });
  await browser.close();
  return { c, seed, url, errors, ...result };
}

const results = [];
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const job = jobs[next++];
    const t0 = Date.now();
    const r = await run(job);
    results.push(r);
    console.error(`done ${CONDITIONS[job.c].name} seed ${job.seed} in ${((Date.now() - t0) / 1000).toFixed(0)} s${r.errors.length ? ' ERRORS ' + r.errors.join('; ') : ''}`);
  }
}
await Promise.all(Array.from({ length: parallel }, worker));
server.close();

// Summaries
const span = (rounds, from, to) => {
  const rs = rounds.filter((r) => r.tick / ticksPerSecond >= from && r.tick / ticksPerSecond < to);
  const mean = rs.reduce((s, r) => s + r.mean, 0) / Math.max(1, rs.length);
  const exits = rs.reduce((s, r) => s + (r.exits || 0), 0);
  return { mean, exitsPerMin: (exits / Math.max(1e-9, to - from)) * 60 };
};
const fmt = (x, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : '-');
const lines = [];
lines.push(`Learning test: ${seconds} s of sim time per run, 16,384 units, seeds ${seeds.join(',')}${extra ? ', ' + extra.slice(1) : ''}`);
lines.push('');
lines.push('| condition | seed | first clear (s) | mean progress 0-30 s | mean progress last 60 s | exits/min last 60 s | architect builds (S/P/M) | turret kills/min last 60 s |');
lines.push('|---|---|---|---|---|---|---|---|');
const late = [Math.max(30, seconds - 60), seconds];
for (const c of conds) {
  for (const r of results.filter((x) => x.c === c).sort((a, b) => a.seed - b.seed)) {
    if (r.error) {
      lines.push(`| ${CONDITIONS[c].name} | ${r.seed} | error: ${r.error} | | | | | |`);
      continue;
    }
    const first = r.wins.length ? r.wins[0].seconds : NaN;
    const e = span(r.rounds, 0, 30);
    const l = span(r.rounds, late[0], late[1]);
    const ab = r.architectBuilds || [];
    const lateCycles = (r.architect || []).filter((x) => x.tick / ticksPerSecond >= late[0]);
    const kpm = lateCycles.length ? (lateCycles.reduce((s, x) => s + x.kills, 0) / (late[1] - late[0])) * 60 : NaN;
    const buildStr = ab.length ? `${ab.length} (${['sentinel', 'pulse', 'wall'].map((k) => ab.filter((x) => x.action === k).length).join('/')})` : '-';
    lines.push(`| ${CONDITIONS[c].name} | ${r.seed} | ${Number.isFinite(first) ? first.toFixed(0) : 'none'} | ${fmt(e.mean)} | ${fmt(l.mean)} | ${fmt(l.exitsPerMin, 1)} | ${buildStr} | ${fmt(kpm, 0)} |`);
  }
}
console.log(lines.join('\n'));
fs.mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
const file = new URL(`./results/learning-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url);
fs.writeFileSync(file, JSON.stringify({ seconds, seeds, extra, results }, null, 1));
console.error('saved', file.pathname);
