// Entry point: wires the simulation, evolution, a view and a debug HUD together.
// URL parameters (all optional), handy for testing:
//   seed=1           run seed
//   maze=1           starting maze number
//   tier=low|mid|high  unit capacity tier (262K / 524K / 1M)
//   units=16384      live units
//   evolve=1         0 disables breeding (control group)
//   genome=instincts|random  how the first population is seeded
//   fast=0           if > 0, run this many ticks per frame regardless of real time (headless tests)
//   advance=1        0 stays on the same maze after a clear (for learning measurements)
//   scent=48         exit scent range in cells
//   run=1            0 disables the run loop (lab, 10-minute runs, summary); advance=0 also disables it
//   architect=learn  the maze-side AI: learn | heat (greedy, no learning) | random | off
//   view=night|debug which view starts (V toggles)
//   quality=auto|mobile|high  auto picks 'mobile' on phones and tablets (src/render/quality.js)
//   events=1         0 turns maze events (quakes, blooms) off; they also need the Architect on
//   regrow=1         0 stops dug tunnels growing back (regrow.chance, regrow.minWalls, regrow.quietPheromone tune it)
//   alarm=1          0 turns the Architect's alarm (emergency builds near the exit) off
//   director=1       0 turns off the pace line that steers the Architect's strength

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { checkCapabilities } from './sim/gpu.js';
import { generateMaze } from './sim/maze.js';
import { Evolution } from './sim/evolution.js';
import { Simulation } from './sim/simulation.js';
import { GENES } from './sim/genome.js';
import { Views, VIEW_MODES } from './render/views.js';
import { CameraControls } from './render/cameraControls.js';
import { Quality, detectProfile } from './render/quality.js';
import { installRun } from './run/install.js';
import { Architect } from './enemy/architectGpu.js';
import { ACTIONS, FEATURES } from './enemy/architect.js';
import { ArchitectView } from './enemy/architectView.js';
import { MazeEvents } from './enemy/events.js';
import { installEconomy } from './economy/index.js';

const params = new URLSearchParams(location.search);
const num = (k, d) => (params.has(k) ? Number(params.get(k)) : d);
const opts = {
  seed: num('seed', 1),
  maze: num('maze', 1),
  tier: params.get('tier'),
  units: num('units', CONFIG.startingUnits),
  evolve: num('evolve', 1) !== 0,
  genome: params.get('genome') || 'instincts',
  fast: num('fast', 0),
  advance: num('advance', 1) !== 0,
  architect: params.get('architect') || (CONFIG.architect.enabled ? (CONFIG.architect.learn ? 'learn' : 'random') : 'off'),
  view: params.get('view') || 'night',
  events: num('events', CONFIG.events.enabled ? 1 : 0) !== 0,
};
if (params.has('regrow')) CONFIG.regrowth.enabled = num('regrow', 1) !== 0;
for (const k of ['chance', 'minWalls', 'quietPheromone']) if (params.has('regrow.' + k)) CONFIG.regrowth[k] = num('regrow.' + k, 0);
if (params.has('alarm')) CONFIG.architect.alarm.enabled = num('alarm', 1) !== 0;
if (params.has('director')) CONFIG.architect.director.enabled = num('director', 1) !== 0;
opts.run = num('run', 1) !== 0 && opts.advance;
if (params.has('scent')) CONFIG.fields.exitScentRange = num('scent', CONFIG.fields.exitScentRange);
if (params.has('threat')) CONFIG.fields.threatDecay = num('threat', CONFIG.fields.threatDecay);

const canvas = document.getElementById('view');
const hud = document.getElementById('hud');
const errorBox = document.getElementById('error');

function fail(msg) {
  errorBox.hidden = false;
  errorBox.textContent = msg;
  window.DNTD = { error: msg };
  throw new Error(msg);
}

const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
const quality = new Quality(renderer, detectProfile(params.get('quality')));
opts.tier = opts.tier || quality.tier || CONFIG.defaultTier;
const caps = checkCapabilities(renderer);
if (!caps.ok) fail('This browser or GPU cannot run the simulation:\n' + caps.problems.join('\n'));

const unitSide = CONFIG.unitTiers[opts.tier] || CONFIG.unitTiers.low;
const evolution = new Evolution({ seed: opts.seed, seedMode: opts.genome, enabled: opts.evolve });
const sim = new Simulation(renderer, { unitSide, evolution, caps, seed: opts.seed });
sim.setActiveUnits(opts.units);
const architect = new Architect(sim, { seed: opts.seed, policy: opts.architect === 'off' ? 'learn' : opts.architect });
architect.enabled = opts.architect !== 'off';
const mazeEvents = new MazeEvents(sim, architect, { seed: opts.seed });
mazeEvents.enabled = opts.events && architect.enabled;
const view = new Views(renderer, sim, { mode: opts.view });
const architectView = new ArchitectView(renderer, architect, mazeEvents);
const controls = new CameraControls(canvas);
const eco = installEconomy({ renderer, sim, canvas, getCamera: () => controls.camera });
controls.insets = () => eco.hud.insets(); // frame the maze in the space the HUD leaves free
const refit = (seconds = 0) => {
  const b = eco.bounds();
  controls.fitBounds(b.x0, b.y0, b.x1, b.y1, seconds);
};
controls.onDoubleTap = () => refit(0.35);

