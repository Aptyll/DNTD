// Meta progression: everything that persists between runs.
//   research points + upgrade levels  -> bonuses() read at run start (economy, run loop)
//   genome library (saved brains)     -> optional seed for the next run's population
//   safe zone layout                  -> opaque JSON owned by the economy / safe zone code
//   settings                          -> skip replay, fixed seed (speedrun)
//   records                           -> best run, run count, recent runs
// Pure JS with an injectable storage, so it is testable in Node (tools/test-meta.mjs).

import { Store } from './store.js';
import { UPGRADES, UPGRADE_BY_ID, computeBonuses, researchForRun } from './upgrades.js';

const VERSION = 1; // bump to invalidate old saves when the shape changes incompatibly

export const DEFAULT_SETTINGS = {
  skipReplay: false, // speedrun: no winner replay between mazes
  fixedSeed: false, // speedrun: every run uses the same maze sequence
};

function defaultProgress() {
  return { research: 0, levels: {}, records: { runs: 0, bestCleared: 0, bestSeconds: null, recent: [] }, selectedGenome: null };
}

export class MetaProgress {
  constructor({ storage } = {}) {
    this.store = new Store(storage);
    this.listeners = [];
    this.progress = { ...defaultProgress(), ...this.store.read('progress', VERSION, {}) };
    this.progress.records = { ...defaultProgress().records, ...this.progress.records };
    this.settings = { ...DEFAULT_SETTINGS, ...this.store.read('settings', VERSION, {}) };
    this.genomes = this.store.read('genomes', VERSION, []);
  }

  get persistent() {
    return this.store.persistent;
  }

  onChange(fn) {
    this.listeners.push(fn);
  }
  changed() {
    this.store.write('progress', VERSION, this.progress);
    for (const fn of this.listeners) fn(this);
  }

  // ---- research and upgrades ----
  get research() {
    return this.progress.research;
  }
  level(id) {
    return this.progress.levels[id] || 0;
  }
  /** Cost of the next level, or null when maxed. */
  nextCost(id) {
    const u = UPGRADE_BY_ID[id];
    const lv = this.level(id);
    return lv >= u.maxLevel ? null : u.cost(lv);
  }
  isUnlocked(id) {
    return (UPGRADE_BY_ID[id].requires || []).every((r) => this.level(r) > 0);
  }
  canBuy(id) {
    const c = this.nextCost(id);
    return c !== null && this.isUnlocked(id) && this.progress.research >= c;
  }
  buy(id) {
    if (!this.canBuy(id)) return false;
    this.progress.research -= this.nextCost(id);
    this.progress.levels[id] = this.level(id) + 1;
    this.changed();
    return true;
  }
  upgrades() {
    return UPGRADES.map((u) => ({ ...u, level: this.level(u.id), cost: this.nextCost(u.id), unlocked: this.isUnlocked(u.id), affordable: this.canBuy(u.id) }));
  }
  /** What the next run gets: { startingEnergy, generatorCostMult, startingUnitsMult, unlockedGenerators, genomeSlots } */
  bonuses() {
    return computeBonuses(this.progress.levels);
  }

  // ---- runs ----
  /**
   * Record a finished run and pay research. Returns { research, newBest }.
   * @param {{ mazesCleared:number, firstMaze?:number, lastProgress?:number, seconds:number, clears:Array }} run
   */
  recordRun(run) {
    const research = researchForRun(run);
    const rec = this.progress.records;
    const newBest = run.mazesCleared > rec.bestCleared;
    rec.runs += 1;
    if (newBest) rec.bestCleared = run.mazesCleared;
    // Speedrun record: fastest time to the best clear count (only meaningful with a fixed seed).
    if (run.mazesCleared > 0 && (newBest || (run.mazesCleared === rec.bestCleared && run.lastClearAt < (rec.bestSeconds ?? Infinity))))
      rec.bestSeconds = run.lastClearAt;
    rec.recent = [{ cleared: run.mazesCleared, research, at: Date.now() }, ...rec.recent].slice(0, 20);
    this.progress.research += research;
    this.changed();
    return { research, newBest };
  }

  // ---- genome library ----
  get genomeSlots() {
    return this.bonuses().genomeSlots;
  }
  /**
   * Save a brain: the top genomes of an evolved population.
   * Replaces the slot at `index`, or appends if there is room. Returns false when no slot is free.
   * @param {{ genomes:number[][], mean:number[], mazeReached:number }} brain
   */
  saveGenome(brain, index = this.genomes.length) {
    if (index >= this.genomeSlots) return false;
    const entry = { genomes: brain.genomes.map((g) => g.map((x) => Math.round(x * 1000) / 1000)), mean: brain.mean, mazeReached: brain.mazeReached, at: Date.now() };
    this.genomes[index] = entry;
    this.genomes = this.genomes.filter(Boolean);
    this.store.write('genomes', VERSION, this.genomes);
    this.changed();
    return true;
  }
  deleteGenome(index) {
    this.genomes.splice(index, 1);
    if (this.progress.selectedGenome === index) this.progress.selectedGenome = null;
    else if (this.progress.selectedGenome > index) this.progress.selectedGenome--;
    this.store.write('genomes', VERSION, this.genomes);
    this.changed();
  }
  /** Index of the brain the next run starts from, or null for fresh instincts. */
  get selectedGenome() {
    const i = this.progress.selectedGenome;
    return i !== null && i < this.genomes.length && i < this.genomeSlots ? i : null;
  }
  selectGenome(index) {
    this.progress.selectedGenome = index;
    this.changed();
  }
  startingBrain() {
    const i = this.selectedGenome;
    return i === null ? null : this.genomes[i];
  }

  // ---- safe zone layout (shape owned by the safe zone code) ----
  saveLayout(obj) {
    this.store.write('layout', VERSION, obj);
  }
  loadLayout() {
    return this.store.read('layout', VERSION, null);
  }

  // ---- settings ----
  setSetting(key, value) {
    this.settings[key] = value;
    this.store.write('settings', VERSION, this.settings);
    for (const fn of this.listeners) fn(this);
  }

  /** Wipe research, upgrades, records and brains. Keeps settings and the safe zone layout. */
  resetProgress() {
    this.progress = defaultProgress();
    this.genomes = [];
    this.store.write('genomes', VERSION, this.genomes);
    this.changed();
  }
}
