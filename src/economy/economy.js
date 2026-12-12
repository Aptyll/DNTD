// The run economy: energy, generators on safe-zone plots, trait levels and unit purchases.
// Pure JS (no three.js, no DOM) so it can be tested in Node: tools/test-economy.mjs.
//
// Everything here resets each run (resetRun). What persists between runs (meta upgrades and the
// safe zone blueprint) lives elsewhere and comes in through resetRun(bonuses) and the blueprint.
//
// Events (economy.on(name, fn)):
//   'earn'   { source: 'generator'|'digging'|'turret'|'clear', amount, plot?, x?, y? }
//   'spend'  { kind: 'build'|'upgrade'|'units'|'trait', amount, ... }
//   'change' {}   anything the UI shows changed (energy, levels, plots)

import { CONFIG } from '../config.js';

export const TRAITS = [
  { key: 'speed', name: 'Speed', line: 'Units move faster.' },
  { key: 'armor', name: 'Armor', line: 'Units survive more hits.' },
  { key: 'jaws', name: 'Jaws', line: 'Units dig faster, hard walls too.' },
  { key: 'stamina', name: 'Stamina', line: 'Units live longer.' },
  { key: 'voice', name: 'Voice', line: 'Stronger trails for the swarm to follow.' },
];

export const GENERATOR_TYPES = Object.keys(CONFIG.economy.generators); // ['basic', 'tier2', 'tier3']

export class Economy {
  constructor(cfg = CONFIG.economy) {
    this.cfg = cfg;
    this.listeners = {};
    this.blueprint = []; // [{ cell, type }] from the last run, drawn as faint outlines
    this.resetRun({});
  }

  on(event, fn) {
    (this.listeners[event] ||= []).push(fn);
    return () => (this.listeners[event] = this.listeners[event].filter((f) => f !== fn));
  }
  emit(event, data) {
    for (const fn of this.listeners[event] || []) fn(data);
  }

  /**
   * Start a fresh run. `bonuses` comes from meta progression (all optional):
   *   startingEnergy (extra, added to the base), generatorCostMult, unlockedGenerators ['basic', ...], startingUnitsMult,
   *   plots (how many generators may stand at once), generatorIncomeMult
   */
  resetRun(bonuses = {}) {
    const c = this.cfg;
    this.bonuses = bonuses;
    this.energy = c.startingEnergy + (bonuses.startingEnergy || 0);
    this.costMult = bonuses.generatorCostMult ?? 1;
    this.incomeMult = bonuses.generatorIncomeMult ?? 1;
    this.unlocked = new Set(bonuses.unlockedGenerators || ['basic']);
    this.unlocked.add('basic');
    this.plotLimit = Math.min(c.grid * c.grid, bonuses.plots ?? c.plots);
    this.startingUnitsMult = bonuses.startingUnitsMult ?? 1;
    // cells[i] = null or { type, level, acc }  (acc = income waiting for the next payout pulse)
    this.cells = new Array(c.grid * c.grid).fill(null);
    this.traits = Object.fromEntries(TRAITS.map((t) => [t.key, 0]));
    this.unitPurchases = 0;
    this.mazeNumber = 1;
    this.runTime = 0;
    this.payoutTimer = 0;
    this.stats = { earned: { generators: 0, digging: 0, turrets: 0, clears: 0 }, spent: 0, turretsKilled: 0, wallsDug: 0 };
    this.emit('change', {});
  }

  get totalEarned() {
    const e = this.stats.earned;
    return e.generators + e.digging + e.turrets + e.clears;
  }

  // ---- generators ---------------------------------------------------------------------------

  generatorDef(type) {
    return this.cfg.generators[type];
  }
  builtCount() {
    return this.cells.filter(Boolean).length;
  }
  /** Energy per second from all generators (before payout pulses). */
  incomeRate() {
    let r = 0;
    for (const g of this.cells) if (g) r += this.generatorDef(g.type).incomePerLevel * g.level;
    return r * this.incomeMult;
  }
  buildCost(type = 'basic') {
    return Math.round(this.generatorDef(type).buildCost * this.costMult);
  }
  /** Cost to take the generator in `cell` to its next level, or null at max. */
  upgradeCost(cell) {
    const g = this.cells[cell];
    if (!g) return null;
    const d = this.generatorDef(g.type);
    if (g.level >= d.maxLevel) return null;
    return Math.round(d.upgradeCost * Math.pow(d.upgradeGrowth, g.level - 1) * this.costMult);
  }
  /** What clicking `cell` would do: { action: 'build'|'upgrade'|'max'|'full'|'locked', cost? }. */
  cellAction(cell, type = 'basic') {
    const g = this.cells[cell];
    if (g) {
      const cost = this.upgradeCost(cell);
      return cost === null ? { action: 'max' } : { action: 'upgrade', cost, type: g.type };
    }
    if (!this.unlocked.has(type)) return { action: 'locked', type };
    if (this.builtCount() >= this.plotLimit) return { action: 'full' };
    return { action: 'build', cost: this.buildCost(type), type };
  }
  canAfford(cost) {
    return cost != null && this.energy >= cost - 1e-9;
  }
  build(cell, type = 'basic') {
    const a = this.cellAction(cell, type);
    if (a.action !== 'build' || !this.canAfford(a.cost)) return false;
    this.pay(a.cost, { kind: 'build', cell, type });
    this.cells[cell] = { type, level: 1, acc: 0 };
    this.recordBlueprint();
    this.emit('change', {});
    return true;
  }
  upgrade(cell) {
    const a = this.cellAction(cell);
    if (a.action !== 'upgrade' || !this.canAfford(a.cost)) return false;
    this.pay(a.cost, { kind: 'upgrade', cell });
    this.cells[cell].level++;
    this.emit('change', {});
    return true;
  }
  recordBlueprint() {
    this.blueprint = this.cells.map((g, cell) => (g ? { cell, type: g.type } : null)).filter(Boolean);
    this.emit('layout', this.getLayout());
  }

