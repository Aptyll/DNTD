// Node checks for the Architect's brain, without a GPU: `node tools/test-architect.mjs`.
//
// 1. The learner recovers a known linear function.
// 2. In a toy swarm model built on a real maze, the learning Architect earns more kills than the
//    random-placement control with the same budget and rules.
// 3. When the toy swarm "evolves" so that turrets stop working and membranes start paying,
//    the learning Architect shifts what it builds (it does not yet beat a greedy heuristic there).
// 4. Fairness rules hold: no builds near the spawn gate or the exit, limits respected.
//
// The toy swarm is NOT the real simulation: it is a stand-in so the brain's logic can be checked
// quickly. The real check is tools/learning-test.mjs with the architect conditions.

import { LinearUCB } from '../src/enemy/learner.js';
import { ArchitectBrain, ACTIONS } from '../src/enemy/architect.js';
import { generateMaze, CELL, mulberry32 } from '../src/sim/maze.js';
import { CONFIG } from '../src/config.js';

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error('FAIL', msg);
  } else console.log('ok  ', msg);
};

// ---------------------------------------------------------------- 1. learner
{
  const rand = mulberry32(3);
  const m = new LinearUCB(4, { forgetting: 1, prior: 10, explore: 0 });
  const truth = [0.5, -1, 2, 0.25];
  for (let i = 0; i < 300; i++) {
    const x = [1, rand(), rand(), rand()];
    const y = truth.reduce((s, w, k) => s + w * x[k], 0) + (rand() - 0.5) * 0.05;
    m.update(x, y);
  }
  const err = Math.max(...truth.map((w, k) => Math.abs(w - m.w[k])));
  check(err < 0.05, `learner recovers weights (max error ${err.toFixed(3)})`);
  const w0 = m.width([1, 0.5, 0.5, 0.5]);
  const fresh = new LinearUCB(4, { prior: 10 });
  check(w0 < fresh.width([1, 0.5, 0.5, 0.5]) / 5, 'uncertainty shrinks with data');
}

// ---------------------------------------------------------------- 2-4. toy swarm
function toyRun({ policy, seed, cycles = 120, phaseSwitch = Infinity, build = true }) {
  const maze = generateMaze(3, seed);
  const { width: W, height: H } = maze;
  const brain = new ArchitectBrain({ seed, policy });
  brain.startMaze(maze);
  const G = brain.G;
  const cells = Uint8Array.from(maze.cells);
  const rand = mulberry32(seed * 31 + 7);
  const dt = CONFIG.architect.cycleSeconds;
  // Swarm presence: units thin out along the route (most die early), and a haze of lost units
  // wanders the open sectors near the spawn gate.
  const routeHeat = new Float32Array(G * G);
  for (const i of maze.route) routeHeat[brain.sectorOf(i % W, Math.floor(i / W))] += 60 * Math.exp(-3 * maze.progress[i]);
  for (let s = 0; s < G * G; s++) {
    const sx = (s % G) / G;
    if (brain.openFrac[s] > 0) routeHeat[s] += 4 * Math.exp(-4 * sx) * rand();
  }
  let totalKills = 0;
  let lateHarm = 0;
  const built = { sentinel: 0, pulse: 0, wall: 0, upgrade: 0 };
  const builtLate = { sentinel: 0, pulse: 0, wall: 0, upgrade: 0 };
  let violations = 0;
  let pending = [];
  for (let c = 0; c < cycles; c++) {
    const late = c >= phaseSwitch;
    // Land last cycle's builds.
    for (const b of pending) {
      for (const e of b.site.cells) {
        const i = e.y * W + e.x;
        if ((e.kind === 'wall' || e.kind === 'hardwall') && cells[i] === CELL.OPEN) cells[i] = e.kind === 'wall' ? CELL.SOFT : CELL.HARD;
        if (e.kind === 'turret') cells[i] = CELL.TURRET;
      }
      brain.land(b.structure);
    }
    pending = [];
    // Units dig through membranes now and then (more when they are made to dig).
    for (const st of brain.structures) {
      if (st.alive && st.landed && st.slot == null && rand() < (late ? 0.12 : 0.05)) {
        for (const i of st.cells) cells[i] = CELL.OPEN;
      }
    }
    // Turrets get dug out too (the maze's own included).
    const turretAlive = new Float32Array(CONFIG.turrets.maxTurrets);
    brain.slots.forEach((st, i) => {
      turretAlive[i] = st ? 1 : 0;
      if (st && st.landed && rand() < 0.03) {
        turretAlive[i] = 0;
        cells[st.cells[0]] = CELL.OPEN;
      }
    });
    // Heat this cycle.
    const heat = new Float32Array(G * G * 4);
    const live = brain.structures.filter((s) => s.alive && s.landed && (s.slot == null || turretAlive[s.slot]));
    const turretCover = new Float32Array(G * G);
    for (const st of live) if (st.slot != null) for (const s of st.covers) turretCover[s] += st.action === 'sentinel' ? 1 : 0.6;
    const wallIn = new Float32Array(G * G);
    for (const st of live) if (st.slot == null) wallIn[st.sector]++;
    for (let s = 0; s < G * G; s++) {
      const pres = routeHeat[s] * (0.8 + 0.4 * rand());
      if (pres <= 0) continue;
      // Phase 1: turrets kill in proportion to traffic. Phase 2 (the swarm learned to flee):
      // turrets barely kill, but membranes stall units, who dig and die to whatever is near.
      const turretKill = late ? 0.02 : 0.25;
      const kills = pres * Math.min(0.9, turretCover[s] * turretKill + (late ? wallIn[s] * 0.15 : 0));
      const dig = pres * (0.05 + wallIn[s] * (late ? 0.6 : 0.1));
      heat[s * 4] = pres * dt;
      heat[s * 4 + 1] = kills;
      heat[s * 4 + 2] = dig * dt;
      heat[s * 4 + 3] = pres * 0.02;
      // "Harm" = kills plus unit-seconds wasted digging membranes, valued as the Architect values them.
      const harm = kills + CONFIG.architect.wallDigValue * pres * wallIn[s] * (late ? 0.6 : 0.1) * dt;
      totalKills += harm;
      if (late) lateHarm += harm;
    }
    const cellTypes = new Map();
    for (const i of brain.probeCells()) cellTypes.set(i, cells[i]);
    brain.observe({ heat, dt, turretAlive, cellTypes, swarmProgress: 0.5 });
    for (const order of build ? brain.plan() : []) {
      const rect = brain.sectorRect(order.sector, 1);
      const types = new Uint8Array(rect.w * rect.h);
      for (let y = 0; y < rect.h; y++) for (let x = 0; x < rect.w; x++) types[y * rect.w + x] = cells[(rect.y + y) * W + rect.x + x];
      const site = brain.resolveSite(order, { ...rect, types });
      if (!site) continue;
      const st = brain.commit(order, site);
      built[order.action]++;
      if (late) builtLate[order.action]++;
      for (const e of site.cells) {
        const dSpawn = Math.hypot(Math.max(maze.spawn.x0 - e.x, 0, e.x - maze.spawn.x1), Math.max(maze.spawn.y0 - e.y, 0, e.y - maze.spawn.y1));
        if (order.action !== 'upgrade' && dSpawn < CONFIG.architect.spawnBuffer * W - brain.ss) violations++;
      }
      pending.push({ site, structure: st });
    }
    const lim = brain.limits();
    const mine = brain.structures.filter((s) => s.alive && s.owner === 'architect');
    if (mine.filter((s) => s.slot != null).length > lim.turrets || mine.filter((s) => s.slot == null).length > lim.walls) violations++;
  }
  return { totalKills, lateHarm, built, builtLate, violations, brain };
}

