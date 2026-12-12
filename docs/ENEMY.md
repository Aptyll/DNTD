# The Architect: the maze-side AI

The maze fights back. The Architect watches what the swarm does, grows turrets and membranes
where they hurt it most, and learns from what worked. The swarm evolves against the maze while the
maze learns against the swarm. Code: `src/enemy/`. All tuning: `CONFIG.architect` in `src/config.js`.

## What it does, every 3 seconds

1. **Observe.** A GPU scatter pass adds every unit into a 32 x 32 sector grid each tick: presence,
   kills (weighted by how far the victim had got), digging (also weighted by progress) and starvation
   deaths. The CPU reads this 32 x 32 texture once a cycle (4 KB), plus the 64-texel turret state and a
   probe of its membrane cells.
2. **Credit.** Kills in a sector are split between the live turrets covering it. A membrane earns the
   digging it absorbs in its sector (`wallDigValue`) plus a small share of the kills there (`wallKillShare`).
3. **Learn.** Each build remembers the sector features it was placed on. For its first
   `samplesPerBuild` cycles it reports its value per unit of cost to a linear model for its action
   (Sentinel, Pulse, membrane). The model is fitted by recursive least squares with forgetting, so it
   follows a swarm that keeps changing (`src/enemy/learner.js`).
4. **Plan.** For every allowed sector and action it scores `prediction + explore x uncertainty`
   (LinUCB), then builds the best options it can afford, or saves up for the best one. Upgrades
   (+25% range, HP refill) are scored from a turret's observed kill rate; they are data-driven, not learned.
5. **Build.** It picks concrete cells from a fresh read of the sector: a turret grows out of a wall
   next to open ground (or sprouts on open ground if the swarm dug the area flat); a membrane fills up to
   5 open cells across the narrowest point. The build shows as a telegraph for 1.5 s, then lands.

Why this learner: a run gives it a few hundred samples at most, so it needs a model that learns from
tens of samples. Nine weights per action are also something a viewer can read: the debug HUD shows
them (for example `sentinel heat+1.7 dig+1.1` = "it now puts sentinels where units dig").

### Features (per sector)

| feature | meaning |
|---|---|
| bias | constant |
| heat | units present (slow memory, half-life 9 s), relative to the hottest sector |
| progress | how close the sector is to the exit (static map) |
| kills | progress-weighted kills already happening there |
| dig | progress-weighted digging there |
| covered | how many turrets already cover it |
| choke | how little open ground the sector has (narrow corridors) |
| surge | presence rising fast (a new route opening) |
| lost | starvation deaths (units wandering in dead ends) |

It starts from an instinct, like the swarm: "build where the swarm is" (`instinct` in the config).
Without it the first builds are random and it wastes its early budget.

## Fairness rules (all in `CONFIG.architect`)

- **Budget.** Income `incomeBase x (1 + incomePerMaze x (maze - 1))` per second; costs per action.
- **Caps.** Turrets and membranes alive per maze (`maxTurrets`, `maxWalls`), and the 64 turret slots shared with the maze's own turrets.
- **No camping.** No builds within `spawnBuffer` of the spawn gate or `exitBuffer` of the exit.
- **Telegraph.** Every build is visible for `telegraphSeconds` before it is real.
- **No crushing.** The GPU refuses a membrane or a turret on a cell with a unit in it, or in a zone.
- **Everything is diggable.** Membranes are hard tissue (`wallHp` 8, dug 4x slower), turrets too.
- **Mercy.** Income shrinks towards `mercyFloor` while the swarm's recent mean progress is below
  `mercyTarget`. This is dynamic difficulty: the better the swarm plays, the harder the maze pushes.
  It is the main knob against the Architect out-learning the swarm.

## Visual cues (no text)

Drawn by `src/enemy/architectView.js` over any view, in danger coral `#ff6d60`; key G toggles them.

- **Gaze:** a faint breathing haze over the sectors it currently values most. You see where it is looking before it builds.
- **Telegraph:** a ring closing onto the site for 1.5 s.
- **Landing:** a short ring burst.
- **Ownership:** thin rings on its turrets (one more per upgrade level, brighter while killing) and on membrane cells.

