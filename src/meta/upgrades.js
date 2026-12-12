// Meta progression tuning: research upgrades bought between runs with research points.
// Kept beside the meta code (not in src/config.js) so parallel work on config.js does not collide;
// move it into CONFIG once the jam build settles. All numbers are first guesses for playtests.

export const META = {
  // Research points earned at the end of a run.
  research: {
    perRun: 1, // just for finishing a run
    perClear: 2, // flat per maze cleared
    perMazeNumber: 1, // plus the maze number, so later mazes are worth more
    progressBonus: 4, // up to this much for best progress on the unfinished maze
  },
  runSeconds: 600, // 10-minute run
  replaySeconds: 4, // winner replay after each clear (real time, run clock paused)
  baseGenomeSlots: 0, // saved brains need the Cryo upgrade
  seededShare: 0.75, // share of lineages filled from a saved brain at run start (rest are instincts)
};

// Upgrade definitions. `effect(level)` returns this upgrade's contribution to bonuses().
// `requires` lists upgrade ids that need at least level 1 first.
// Icons are names from src/run/icons.js.
export const UPGRADES = [
  {
    id: 'reserve',
    icon: 'battery',
    name: 'Energy reserve',
    describe: (lv) => `Start each run with +${lv * 50} energy`,
    maxLevel: 5,
    cost: (lv) => Math.round(8 * Math.pow(1.7, lv)),
    effect: (lv) => ({ startingEnergy: lv * 50 }),
  },
  {
    id: 'efficiency',
    icon: 'gear',
    name: 'Efficient generators',
    describe: (lv) => `Generators cost ${Math.round(lv * 8)}% less`,
    maxLevel: 4,
    cost: (lv) => Math.round(12 * Math.pow(1.8, lv)),
    effect: (lv) => ({ generatorCostMult: Math.pow(0.92, lv) }),
  },
  {
    id: 'brood',
    icon: 'swarm',
    name: 'Larger brood',
    describe: (lv) => `Start with ${Math.round(lv * 25)}% more units`,
    maxLevel: 4,
    cost: (lv) => Math.round(10 * Math.pow(1.75, lv)),
    effect: (lv) => ({ startingUnitsMult: 1 + lv * 0.25 }),
  },
  {
    id: 'gen2',
    icon: 'gen2',
    name: 'Second generator type',
    describe: () => 'Unlock the second generator type',
    maxLevel: 1,
    requires: ['efficiency'],
    cost: () => 30,
    effect: (lv) => ({ unlockedGenerators: lv ? ['tier2'] : [] }),
  },
  {
    id: 'gen3',
    icon: 'gen3',
    name: 'Third generator type',
    describe: () => 'Unlock the third generator type',
    maxLevel: 1,
    requires: ['gen2'],
    cost: () => 70,
    effect: (lv) => ({ unlockedGenerators: lv ? ['tier3'] : [] }),
  },
  {
    id: 'cryo',
    icon: 'cryo',
    name: 'Cryo storage',
    describe: (lv) => `Save ${lv} evolved brain${lv === 1 ? '' : 's'} to start future runs from`,
    maxLevel: 3,
    cost: (lv) => Math.round(15 * Math.pow(2, lv)),
    effect: (lv) => ({ genomeSlots: lv }),
  },
];

export const UPGRADE_BY_ID = Object.fromEntries(UPGRADES.map((u) => [u.id, u]));

/** Neutral bonuses with no research bought. Generator ids are placeholders until the economy names them. */
export function baseBonuses() {
  return {
    startingEnergy: 0,
    generatorCostMult: 1,
    startingUnitsMult: 1,
    unlockedGenerators: ['basic'],
    genomeSlots: META.baseGenomeSlots,
  };
}

/** Combine every upgrade's effect: numbers add, *Mult multiply, arrays concatenate. */
export function computeBonuses(levels) {
  const out = baseBonuses();
  for (const u of UPGRADES) {
    const lv = levels[u.id] || 0;
    if (!lv) continue;
    for (const [k, v] of Object.entries(u.effect(lv))) {
      if (Array.isArray(v)) out[k] = [...out[k], ...v];
      else if (k.endsWith('Mult')) out[k] *= v;
      else out[k] += v;
    }
  }
  return out;
}

/** Research points for a finished run. */
export function researchForRun({ mazesCleared, firstMaze = 1, lastProgress = 0 }) {
  const r = META.research;
  let pts = r.perRun;
  for (let i = 0; i < mazesCleared; i++) pts += r.perClear + r.perMazeNumber * (firstMaze + i);
  pts += Math.floor(r.progressBonus * Math.max(0, Math.min(1, lastProgress)));
  return pts;
}