  // ---- traits and units ---------------------------------------------------------------------

  traitCost(key) {
    const t = this.cfg.traits;
    const lvl = this.traits[key];
    if (lvl >= t.maxLevel) return null;
    return Math.round(t.baseCost * Math.pow(t.costGrowth, lvl));
  }
  buyTrait(key) {
    const cost = this.traitCost(key);
    if (!this.canAfford(cost)) return false;
    this.pay(cost, { kind: 'trait', key });
    this.traits[key]++;
    this.emit('change', {});
    return true;
  }
  unitsCost() {
    const s = this.cfg.sendUnits;
    return Math.round(s.baseCost * (1 + s.mazeGrowth * (this.mazeNumber - 1)) * Math.pow(s.purchaseGrowth, this.unitPurchases));
  }
  /** Returns the number of units bought (the caller adds them to the sim), or 0. */
  buyUnits(roomLeft = Infinity) {
    const cost = this.unitsCost();
    if (roomLeft <= 0 || !this.canAfford(cost)) return 0;
    const n = Math.min(this.cfg.sendUnits.batch, roomLeft);
    this.pay(cost, { kind: 'units', units: n });
    this.unitPurchases++;
    this.emit('change', {});
    return n;
  }

  pay(amount, info) {
    this.energy -= amount;
    this.stats.spent += amount;
    this.emit('spend', { amount, ...info });
  }

  // ---- income -------------------------------------------------------------------------------

  earn(source, amount, extra = {}) {
    if (!(amount > 0)) return;
    this.energy += amount;
    const key = { generator: 'generators', digging: 'digging', turret: 'turrets', clear: 'clears' }[source];
    if (key) this.stats.earned[key] += amount;
    this.emit('earn', { source, amount, ...extra });
    this.emit('change', {});
  }

  /** Advance the run by `dt` seconds of sim time. Generators accrue and pay out in pulses. */
  advance(dt, { income = true } = {}) {
    if (dt <= 0) return;
    this.runTime += dt;
    if (!income) return;
    for (const g of this.cells) if (g) g.acc += this.generatorDef(g.type).incomePerLevel * g.level * this.incomeMult * dt;
    this.payoutTimer += dt;
    if (this.payoutTimer >= this.cfg.payoutInterval) {
      this.payoutTimer %= this.cfg.payoutInterval;
      this.cells.forEach((g, cell) => {
        if (!g || g.acc <= 0) return;
        const amount = g.acc;
        g.acc = 0;
        this.earn('generator', amount, { cell });
      });
    }
  }

  /** A maze was cleared after `seconds` on it. */
  clearReward(maze, seconds) {
    const r = this.cfg.rewards;
    const fast = seconds < r.fastClearSeconds;
    return Math.round(r.clearPerMaze * maze * (fast ? r.fastClearMult : 1));
  }

  // ---- persistence hooks (the meta thread stores these as plain JSON) ----------------------

  getLayout() {
    return { v: 1, blueprint: this.blueprint.slice() };
  }
  setLayout(layout) {
    if (!layout || layout.v !== 1 || !Array.isArray(layout.blueprint)) return;
    const n = this.cfg.grid * this.cfg.grid;
    this.blueprint = layout.blueprint.filter((b) => b && Number.isInteger(b.cell) && b.cell >= 0 && b.cell < n && this.cfg.generators[b.type]);
    this.emit('change', {});
  }

  /** Everything the UI or a run summary might want, as plain data. */
  snapshot() {
    return {
      energy: this.energy,
      incomeRate: this.incomeRate(),
      cells: this.cells.map((g) => (g ? { type: g.type, level: g.level } : null)),
      traits: { ...this.traits },
      unitPurchases: this.unitPurchases,
      plotLimit: this.plotLimit,
      stats: JSON.parse(JSON.stringify(this.stats)),
      totalEarned: this.totalEarned,
    };
  }
}
