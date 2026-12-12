// Node checks for meta progression and the run loop (no browser): `node tools/test-meta.mjs`
import assert from 'node:assert/strict';
import { MetaProgress } from '../src/meta/meta.js';
import { MemoryStorage } from '../src/meta/store.js';
import { computeBonuses, researchForRun, UPGRADES } from '../src/meta/upgrades.js';
import { RunController } from '../src/run/run.js';
import { Evolution } from '../src/sim/evolution.js';
import { extractBrain, resetPopulation } from '../src/meta/seed.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok  ', name);
}

test('bonuses start neutral and combine', () => {
  const b = computeBonuses({});
  assert.deepEqual(b.unlockedGenerators, ['basic']);
  assert.equal(b.generatorCostMult, 1);
  const c = computeBonuses({ reserve: 2, efficiency: 2, gen2: 1, brood: 1, cryo: 2 });
  assert.equal(c.startingEnergy, 100);
  assert.ok(Math.abs(c.generatorCostMult - 0.92 * 0.92) < 1e-9);
  assert.deepEqual(c.unlockedGenerators, ['basic', 'tier2']);
  assert.equal(c.startingUnitsMult, 1.25);
  assert.equal(c.genomeSlots, 2);
});

test('research rewards later mazes more', () => {
  assert.equal(researchForRun({ mazesCleared: 0 }), 1);
  assert.equal(researchForRun({ mazesCleared: 3 }), 1 + 3 * 2 + (1 + 2 + 3));
  assert.ok(researchForRun({ mazesCleared: 0, lastProgress: 1 }) > researchForRun({ mazesCleared: 0 }));
});

test('buying respects cost, prerequisites and max level', () => {
  const m = new MetaProgress({ storage: new MemoryStorage() });
  assert.equal(m.buy('reserve'), false);
  m.progress.research = 1000;
  assert.equal(m.canBuy('gen2'), false, 'gen2 needs efficiency');
  assert.ok(m.buy('efficiency'));
  assert.ok(m.buy('gen2'));
  assert.equal(m.buy('gen2'), false, 'max level 1');
  for (let i = 0; i < 10; i++) m.buy('reserve');
  assert.equal(m.level('reserve'), UPGRADES.find((u) => u.id === 'reserve').maxLevel);
  assert.ok(m.research < 1000);
});

test('progress, settings, genomes and layout persist across instances', () => {
  const storage = new MemoryStorage();
  const a = new MetaProgress({ storage });
  a.progress.research = 500;
  a.buy('cryo');
  a.setSetting('skipReplay', true);
  assert.ok(a.saveGenome({ genomes: [[1, 2, 3, 4, 5, 6, 7, 8]], mean: [1, 1, 1, 1, 1, 1, 1, 1], mazeReached: 4 }));
  assert.equal(a.saveGenome({ genomes: [[0]], mean: [], mazeReached: 1 }, 1), false, 'only 1 slot');
  a.selectGenome(0);
  a.saveLayout({ tiles: [[1, 2]] });
  const b = new MetaProgress({ storage });
  assert.equal(b.level('cryo'), 1);
  assert.equal(b.settings.skipReplay, true);
  assert.equal(b.genomes.length, 1);
  assert.equal(b.startingBrain().mazeReached, 4);
  assert.deepEqual(b.loadLayout(), { tiles: [[1, 2]] });
  b.resetProgress();
  assert.equal(new MetaProgress({ storage }).research, 0);
  assert.equal(new MetaProgress({ storage }).settings.skipReplay, true, 'reset keeps settings');
});

test('corrupt or old saves fall back to defaults', () => {
  const storage = new MemoryStorage();
  storage.setItem('dntd.progress', '{not json');
  storage.setItem('dntd.settings', JSON.stringify({ v: 999, data: { skipReplay: true } }));
  const m = new MetaProgress({ storage });
  assert.equal(m.research, 0);
  assert.equal(m.settings.skipReplay, false);
});

