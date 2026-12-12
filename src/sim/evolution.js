// CPU side of evolution: a population of lineages with behavior-weight genomes, steady-state
// breeding from per-lineage fitness that the GPU gathers, and the respawn distribution.
// Pure JS (no three.js) so the breeding logic can be tested in Node.

import { CONFIG } from '../config.js';
import { GENE_COUNT, INSTINCTS, genomeFromObject, randomGenome, mutate, crossover } from './genome.js';
import { mulberry32 } from './maze.js';

export const GENOME_TEXELS = 3; // texel 0-1: 8 gene weights, texel 2: (version, 0, 0, 0)

export class Evolution {
  /**
   * @param {object} opts
   * @param {'instincts'|'random'} [opts.seedMode]
   * @param {boolean} [opts.enabled] breeding on/off (off = control group for the learning test)
   */
  constructor({ seed = 1, seedMode = 'instincts', enabled = true, config = CONFIG.evolution } = {}) {
    this.cfg = config;
    this.L = config.lineages;
    this.enabled = enabled;
    this.rand = mulberry32(seed ^ 0x9e3779b9);
    this.genomes = [];
    this.fitness = new Float32Array(this.L);
    this.evals = new Float32Array(this.L);
    this.version = new Float32Array(this.L);
    this.origin = []; // which instinct (or 'random' / 'child') each lineage came from
    this.round = 0;
    this.history = []; // per-round stats, for the lab notebook and the learning test
    this.genomeData = new Float32Array(GENOME_TEXELS * 4 * this.L);
    this.cdfData = new Float32Array(4 * this.L);
    const names = Object.keys(INSTINCTS);
    for (let i = 0; i < this.L; i++) {
      if (seedMode === 'random') {
        this.genomes.push(randomGenome(this.rand));
        this.origin.push('random');
      } else {
        const name = names[i % names.length];
        const base = genomeFromObject(INSTINCTS[name]);
        // Small variation so the population is not 4 clones.
        this.genomes.push(mutate(base, this.rand, 0.5, 0.05));
        this.origin.push(name);
      }
    }
    this.writeGenomeData();
    this.writeCdf();
  }

  writeGenomeData() {
    const d = this.genomeData;
    for (let i = 0; i < this.L; i++) {
      const g = this.genomes[i];
      const o = i * GENOME_TEXELS * 4;
      for (let k = 0; k < GENE_COUNT; k++) d[o + k] = g[k];
      d[o + 8] = this.version[i];
      d[o + 9] = 0;
      d[o + 10] = 0;
      d[o + 11] = 0;
    }
  }

  // Respawn distribution: softmax over fitness plus a uniform floor, stored as a cumulative sum.
  writeCdf() {
    const { L, cfg } = this;
    const w = new Float64Array(L);
    if (!this.enabled) {
      w.fill(1);
    } else {
      let fmax = -Infinity;
      for (let i = 0; i < L; i++) fmax = Math.max(fmax, this.fitness[i]);
      let sum = 0;
      for (let i = 0; i < L; i++) {
        w[i] = Math.exp((this.fitness[i] - fmax) / cfg.selectionTemperature);
        sum += w[i];
      }
      for (let i = 0; i < L; i++) w[i] = (1 - cfg.explorationFloor) * (w[i] / sum) + cfg.explorationFloor / L;
    }
    let total = 0;
    for (let i = 0; i < L; i++) total += w[i];
    let acc = 0;
    for (let i = 0; i < L; i++) {
      acc += w[i] / total;
      this.cdfData[i * 4] = i === L - 1 ? 1 : acc;
    }
  }

  /**
   * One breeding round.
   * @param {Float32Array} sums RGBA per lineage: R = sum of best progress at death, G = deaths, B = exits reached
   * @param {Float32Array} maxes RGBA per lineage: R = max best progress at death
   * @returns {object} round stats
   */
  breed(sums, maxes) {
    const { L, cfg } = this;
    let totalSum = 0;
    let totalCount = 0;
    let roundMax = 0;
    let exits = 0;
    for (let i = 0; i < L; i++) {
      const s = sums[i * 4];
      const c = sums[i * 4 + 1];
      const m = maxes[i * 4];
      totalSum += s;
      totalCount += c;
      exits += sums[i * 4 + 2];
      roundMax = Math.max(roundMax, m);
      if (c > 0) {
        const roundFitness = s / c + cfg.maxBonus * m;
        // First evaluation replaces the inherited estimate; later ones are smoothed.
        const a = this.evals[i] === 0 ? 1 : cfg.fitnessSmoothing;
        this.fitness[i] = (1 - a) * this.fitness[i] + a * roundFitness;
        this.evals[i] += c;
      }
    }

    let replaced = 0;
    if (this.enabled) {
      const order = Array.from({ length: L }, (_, i) => i).sort((a, b) => this.fitness[b] - this.fitness[a]);
      const top = order.slice(0, Math.max(2, Math.floor(L / 2)));
      const want = Math.floor(L * cfg.replaceFraction);
      for (let k = order.length - 1; k >= L / 2 && replaced < want; k--) {
        const i = order[k];
        if (this.evals[i] < cfg.minEvals) continue;
        const pa = this.tournament(top);
        let pb = this.tournament(top);
        if (pb === pa) pb = this.tournament(top);
        const child = mutate(crossover(this.genomes[pa], this.genomes[pb], this.rand), this.rand, cfg.mutationRate, cfg.mutationSigma);
        this.genomes[i] = child;
        this.fitness[i] = 0.5 * (this.fitness[pa] + this.fitness[pb]);
        this.evals[i] = 0;
        this.version[i] += 1;
        this.origin[i] = 'child';
        replaced++;
      }
    }
    this.writeGenomeData();
    this.writeCdf();

    let best = 0;
    let bestIndex = 0;
    for (let i = 0; i < L; i++)
      if (this.fitness[i] > best) {
        best = this.fitness[i];
        bestIndex = i;
      }
    const stats = {
      round: this.round++,
      deaths: totalCount,
      meanDeathProgress: totalCount > 0 ? totalSum / totalCount : 0,
      roundMax,
      exits,
      bestFitness: best,
      bestLineage: bestIndex,
      bestGenome: this.genomes[bestIndex].slice(),
      replaced,
    };
    this.history.push(stats);
    return stats;
  }

  tournament(pool) {
    let best = pool[Math.floor(this.rand() * pool.length)];
    for (let t = 1; t < this.cfg.tournament; t++) {
      const c = pool[Math.floor(this.rand() * pool.length)];
      if (this.fitness[c] > this.fitness[best]) best = c;
    }
    return best;
  }

  // Population-mean genome, weighted by respawn probability: what the swarm "is" right now.
  meanGenome() {
    const out = new Array(GENE_COUNT).fill(0);
    let prev = 0;
    for (let i = 0; i < this.L; i++) {
      const p = this.cdfData[i * 4] - prev;
      prev = this.cdfData[i * 4];
      for (let k = 0; k < GENE_COUNT; k++) out[k] += p * this.genomes[i][k];
    }
    return out;
  }
}
