// Behavior-weight genome: the first genome type from the GDD. Eight numbers per lineage that
// weight how a unit scores its candidate directions. Pure JS, testable in Node.

export const GENES = [
  { key: 'seek', label: 'Seek (exit scent)', min: 0, max: 3 },
  { key: 'flock', label: 'Flock (follow trails)', min: -1, max: 3 },
  { key: 'flee', label: 'Flee (avoid threat)', min: 0, max: 3 },
  { key: 'hug', label: 'Hug (follow right wall)', min: 0, max: 3 },
  { key: 'dig', label: 'Dig (prefer walls)', min: 0, max: 2 },
  { key: 'wander', label: 'Wander (noise)', min: 0, max: 2 },
  { key: 'persist', label: 'Persist (keep heading)', min: 0, max: 2 },
  { key: 'lay', label: 'Lay trail', min: 0, max: 2 },
];
export const GENE_COUNT = GENES.length; // 8, packed into two RGBA texels

// Hand-made starting brains (GDD: "Instincts").
// Retuned after the first learning test (docs/LEARNING_TEST.md): the first versions turned and
// dithered too much (low persist, almost no digging) and started worse than random genomes.
export const INSTINCTS = {
  seek: { seek: 2.0, flock: 0.1, flee: 0.8, hug: 0.4, dig: 0.6, wander: 0.3, persist: 1.0, lay: 0.6 },
  hug: { seek: 0.6, flock: 0.0, flee: 0.8, hug: 1.6, dig: 0.4, wander: 0.3, persist: 0.9, lay: 0.4 },
  flock: { seek: 0.6, flock: 1.2, flee: 0.6, hug: 0.4, dig: 0.6, wander: 0.4, persist: 1.0, lay: 1.2 },
  flee: { seek: 0.8, flock: 0.1, flee: 2.0, hug: 0.5, dig: 0.5, wander: 0.3, persist: 1.0, lay: 0.6 },
};

export function genomeFromObject(obj) {
  return GENES.map((g) => obj[g.key] ?? 0);
}

export function clampGene(i, v) {
  const g = GENES[i];
  return Math.max(g.min, Math.min(g.max, v));
}

export function randomGenome(rand) {
  return GENES.map((g) => g.min + rand() * (g.max - g.min));
}

function gaussian(rand) {
  const u = Math.max(1e-9, rand());
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function mutate(genome, rand, rate, sigma) {
  return genome.map((v, i) => {
    if (rand() >= rate) return v;
    const g = GENES[i];
    return clampGene(i, v + gaussian(rand) * sigma * (g.max - g.min));
  });
}

export function crossover(a, b, rand) {
  return a.map((v, i) => (rand() < 0.5 ? v : b[i]));
}
