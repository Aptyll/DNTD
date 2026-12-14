// All tuning numbers live here (GDD working rule: "Keep all tuning numbers in one config.js").
// Values are first guesses to tune in playtests, not measured facts.

export const CONFIG = {
  // Simulation clock. The sim runs a fixed number of ticks per second regardless of frame rate.
  ticksPerSecond: 30,
  maxTicksPerFrame: 8, // safety cap so a slow frame cannot spiral

  // Unit capacity tiers: side length of the square unit texture (capacity = side * side).
  unitTiers: { mobile: 362, low: 512, mid: 724, high: 1024 }, // 131K, 262K, 524K, 1.05M
  defaultTier: 'low',

  // Automatic quality (src/render/quality.js). Touch devices get the 'mobile' profile.
  // First guesses: not measured on a real phone.
  quality: {
    mobile: { tier: 'mobile', maxPixelRatio: 1.5, minPixelRatio: 0.6, adaptive: true },
    high: { tier: null, maxPixelRatio: 2, minPixelRatio: 1, adaptive: true }, // tier null = defaultTier
    lowFps: 40, // a 2 s window below this lowers the resolution one step
    highFps: 57, // three windows in a row above this raise it one step
    stepDown: 0.8,
    stepUp: 1.15,
  },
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
    maxTurrets: 1024, // turret slots (state texture is texWidth x maxTurrets / texWidth)
    texWidth: 64,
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

  // Living tissue (WORLD_FRAG): tunnels the swarm dug grow back as soft tissue once traffic has
  // left them. Undoes the "dig everything flat" march, so routes must be held, not just opened.
  regrowth: {
    enabled: true,
    chance: 0.01, // per tick per eligible cell (about 3 s on average at 30 ticks/s)
    minWalls: 4, // of 8 neighbours that must be wall (tunnels and edges heal, open plains do not)
    quietPheromone: 0.3, // cells with more pheromone than this count as a used road and stay open
  },

  // Maze events (src/enemy/events.js): moments that swing the fight one way or the other.
  // Telegraphed, then active for a moment inside a circle. Which event comes is weighted by
  // how the fight is going: a stalled swarm is more likely to get a quake, a surging one a bloom.
  events: {
    enabled: true,
    firstSeconds: 14, // first event this long after a maze starts
    gapSeconds: [16, 28], // random gap between events
    telegraphSeconds: 2.0,
    activeSeconds: 1.2,
    radius: { base: 7, perWidth: 0.035 }, // cells: base + perWidth * maze width
    quakeChance: 0.12, // per tick per tissue cell inside the circle while active
    bloomChance: 0.1, // per tick per dug-out cell inside the circle while active
    stallSeconds: 12, // front flat (within 0.04) this long counts as stalled
  },

  // The Architect: the maze-side AI that grows turrets and membranes in reaction to the swarm
  // (src/enemy/, docs/ENEMY.md). First guesses, tuned against the learning test.
  architect: {
    enabled: true,
    learn: true, // false = same budget and rules, but sites picked at random (control group)
    sectors: 32, // the maze is watched as a sectors x sectors heat grid
    cycleSeconds: 2.5, // observe, credit, learn and plan this often (sim seconds)
    telegraphSeconds: 1.5, // a build is visible as a seed this long before it becomes real
    // Budget ("matter"). Income per second = base * (1 + perMaze * (maze - 1)) * mercy multiplier.
    startBudget: 15,
    incomeBase: 3,
    incomePerMaze: 0.5,
    cost: { sentinel: 1, pulse: 1.2, wall: 1.5, upgrade: 2 },
    wallCells: 5, // open cells filled by one membrane (diggable)
    wallHard: true, // membranes are hard tissue (dug 4x slower); soft membranes vanish in seconds under a crowd
    wallHp: 8,
    // Membranes wither after this many seconds (they crumble to open ground), so the Architect's
    // walls come and go instead of piling up until the swarm suffocates. Emergency ones go faster.
    wallLifetime: 30,
    // Upkeep: every standing structure costs matter per second. When the budget runs dry, the
    // weakest turrets wither (at most witherShare of them per cycle). With mercy tied to the
    // swarm's front this makes a predator-prey loop: a crushed swarm starves the Architect, its
    // turrets wither, the swarm pushes out, income returns and the turrets grow back.
    upkeep: { turret: 0.035, wall: 0.05 },
    // Director (dynamic difficulty, like an AI director in other games): the swarm's front is
    // expected to follow a pace line from start to 1.0 over seconds (+ perMaze each maze). Ahead of
    // the line the Architect earns more (boost); behind it, income fades out (behind = gap at which
    // it is zero) and its weakest turrets withdraw (retreatShare per cycle). Pushes and pull-backs
    // around the line are the tug of war; the line keeps a run from stalling or running away.
    director: { enabled: true, start: 0.3, seconds: 70, perMaze: 15, boost: 1.6, behind: 0.15, retreatGap: 0.1, retreatShare: 0.1 },
    witherShare: 0.08,
    maxBuildsPerCycle: 3,
    maxTurrets: { base: 40, perMaze: 2 }, // without turretDensity: base + perMaze * (n - 1); with it, base is the minimum
    // Towers at scale: turrets alive = maze area x turretDensity (maze 1: ~75, maze 4: ~280, a
    // 1000 x 1000 maze: all 1024 slots). Placed in bulk from a GPU site map (architectGpu.js):
    // wall cells beside the swarm's roads, in the sectors the learner values most.
    turretDensity: 1 / 220,
    maxTurretBuilds: 10, // turrets placed per cycle at most (on top of membranes and upgrades)
    siteSpacing: 3.5, // cells between turrets at least
    minSiteProgress: 0, // no turrets in sectors closer to the spawn than this (progress 0..1). 0.3 was tried: 2 mazes per 10 min instead of 2.7, too hard
    bandShare: 0.16, // most of the turret cap in any tenth of the way to the exit (defence in depth, no cordons)
    trafficWeight: 0.8, // how much local traffic (pheromone next to the site) adds to the sector value
    progressWeight: 0.8, // how much closeness to the exit adds (a cordon at the spawn gate traps the swarm and is no fun)
    siteBlocks: 128, // the site map has up to siteBlocks x siteBlocks blocks (one best site each)
    maxWalls: { base: 8, perMaze: 3 }, // membranes alive
    maxUpgrade: 2, // upgrade levels per turret, each +rangeGain range and an HP refill
    rangeGain: 0.25,
    // Fairness: no building this close to the spawn gate or the exit (fraction of maze width).
    spawnBuffer: 0.25,
    exitBuffer: 0.1,
    turretSpacing: 1.5, // sectors between architect turrets (Chebyshev)
    // Mercy (dynamic difficulty): income shrinks while the swarm's recent mean progress is below
    // mercyTarget, down to mercyFloor at mercyZero. Keeps the Architect from out-learning the swarm.
    // Measured on the swarm's front (furthest sector it holds), not on mean progress at death:
    // with thousands of units most die near the spawn gate, which kept mercy on all the time.
    mercyTarget: 0.5,
    mercyZero: 0.3,
    mercyFloor: 0.15,
    // Learner (per action: linear value model fitted by recursive least squares with forgetting).
    forgetting: 0.97, // per sample; lower = adapts faster to a changing swarm, noisier
    prior: 4.0, // initial uncertainty (larger = trusts early samples more)
    explore: 0.2, // UCB bonus weight; 0 = greedy (the toy test liked 0 to 0.3)
    samplesPerBuild: 6,
    blockedCycles: 10, // cycles a sector is skipped for an action after no site could be found there // cycles a structure keeps reporting its value to the learner
    heatHalfLife: 9, // seconds: how fast the sector heat memory fades
    surgeHalfLife: 3, // seconds: short memory used to spot new routes
    wallDigValue: 0.02, // value of one unit-second of digging absorbed by a membrane, in kills
    // Starting weights per action (feature name -> weight); learning adjusts them from here.
    instinct: {
      sentinel: { heat: 1.2 },
      pulse: { heat: 1.0 },
      wall: { heat: 0.6, choke: 0.2 },
    },
    wallKillShare: 0.1, // share of the kills in its sector a membrane is credited with (it holds units in place)
    // Alarm: when the swarm's front (furthest sector with units in it) crosses a threshold, the
    // Architect panics: an instant budget grant and scripted emergency builds just ahead of the
    // front, allowed closer to the exit, with a shorter telegraph. A threshold re-arms once the
    // front falls back below it by rearmDrop, so every new surge meets a new defence.
    alarm: {
      enabled: true,
      thresholds: [0.6, 0.75, 0.88],
      rearmDrop: 0.12,
      grant: { base: 10, perMaze: 4 }, // matter added per alarm: base + perMaze * (maze - 1)
      builds: 4, // emergency orders per alarm without a site map (membranes and sentinels)
      extraTurretFrac: 0.25, // turret cap rises by this share while an alarm is fresh
      turrets: 16, // emergency turrets per alarm (a gauntlet on the road ahead of the front)
      walls: 2, // emergency membranes per alarm
      extraWalls: 4,
      cycles: 4, // how many cycles an alarm stays fresh
      ahead: [0.0, 0.18], // progress window ahead of the front where emergency builds go
      exitBuffer: 0.035, // emergency builds may go this close to the exit (fraction of width)
      telegraphSeconds: 0.8,
      wallLifetime: 15, // emergency membranes are panic builds
      frontPresence: 0.3, // units present (slow-ish mean) for a sector to count as reached
      // Purge: each alarm also sends a wave out from the exit that sweeps up to just past the
      // front. Cells its front passes kill their units with this chance, which shrinks with every
      // purge on the same maze (the maze tires), so a persistent swarm always gets through.
      purge: { chance: 0.85, decay: 0.7, seconds: 1.3, margin: 6 },
    },
  },

  // Units are drawn as square cells snapped to a lattice of perCell x perCell per maze cell,
  // like a cellular automaton (src/render/nightView.js). gap: share of a lattice cell left empty
  // between neighbours when zoomed in far enough to see it.
  unitLattice: { perCell: 3, gap: 0.16 },

  // How often (ticks) the CPU checks the GPU for a unit at the exit.
  winCheckInterval: 6,

  // Winner-path replay (src/render/pathRecorder.js) and the Night view's transitions.
  replay: {
    // Ticks between path samples. A step must stay within 7 cells per axis: 8 ticks at the
    // maximum Speed trait (0.35 x 1.75 cells per tick) is 4.9 cells.
    samplePeriod: 8,
    historyBudgetMB: 128, // cap for path history at the tier's full unit capacity (see docs/RENDERING.md)
    seconds: 4, // default replay length when no run controller decides it
    flipSeconds: 1.8, // tile-flip transition between mazes
  },

  // Economy and safe zone (src/economy/). Starting guesses from the GDD, to tune in playtests.
  economy: {
    startingEnergy: 150,
    harvestInterval: 0.5, // seconds of sim time between GPU income readbacks (walls dug, turrets killed)
    rewards: {
      // Per wall cell dug. The GDD guessed 1 and 4, but a 16K swarm digs thousands of cells a
      // minute and that drowned every other source (tools/economy-check.mjs), hence 50x less.
      soft: 0.02,
      hard: 0.08,
      turretPerMaze: 150, // bounty per maze turret destroyed, times maze number
      architectTurretPerMaze: 6, // per Architect turret destroyed (there are hundreds), times maze number
      clearPerMaze: 100, // per maze cleared, times maze number
      fastClearSeconds: 60,
      fastClearMult: 1.5,
    },
    // Generator types. Income is linear in level while upgrade cost grows geometrically, so
    // each upgrade pays back more slowly (the GDD's diminishing returns).
    generators: {
      basic: { name: 'Generator', incomePerLevel: 2, buildCost: 100, upgradeCost: 120, upgradeGrowth: 1.6, maxLevel: 5 },
      tier2: { name: 'Reactor', incomePerLevel: 7, buildCost: 450, upgradeCost: 520, upgradeGrowth: 1.6, maxLevel: 5 },
      tier3: { name: 'Lattice', incomePerLevel: 20, buildCost: 1500, upgradeCost: 1700, upgradeGrowth: 1.6, maxLevel: 5 },
    },
    payoutInterval: 2.0, // generators pay out in visible pulses this often (seconds)
    grid: 3, // safe zone is a grid x grid layout of plots
    plots: 4, // how many generators can stand at once (meta upgrades may raise it)
    safeZoneFrac: 0.34, // safe zone side as a fraction of maze height
    sendUnits: { batch: 4096, baseCost: 60, purchaseGrowth: 1.12, mazeGrowth: 0.1 },
    traits: {
      maxLevel: 5,
      baseCost: 80,
      costGrowth: 1.7,
      speedPerLevel: 0.15, // +15% speed
      armorPerLevel: 1, // +1 HP
      jawsDigPerLevel: 0.6, // +60% dig strength
      jawsHardPerLevel: 0.15, // hard tissue and turrets dig closer to full speed
      staminaPerLevel: 0.25, // +25% energy
      voicePerLevel: 0.5, // +50% pheromone laid
    },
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
