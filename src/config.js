// All tuning numbers live here (GDD working rule: "Keep all tuning numbers in one config.js").
// Values are first guesses to tune in playtests, not measured facts.

export const CONFIG = {
  // Simulation clock. The sim runs a fixed number of ticks per second regardless of frame rate.
  ticksPerSecond: 30,
  maxTicksPerFrame: 8, // safety cap so a slow frame cannot spiral

  // Unit capacity tiers: side length of the square unit texture (capacity = side * side).
  unitTiers: { low: 512, mid: 724, high: 1024 }, // 262K, 524K, 1.05M
  defaultTier: 'low',
  startingUnits: 16384, // live units at the start of a run (the economy will raise this later)

  maze: {
    baseSize: 128, // maze 1 is 128 x 128
    growth: 1.25, // size grows about 25% per clear
    maxSize: 1000,
    wallChance: 0.5, // initial noise fill
    caPasses: 5, // classic cave rule passes
    caWallThreshold: 5, // a cell becomes wall if this many of its 8 neighbours are wall
    spawnDepth: 4, // columns of open spawn gate on the left edge
    spawnHeightFrac: 0.25, // fraction of the maze height that is the spawn gate
    exitDepth: 3, // columns of exit zone on the right edge
    exitHeightFrac: 0.08,
    routeWallCost: 6, // cost of carving a wall cell when guaranteeing an open route
    // Dijkstra step costs used for the progress (fitness) map; never shown to units.
    progressCost: { open: 1, soft: 4, hard: 14, turret: 14 },
    hp: { soft: 3, hard: 12, turret: 20 },
    // Per-maze difficulty. Index = maze number - 1; the last entry repeats.
    levels: [
      { turrets: 0, hardFrac: 0.0 },
      { turrets: 2, hardFrac: 0.05 },
      { turrets: 4, hardFrac: 0.1 },
      { turrets: 6, hardFrac: 0.15 },
      { turrets: 10, hardFrac: 0.2 },
      { turrets: 14, hardFrac: 0.22 },
      { turrets: 18, hardFrac: 0.25 },
      { turrets: 24, hardFrac: 0.3 },
      { turrets: 28, hardFrac: 0.3 },
      { turrets: 34, hardFrac: 0.32 },
      { turrets: 40, hardFrac: 0.35 },
      { turrets: 48, hardFrac: 0.35 },
    ],
  },

  // Fields (gather CA on the GPU)
  fields: {
    exitScentDecay: 0.96, // per open cell
    exitScentRange: 48, // cells; beyond this the scent is too faint to sense (main difficulty knob)
    pheromoneEvaporation: 0.985, // per tick
    pheromoneDiffusion: 0.15, // share blended with the 4 neighbours each tick
    threatDecay: 0.8, // turret threat fades this much per open cell
  },

  units: {
    speed: 0.35, // cells per tick at Speed level 0
    lookDistance: 1.0, // cells ahead used for sensing candidate directions
    maxEnergy: 600, // ticks of life when only moving (20 s)
    moveCost: 1,
    digCost: 1.5,
    maxHp: 1,
    digStrength: 0.15, // HP removed per tick of digging (Jaws level 0)
    hardDigFactor: 0.25, // hard tissue and turrets dig slower without Jaws
    layAmount: 0.05, // pheromone per tick at lay gene 1.0
  },

  turrets: {
    maxTurrets: 64, // size of the turret state texture
    sentinel: { range: 10, period: 1.0, blastRadius: 1.6, damage: 1.0 },
    pulse: { range: 9, period: 3.0, speed: 6.0, width: 0.8, damage: 0.12 },
  },

  evolution: {
    lineages: 256,
    breedInterval: 2.0, // seconds of sim time between breeding rounds
    replaceFraction: 0.125, // share of lineages replaced each round
    minEvals: 8, // deaths a lineage needs before it can be replaced
    fitnessSmoothing: 0.3, // EMA weight of the newest round
    maxBonus: 0.25, // weight of a lineage's best death progress, on top of its mean
    tournament: 3,
    mutationRate: 0.35, // chance per gene
    mutationSigma: 0.12, // relative to the gene's range
    selectionTemperature: 0.06, // softmax temperature for respawn picks
    explorationFloor: 0.15, // share of respawns spread uniformly across lineages
  },

  // How often (ticks) the CPU checks the GPU for a unit at the exit.
  winCheckInterval: 6,

  // Winner-path replay (src/render/pathRecorder.js) and the Night view's transitions.
  replay: {
    samplePeriod: 8, // ticks between path samples; a unit moves at most ~3 cells in that time
    seconds: 4, // default replay length when no run controller decides it
    flipSeconds: 1.8, // tile-flip transition between mazes
  },
};

// Size of maze number n (1-based).
export function mazeSize(n) {
  const m = CONFIG.maze;
  return Math.min(m.maxSize, Math.round(m.baseSize * Math.pow(m.growth, n - 1)));
}

export function mazeLevel(n) {
  const lv = CONFIG.maze.levels;
  return lv[Math.min(lv.length - 1, n - 1)];
}