function makeRun(settings = {}) {
  const meta = new MetaProgress({ storage: new MemoryStorage() });
  Object.assign(meta.settings, settings);
  const loads = [];
  const events = [];
  const run = new RunController({ meta, loadMaze: (n, seed) => loads.push([n, seed]), runSeconds: 600, replaySeconds: 4 });
  for (const e of ['start', 'clear', 'replayStart', 'replayEnd', 'maze', 'end', 'lobby']) run.on(e, (d) => events.push([e, d]));
  return { meta, run, loads, events };
}

test('run: clock, clears, replay pause, end and research', () => {
  const { meta, run, loads, events } = makeRun();
  run.start();
  assert.equal(run.state, 'running');
  assert.deepEqual(loads[0][0], 1);
  run.advance(30);
  assert.equal(run.timeLeft, 570);
  run.win({ lineage: 7, maze: 1 });
  assert.equal(run.state, 'replay');
  assert.ok(run.holdsSim);
  run.advance(100); // ignored during replay
  assert.equal(run.timeLeft, 570);
  run.frame(2);
  assert.equal(run.state, 'replay');
  run.frame(2.5);
  assert.equal(run.state, 'running');
  assert.equal(run.mazeNumber, 2);
  assert.equal(loads[1][0], 2);
  assert.equal(loads[1][1], loads[0][1], 'same seed within a run');
  run.noteProgress(0.5);
  run.advance(600);
  assert.equal(run.state, 'ended');
  assert.equal(run.summary.mazesCleared, 1);
  assert.equal(run.summary.clears[0].seconds, 30);
  assert.equal(run.summary.research, researchForRun({ mazesCleared: 1, lastProgress: 0.5 }));
  assert.equal(meta.research, run.summary.research);
  assert.ok(run.summary.newBest);
  assert.ok(events.some(([e]) => e === 'end'));
  run.toLobby();
  assert.equal(run.state, 'lobby');
});

test('run: skip replay goes straight to the next maze; fixed seed repeats', () => {
  const { run, loads, events } = makeRun({ skipReplay: true, fixedSeed: true });
  run.start();
  run.win({ maze: 1 });
  assert.equal(run.state, 'running');
  assert.equal(run.mazeNumber, 2);
  const rs = events.find(([e]) => e === 'replayStart')[1];
  assert.equal(rs.skip, true);
  run.end('quit');
  run.toLobby();
  run.start();
  assert.equal(loads[0][1], loads[loads.length - 1][1]);
});

test('run: flip hold keeps the clock paused', () => {
  const { run } = makeRun();
  run.flipSeconds = 1.5;
  run.start();
  run.win({ maze: 1 });
  run.frame(4);
  assert.equal(run.state, 'flip');
  run.advance(10);
  assert.equal(run.timeLeft, 600);
  run.frame(1.6);
  assert.equal(run.state, 'running');
});

test('population reset keeps typed arrays and seeds from a saved brain', () => {
  const evo = new Evolution({ seed: 3 });
  const gd = evo.genomeData;
  evo.fitness.fill(0.3);
  evo.fitness[5] = 0.9;
  const brain = extractBrain(evo, 6, 4);
  assert.equal(brain.genomes.length, 4);
  assert.deepEqual(brain.genomes[0], evo.genomes[5]);
  const marker = [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5];
  resetPopulation(evo, { seed: 9, brain: { genomes: [marker] } });
  assert.equal(evo.genomeData, gd, 'same array object (wrapped by a GPU texture)');
  assert.deepEqual(evo.genomes[0], marker);
  assert.equal(evo.origin[0], 'saved');
  assert.equal(evo.origin[evo.L - 1] === 'saved', false, 'some instincts remain');
  assert.equal(evo.round, 0);
  assert.equal(evo.fitness[5], 0);
  assert.equal(gd[0], 0.5);
});

console.log(`\n${passed} tests passed`);