The Night renderer can replace this file; it only needs `architect.pending`, `architect.brain.structures`,
`architect.brain.attention` (32 x 32, 0 to 1) and the `intent` / `build` events.

## Interfaces

```js
const architect = new Architect(sim, { seed, policy: 'learn' }); // 'learn' | 'heat' | 'random'
architect.enabled = true;
architect.on('intent', (b) => {});  // decided; lands at b.landTick
architect.on('build', (b) => {});   // landed
architect.on('cycle', (stats) => {}); // budget, mercy, kills, weights
architect.save() / architect.load(data); // learned weights, for persistence between runs
```

It hooks itself to the simulation's new `tick` and `maze` events. The simulation gained two general
methods it uses: `applyCellEdits(edits)` (GPU-checked cell edits) and `setTurret(slot, def)`.
URL: `architect=learn|heat|random|off` (default learn).

## Test results

### Node, toy swarm (`node tools/test-architect.mjs`, under a second)

The toy is a stand-in built on a real maze, not the simulation: presence follows the guaranteed route
and thins with progress, turrets kill in proportion to traffic. It checks the brain's logic.

- Learner recovers known weights; uncertainty shrinks with data.
- Harm added over 6 seeds: learning 726K, greedy "build where it is hottest" 607K, random 69K.
- When the toy swarm "learns to dodge turrets" halfway (turrets stop killing, membranes start paying),
  the learner's membrane share rises from about 65% to 87% of builds. But in that phase the greedy
  baseline still does better (209K vs 191K harm). Likely cause: kills that membranes cause are
  credited to turrets covering the same sector, so it keeps rebuilding and upgrading turrets for a while.
- Fairness rules hold (no builds in buffers, caps respected).

### Real simulation (`node tools/learning-test.mjs --conditions a,e,g [--extra "maze=3"]`)

16,384 units, instincts + evolution, 180 s of sim time, seeds 4 to 6. Means of the three seeds
(per-seed tables in `tools/results/learning-2026-12-12T23-*.json`):

| maze | architect | clears (of 3) and times (s) | mean progress last 60 s | exits/min last 60 s |
|---|---|---|---|---|
| 1 | off | 3: 35 / 46 / 30 | 0.61 | 5,990 |
| 1 | learning | 3: 40 / 48 / 36 | 0.54 | 6,190 |
| 1 | random | 3: 33 / 45 / 32 | 0.48 | 4,690 |
| 3 | off | 3: 153 / 102 / 93 | 0.36 | 15 |
| 3 | learning | 2: none / 90 / 86 | 0.32 | 17 |
| 3 | random | 3: 166 / 98 / 104 | 0.36 | 42 |

What this shows, honestly:

1. **It makes the game a bit harder, and stays beatable.** Mean progress drops by 0.05 to 0.07 with
   the learning Architect, and one of three maze-3 runs did not clear in 180 s. All other runs cleared.
2. **Learning does not yet clearly beat random placement in the real game.** Random hurt more on
   maze 1, learning hurt more on maze 3. With 3 seeds and about 60 decisions per run, the difference
   is inside the noise. Exits per minute vary a lot between seeds.
3. **The swarm digs fast.** Crowds flatten whole regions near the spawn gate and dig through
   membranes and turrets within seconds. Soft membranes vanished almost at once, which is why
   membranes are now hard tissue and turrets can sprout on open ground.
4. **Bugs the test caught:** the first version kept ordering turrets in sectors that had been dug
   flat and built almost nothing; kills near the spawn gate (which cost the swarm nothing) made it
   chase the wrong sectors until kills were weighted by progress.

## Known limits and next steps

- Credit assignment between turrets and membranes is approximate (see the toy result above).
- 180 s runs are short for the learner; across a 10-minute run (and across runs, via `save()`)
  it gets more samples. Whether it then pulls ahead of random is untested.
- The learned weights reset when the page reloads. Keeping them between runs ("the maze remembers
  you") is a design choice for the meta loop, not wired yet.
- Real-GPU cost: one extra scatter pass over all units per tick (like the deposit pass) and a
  32 x 32 readback every 3 s. Not measured on a real GPU.
