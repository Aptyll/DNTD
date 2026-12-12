// Bridges between the meta layer and the evolution population (src/sim/evolution.js),
// without changing the sim: extract a brain from a population, and reset a population for a new run.

import { Evolution } from '../sim/evolution.js';
import { mutate } from '../sim/genome.js';
import { META } from './upgrades.js';

/** The top `count` genomes by fitness plus the swarm's mean genome. */
export function extractBrain(evolution, mazeReached, count = 16) {
  const order = Array.from({ length: evolution.L }, (_, i) => i).sort((a, b) => evolution.fitness[b] - evolution.fitness[a]);
  return {
    genomes: order.slice(0, count).map((i) => evolution.genomes[i].slice()),
    mean: evolution.meanGenome().map((x) => Math.round(x * 1000) / 1000),
    mazeReached,
  };
}

/**
 * Reset `evolution` in place for a new run (the sim's textures wrap its typed arrays, so the
 * object and arrays must stay the same). Optionally seeds most lineages from a saved brain,
 * with small mutations so the population is not a set of clones. The rest stay instincts,
 * which keeps some diversity in case the saved brain fits the new mazes badly.
 */
export function resetPopulation(evolution, { seed = 1, brain = null } = {}) {
  const fresh = new Evolution({ seed, seedMode: 'instincts', enabled: evolution.enabled, config: evolution.cfg });
  const L = evolution.L;
  if (brain && brain.genomes && brain.genomes.length) {
    const n = Math.floor(L * META.seededShare);
    for (let i = 0; i < n; i++) {
      const src = brain.genomes[i % brain.genomes.length];
      fresh.genomes[i] = i < brain.genomes.length ? src.slice() : mutate(src, fresh.rand, 0.5, 0.05);
      fresh.origin[i] = 'saved';
    }
  }
  evolution.genomes = fresh.genomes;
  evolution.origin = fresh.origin;
  evolution.rand = fresh.rand;
  evolution.fitness.fill(0);
  evolution.evals.fill(0);
  // Bump versions so every live unit respawns under its new genome on its next tick.
  for (let i = 0; i < L; i++) evolution.version[i] += 1;
  evolution.round = 0;
  evolution.history = [];
  evolution.writeGenomeData();
  evolution.writeCdf();
}