const state = {
  paused: false,
  speed: 1,
  mazeNumber: opts.maze,
  mazeStartTick: 0,
  wins: [],
  rounds: [],
  architect: [], // per-cycle Architect stats
  events: [], // alarms and maze events: { kind, tick, maze, ... }
  frameMs: 16,
  stepMs: 0,
  genMs: 0,
};

function loadMaze(n, seed = opts.seed) {
  const t0 = performance.now();
  const maze = generateMaze(n, seed);
  state.genMs = performance.now() - t0;
  sim.loadMaze(maze);
  view.setMaze(sim);
  // Maze plus the safe zone on its left. During a tile flip the camera glides to the new
  // (bigger) maze instead of jumping.
  const b = eco.bounds(maze);
  controls.fitBounds(b.x0, b.y0, b.x1, b.y1, view.flipping ? view.flipSeconds * 0.9 : 0);
  state.mazeNumber = n;
  state.mazeStartTick = sim.tick;
}

sim.on('win', (e) => {
  const ticks = sim.tick - state.mazeStartTick;
  state.wins.push({ maze: e.maze, ticks, seconds: ticks / CONFIG.ticksPerSecond, lineage: e.lineage, round: evolution.round });
  // With advance=0 the maze stays and later clears are counted per round (stats.exits).
  if (runLoop) runLoop.run.win(e);
  else if (opts.advance) loadMaze(state.mazeNumber + 1);
});
sim.on('breed', (s) => {
  state.rounds.push({ round: s.round, tick: s.tick, maze: s.maze, mean: s.meanDeathProgress, max: s.roundMax, exits: s.exits, best: s.bestFitness, deaths: s.deaths });
  drawChart();
});

architect.on('cycle', (s) => {
  state.architect.push({ cycle: s.cycle, tick: sim.tick, maze: sim.maze.n, budget: s.budget, mercy: s.mercy, kills: s.kills, turrets: s.turrets, walls: s.walls, orders: s.orders, front: s.front, pace: s.pace });
});
architect.on('alarm', (a) => state.events.push({ kind: 'alarm', tick: a.tick, maze: a.maze, level: a.level, front: a.front }));
mazeEvents.on('start', (e) => state.events.push({ kind: e.kind, tick: sim.tick, maze: e.maze, x: e.x, y: e.y, stalled: e.stalled, surging: e.surging }));

loadMaze(opts.maze);
const runLoop = opts.run ? installRun({ sim, evolution, loadMaze, baseUnits: opts.units, views: view }) : null;

// Keyboard
window.addEventListener('keydown', (e) => {
  // V, Tab and L are handled by the views (src/render/views.js).
  if (e.key === ' ') state.paused = !state.paused;
  else if (e.key === 'g' || e.key === 'G') architectView.visible = !architectView.visible;
  else if (e.key === 'f' || e.key === 'F') refit();
  else if ((e.key === 'n' || e.key === 'N') && !runLoop?.run.active) loadMaze(state.mazeNumber + 1);
  else if (e.key === ']') sim.setActiveUnits(sim.activeUnits * 2);
  else if (e.key === '[') sim.setActiveUnits(Math.max(256, sim.activeUnits / 2));
  else if (e.key >= '1' && e.key <= '4') state.speed = [1, 2, 4, 8][Number(e.key) - 1];
});
// Resizes and phone rotation: resize the canvas and reframe the maze (the HUD may have moved,
// e.g. the action bar becomes a column in landscape). Mobile browsers fire resize before the new
// size settles, so reframe once more shortly after.
let resizeTimer = null;
function onResize() {
  quality.apply();
  refit();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    quality.apply();
    refit();
  }, 250);
}
window.addEventListener('resize', onResize);
window.addEventListener('orientationchange', onResize);
// iOS Safari pinch-zooms the page on gesture events even with touch-action: none.
document.addEventListener('gesturestart', (e) => e.preventDefault());

// Debug learning chart
const chartCanvas = document.getElementById('chart-canvas');
const chartCtx = chartCanvas.getContext('2d');
function drawChart() {
  const w = chartCanvas.width;
  const h = chartCanvas.height;
  chartCtx.clearRect(0, 0, w, h);
  const rounds = state.rounds.slice(-140);
  if (rounds.length < 2) return;
  const plot = (key, color) => {
    chartCtx.strokeStyle = color;
    chartCtx.beginPath();
    rounds.forEach((r, i) => {
      const x = (i / (rounds.length - 1)) * (w - 2) + 1;
      const y = h - 2 - r[key] * (h - 4);
      i ? chartCtx.lineTo(x, y) : chartCtx.moveTo(x, y);
    });
    chartCtx.stroke();
  };
  chartCtx.lineWidth = 1;
  plot('max', '#b9b4aa');
  chartCtx.lineWidth = 1.5;
  plot('mean', '#1d5c9e');
  // Maze boundaries
  chartCtx.fillStyle = '#d0a030';
  rounds.forEach((r, i) => {
    if (i > 0 && r.maze !== rounds[i - 1].maze) chartCtx.fillRect((i / (rounds.length - 1)) * (w - 2), 0, 1, h);
  });
}