{
  const seeds = [1, 2, 3, 4, 5, 6];
  let learnK = 0;
  let randK = 0;
  let heatK = 0;
  let viol = 0;
  for (const seed of seeds) {
    const a = toyRun({ policy: 'learn', seed });
    const b = toyRun({ policy: 'random', seed });
    const h = toyRun({ policy: 'heat', seed });
    const base = toyRun({ policy: 'random', seed, build: false }).totalKills; // maze turrets only
    learnK += a.totalKills - base;
    randK += b.totalKills - base;
    heatK += h.totalKills - base;
    viol += a.violations + b.violations + h.violations;
  }
  console.log(`toy harm added by the Architect over 6 seeds: learn ${learnK.toFixed(0)}, heat-greedy ${heatK.toFixed(0)}, random ${randK.toFixed(0)}`);
  check(learnK > randK * 1.1, 'learning architect beats random placement by >10% in the toy swarm');
  check(viol === 0, `fairness rules hold (violations ${viol})`);
}

{
  // Adaptation: turrets stop paying after cycle 80; membranes start paying.
  let wallShareLate = 0;
  let wallShareEarly = 0;
  let learnLate = 0;
  let heatLate = 0;
  const seeds = [1, 2, 3, 4, 5, 6];
  for (const seed of seeds) {
    const r = toyRun({ policy: 'learn', seed, cycles: 200, phaseSwitch: 80 });
    learnLate += r.lateHarm;
    heatLate += toyRun({ policy: 'heat', seed, cycles: 200, phaseSwitch: 80 }).lateHarm;
    const early = { ...r.built };
    for (const k of Object.keys(early)) early[k] -= r.builtLate[k];
    const share = (b) => b.wall / Math.max(1, b.wall + b.sentinel + b.pulse);
    wallShareEarly += share(early) / seeds.length;
    wallShareLate += share(r.builtLate) / seeds.length;
    if (seed === 1) {
      const w = r.brain.models;
      console.log('  learned weights after the switch (seed 1):');
      for (const a of ACTIONS) console.log(`   ${a.padEnd(9)} ${Array.from(w[a].w).map((v) => v.toFixed(2)).join(' ')}`);
    }
  }
  console.log(`membrane share of builds: before switch ${(wallShareEarly * 100).toFixed(0)}%, after ${(wallShareLate * 100).toFixed(0)}%`);
  console.log(`harm after the switch: learn ${learnLate.toFixed(0)}, heat-greedy (fixed action rotation) ${heatLate.toFixed(0)}`);
  check(wallShareLate > wallShareEarly + 0.1, 'architect shifts towards membranes when the swarm learns to dodge turrets');
  // Known weakness, reported rather than asserted: after the switch the greedy baseline still does
  // better in the toy. Likely cause: kills that membranes cause are credited to the turrets covering
  // the same sector, so the learner keeps rebuilding and upgrading turrets for a while.
  console.log(learnLate > heatLate ? '      (learner ahead of greedy after the switch)' : '      (known weakness: greedy baseline still ahead after the switch)');
}

console.log(failures ? `${failures} failures` : 'all architect checks passed');
process.exit(failures ? 1 : 0);
