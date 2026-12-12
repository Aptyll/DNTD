// Economy model checks (Node only, no browser): node tools/test-economy.mjs
import assert from 'node:assert/strict';
import { Economy } from '../src/economy/economy.js';
import { CONFIG } from '../src/config.js';

const c = CONFIG.economy;
let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log('ok  ', name);
  } catch (e) {
    failures++;
    console.log('FAIL', name, '\n     ', e.message);
  }
}

test('starts with the configured energy and no generators', () => {
  const e = new Economy();
  assert.equal(e.energy, c.startingEnergy);
  assert.equal(e.builtCount(), 0);
  assert.equal(e.incomeRate(), 0);
});

test('build costs energy, adds income, refuses when poor', () => {
  const e = new Economy();
  assert.ok(e.build(0));
  assert.equal(e.energy, c.startingEnergy - c.generators.basic.buildCost);
  assert.equal(e.incomeRate(), c.generators.basic.incomePerLevel);
  assert.equal(e.build(1), false, 'cannot afford a second one');
  assert.equal(e.build(0), false, 'cell already built');
});

test('generators pay out in pulses every payoutInterval', () => {
  const e = new Economy();
  e.build(0);
  const pulses = [];
  e.on('earn', (x) => pulses.push(x));
  const before = e.energy;
  e.advance(c.payoutInterval * 0.5);
  assert.equal(pulses.length, 0);
  e.advance(c.payoutInterval * 0.5 + 1e-6);
  assert.equal(pulses.length, 1);
  assert.equal(pulses[0].cell, 0);
  assert.ok(Math.abs(e.energy - before - c.generators.basic.incomePerLevel * c.payoutInterval) < 1e-3);
});

test('no income while income is off (lobby, replay)', () => {
  const e = new Economy();
  e.build(0);
  const before = e.energy;
  e.advance(10, { income: false });
  assert.equal(e.energy, before);
  assert.equal(e.runTime, 10);
});

test('upgrade costs grow geometrically; level is capped', () => {
  const e = new Economy();
  e.build(0);
  e.energy = 1e9;
  const costs = [];
  while (e.upgradeCost(0) !== null) {
    costs.push(e.upgradeCost(0));
    assert.ok(e.upgrade(0));
  }
  assert.equal(e.cells[0].level, c.generators.basic.maxLevel);
  for (let i = 1; i < costs.length; i++) assert.ok(costs[i] > costs[i - 1]);
  assert.equal(e.upgrade(0), false);
  // Diminishing returns: seconds to pay back each upgrade grow.
  const payback = costs.map((x) => x / c.generators.basic.incomePerLevel);
  for (let i = 1; i < payback.length; i++) assert.ok(payback[i] > payback[i - 1]);
});

test('plot limit blocks extra generators', () => {
  const e = new Economy();
  e.energy = 1e9;
  for (let i = 0; i < c.plots; i++) assert.ok(e.build(i));
  assert.equal(e.cellAction(c.plots).action, 'full');
  assert.equal(e.build(c.plots), false);
});

test('meta bonuses: starting energy, cost multiplier, unlocks, plots', () => {
  const e = new Economy();
  e.resetRun({ startingEnergy: 100, generatorCostMult: 0.5, unlockedGenerators: ['tier2'], plots: 6 });
  assert.equal(e.energy, c.startingEnergy + 100, 'meta starting energy is extra');
  assert.equal(e.buildCost('basic'), Math.round(c.generators.basic.buildCost * 0.5));
  assert.ok(e.unlocked.has('basic') && e.unlocked.has('tier2') && !e.unlocked.has('tier3'));
  assert.equal(e.cellAction(0, 'tier3').action, 'locked');
  assert.equal(e.plotLimit, 6);
});

test('traits: cost rises, capped at max level', () => {
  const e = new Economy();
  e.energy = 1e9;
  let last = 0;
  for (let i = 0; i < c.traits.maxLevel; i++) {
    const cost = e.traitCost('speed');
    assert.ok(cost > last);
    last = cost;
    assert.ok(e.buyTrait('speed'));
  }
  assert.equal(e.traitCost('speed'), null);
  assert.equal(e.buyTrait('speed'), false);
});

test('units: respects room left and gets pricier', () => {
  const e = new Economy();
  e.energy = 1e9;
  const c1 = e.unitsCost();
  assert.equal(e.buyUnits(100), 100);
  assert.ok(e.unitsCost() > c1);
  assert.equal(e.buyUnits(0), 0);
  e.mazeNumber = 5;
  assert.ok(e.unitsCost() > c1 * 1.3);
});

test('clear reward has a fast-clear bonus', () => {
  const e = new Economy();
  assert.equal(e.clearReward(2, 30), Math.round(c.rewards.clearPerMaze * 2 * c.rewards.fastClearMult));
  assert.equal(e.clearReward(2, 90), c.rewards.clearPerMaze * 2);
});

test('layout round-trips as JSON and rejects junk', () => {
  const e = new Economy();
  e.energy = 1e9;
  e.build(4);
  e.build(2);
  const json = JSON.parse(JSON.stringify(e.getLayout()));
  const f = new Economy();
  f.setLayout(json);
  assert.deepEqual(f.blueprint.map((b) => b.cell).sort(), [2, 4]);
  f.setLayout({ v: 1, blueprint: [{ cell: 99, type: 'basic' }, { cell: 1, type: 'nope' }] });
  assert.equal(f.blueprint.length, 0);
  f.setLayout(null); // ignored
});

test('resetRun clears generators and traits but keeps the blueprint', () => {
  const e = new Economy();
  e.energy = 1e9;
  e.build(3);
  e.buyTrait('jaws');
  e.resetRun({});
  assert.equal(e.builtCount(), 0);
  assert.equal(e.traits.jaws, 0);
  assert.equal(e.blueprint.length, 1);
});

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