// Main loop: fixed-rate ticks with an accumulator.
let last = performance.now();
let acc = 0;
let fpsAvg = 60;
function frame(now) {
  const dt = Math.min(0.25, (now - last) / 1000);
  last = now;
  fpsAvg = fpsAvg * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05;

  let ticks = 0;
  if (!state.paused && !runLoop?.run.holdsSim) {
    if (opts.fast > 0) ticks = opts.fast;
    else {
      acc += dt * CONFIG.ticksPerSecond * state.speed;
      ticks = Math.min(Math.floor(acc), CONFIG.maxTicksPerFrame * state.speed);
      acc -= Math.floor(acc);
    }
  }
  const t0 = performance.now();
  for (let i = 0; i < ticks; i++) {
    sim.step();
    view.afterStep(sim); // must follow every step: records unit paths for the winner replay
  }
  state.stepMs = ticks ? (performance.now() - t0) / ticks : state.stepMs; // CPU-side submit time only
  if (runLoop) runLoop.frame(dt, ticks);
  quality.frame(dt, !runLoop || runLoop.run.active);

  eco.update(now);
  controls.update(dt);
  view.render(sim, controls.camera, controls.pixelsPerCell, dt);
  eco.render(now);
  architectView.render(controls.camera, sim.tick + (opts.fast > 0 ? 0 : acc));
  if (Math.floor(now / 250) !== Math.floor((now - dt * 1000) / 250)) updateHud();
  requestAnimationFrame(frame);
}

function updateHud() {
  const m = sim.maze;
  const r = state.rounds[state.rounds.length - 1];
  const mazeSec = (sim.tick - state.mazeStartTick) / CONFIG.ticksPerSecond;
  const mean = evolution.meanGenome();
  const lines = [
    `DIGITAL NEURON  sim core`,
    `maze ${String(state.mazeNumber).padStart(2, '0')}  ${m.width}x${m.height}  turrets ${m.turrets.length}`,
    `time on maze ${mazeSec.toFixed(1)} s   clears ${state.wins.length}`,
    `units ${sim.activeUnits.toLocaleString()} / ${sim.capacity.toLocaleString()}`,
    `fps ${fpsAvg.toFixed(0)}  speed ${state.speed}x${state.paused ? '  PAUSED' : ''}`,
    `round ${evolution.round}  ${opts.evolve ? 'evolving' : 'evolution OFF'}`,
    r ? `progress mean ${r.mean.toFixed(3)}  max ${r.max.toFixed(3)}` : 'progress -',
    `view: ${view.mode === 'night' ? 'night (V for debug)' : VIEW_MODES[view.debug.mode]}`,
    ``,
    `swarm genome (weighted mean)`,
    ...GENES.map((g, i) => `${g.key.padEnd(8)} ${bar((mean[i] - g.min) / (g.max - g.min))} ${mean[i].toFixed(2)}`),
  ];
  const b = architect.brain;
  if (architect.enabled && b.maze) {
    const lim = b.limits();
    const mine = b.structures.filter((x) => x.alive && x.owner === 'architect');
    lines.push(
      '',
      `architect (${opts.architect})  matter ${b.budget.toFixed(1)}  mercy ${(b.mercy ?? 1).toFixed(2)}`,
      `  turrets ${mine.filter((x) => x.slot != null).length}/${lim.turrets}  membranes ${mine.filter((x) => x.slot == null).length}/${lim.walls}`,
      ...ACTIONS.map((a) => `  ${a.padEnd(8)} ${FEATURES.slice(1).map((f, k) => f.slice(0, 4) + signed(b.models[a].w[k + 1])).join(' ')}`)
    );
  }
  if (!caps.floatBlend) lines.push('', 'note: no EXT_float_blend, fitness uses half floats');
  hud.textContent = lines.join('\n');
}
function signed(v) {
  return (v >= 0 ? '+' : '') + v.toFixed(1);
}
function bar(t) {
  const n = Math.round(Math.max(0, Math.min(1, t)) * 12);
  return '#'.repeat(n) + '.'.repeat(12 - n);
}

// Exposed for headless tests and console poking.
window.DNTD = { sim, evolution, state, opts, caps, CONFIG, loadMaze, architect, mazeEvents, views: view, controls, run: runLoop?.run, meta: runLoop?.meta, economy: eco.economy, eco, quality };
requestAnimationFrame(frame);
