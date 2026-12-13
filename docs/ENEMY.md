# The Architect: the maze-side AI

The maze fights back. The Architect watches what the swarm does, grows turrets (by the dozen, up to
hundreds on bigger mazes) and membranes where they hurt it most, and learns from what worked. The
swarm evolves against the maze while the maze learns against the swarm. Code: `src/enemy/`. All
tuning: `CONFIG.architect`, `CONFIG.regrowth` and `CONFIG.events` in `src/config.js`.

## The tug of war (Dec 13 update)

Noah's feedback: runs were a slow, predictable win, and three towers against tens of thousands of
units felt weak. What changed:

- **Towers at scale.** Turret slots went from 64 to 1,024 (`turrets.maxTurrets`, a 64 x 16 state
  texture). Turret damage is now a scatter pass (one point sprite per turret stamps its blast or ring
  into a damage texture) instead of a loop over all turrets in every maze cell, so cost grows with
  turrets, not turrets x cells. The cap is the maze area x `turretDensity` (maze 1 about 75, maze 3
  about 180, a 1000 x 1000 maze all 1,024). Turrets are cheap (1 matter) and income is higher.
- **Placement from a GPU site map.** Each cycle a pass finds, per block of cells (up to 128 x 128
  blocks), the best wall cell beside open ground, scored by the swarm's trail on the cells around it.
  The CPU scores every site by the learned value of its sector for the better turret type, plus local
  traffic (`trafficWeight`) and closeness to the exit (`progressWeight`), and picks up to
  `maxTurretBuilds` with `siteSpacing` cells between turrets. **Defence in depth:** at most `bandShare`
  of the cap in any tenth of the route, because a single cordon near the spawn trapped the swarm for good.
- **Alarm.** When the swarm's front (furthest sector with units in it) crosses 0.6, 0.75 or 0.88 of
  the way, the Architect gets a grant and builds a gauntlet (up to 16 turrets and 2 big membranes)
  on the road just ahead of the front, with a short telegraph. It also sends a **purge wave** from the
  exit to just past the front: cells its edge passes kill their units with a chance that shrinks with
  every purge on the same maze (0.85, x0.7 each time). A threshold re-arms when the front falls back.
- **Structures come and go.** Membranes wither after 30 s (emergency ones 15 s). Every structure
  costs upkeep; when the budget runs dry the weakest turrets wither.
- **Director (pace line).** The front is expected to follow a line from 0.3 to 1.0 over 70 s (+15 s
  per maze). Ahead of the line the Architect earns up to 1.6x; behind it income fades and it withdraws
  its weakest turrets (10% per cycle). This replaced mercy on mean progress at death (with thousands
  of units most die near the gate, so mercy was on almost all the time). It is dynamic difficulty, said
  plainly: the line keeps runs from stalling or running away; the swings around it are the fight.
- **Living maze.** Tunnels the swarm dug grow back as soft tissue once traffic leaves them
  (`regrowth`). **Maze events** every 16 to 28 s, telegraphed for 2 s: a *quake* (blue ripples)
  crumbles tissue near the front, more likely when the front has stalled; a *bloom* (closing coral
  ring) regrows dug-out ground on the swarm's road, more likely right after an alarm. Blooms only
  regrow dug cells, never the original corridors, so the maze cannot be sealed shut.
- **Swarm fix found on the way:** units laid trail inside the spawn gate, which was then the strongest
  trail in the maze, and once turrets hurt, flocking swarms stopped leaving the gate (10K of 16K units
  inside it). No trail is laid inside the gate any more.

Cues (no text, `architectView.js`): coral waves from the exit (purge, one echo per alarm level), a
small blue ring breathing at the swarm's front, quake and bloom telegraphs, rings shrinking onto
structures that wither, membrane rings fading with age.

### Measured (headless, `node tools/tension-test.mjs --seconds 600`, seeds 4 to 6, 16K units)

The test plays mazes back to back with the run loop off (no lab or replay pauses) and samples the
front every 2 s as the progress at the leading 0.5% of live units. A push-back = the front falls 0.15
below its peak (after reaching 0.35); a reversal = a direction change of more than 0.1.

| | mazes cleared per 10 min | clear time mean (s) | push-backs / min | reversals / min | alarms / min |
|---|---|---|---|---|---|
| main before (5 min runs, stalled on maze 4 each time) | 3 in 5 min, then stuck | 45 | 0.33 | 1.2 | 0 |
| this version | 2.7 | 117 (maze 1 about 60, maze 3 200 to 300) | 0.33 | 0.97 | 0.93 |

Honest reading:

1. **It is harder and busier, not measurably more back and forth by this metric.** Push-backs per
   minute did not rise. What did change: up to about 50 towers on maze 1 and about 150 on maze 3 at
   peak, tower counts swing (for example 45 -> 11 -> rebuilding within 30 s as the director withdraws
   and the alarm fires), alarms about once a minute, events every 20 s.
2. **The pace line is what keeps runs moving.** Without it, mass turrets stalled every seed on
   maze 2 or 3 with the front pinned near the gate (variants v1 to v7 in this thread).
3. **Maze 3+ is slow even with no towers.** With the director fully withdrawn (0 turrets) the swarm
   still took minutes on maze 3, and main already stalled on maze 4 with the Architect off. The swarm's
   navigation on big mazes (exit scent range 48 cells) is the next bottleneck, not the Architect.
4. Rejected: `minSiteProgress` 0.3 (no turrets on the spawn third): 2 mazes per 10 min, one seed
   stuck on maze 2 for 7 minutes.
5. Not measured: real-GPU frame cost of 1,024 turrets and the site map; how it feels to a person.

## What it does, every 2.5 seconds

1. **Observe.** A GPU scatter pass adds every unit into a 32 x 32 sector grid each tick: presence,
   kills (weighted by how far the victim had got), digging (also weighted by progress) and starvation
   deaths. The CPU reads this 32 x 32 texture once a cycle (4 KB), plus the 64 x 16 turret state, the site map and a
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
- **Caps.** Turrets alive = maze area x `turretDensity`; membranes `maxWalls`; 1,024 turret slots shared with the maze's own turrets.
- **No camping.** No builds within `spawnBuffer` of the spawn gate or `exitBuffer` of the exit.
- **Telegraph.** Every build is visible for `telegraphSeconds` before it is real.
- **No crushing.** The GPU refuses a membrane or a turret on a cell with a unit in it, or in a zone.
- **Everything is diggable.** Membranes are hard tissue (`wallHp` 8, dug 4x slower), turrets too.
- **Director.** See above; it replaces mercy (still in the code as the fallback when `director.enabled` is false).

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
architect.on('cycle', (stats) => {}); // budget, mercy, kills, weights, front, pace
architect.on('alarm', (a) => {});   // front crossed a threshold; a.purge = the wave
architect.on('wither', (list) => {}); // structures that withered (age, upkeep, director)
// src/enemy/events.js: new MazeEvents(sim, architect).on('telegraph' | 'start' | 'end', (ev) => {})
architect.save() / architect.load(data); // learned weights, for persistence between runs
```

It hooks itself to the simulation's new `tick` and `maze` events. The simulation gained two general
methods it uses: `applyCellEdits(edits)` (GPU-checked cell edits) and `setTurret(slot, def)`.
URL: `architect=learn|heat|random|off` (default learn), `events=0`, `regrow=0`, `alarm=0`, `director=0`, `threat=0.8`.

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

### Real simulation, before the Dec 13 update (`node tools/learning-test.mjs --conditions a,e,g [--extra "maze=3"]`)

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

- Credit assignment between turrets and membranes is approximate (see the toy result above). Purge
  kills also land in the sector kill counts and get credited to turrets covering those sectors.
- The toy test (`tools/test-architect.mjs`) still covers the old one-turret-at-a-time path only; mass
  placement is covered by the tension test.
- 180 s runs are short for the learner; across a 10-minute run (and across runs, via `save()`)
  it gets more samples. Whether it then pulls ahead of random is untested.
- The learned weights reset when the page reloads. Keeping them between runs ("the maze remembers
  you") is a design choice for the meta loop, not wired yet.
- Real-GPU cost: one extra scatter pass over all units per tick (like the deposit pass) and a
  32 x 32 readback every 2.5 s, plus the site map (up to 128 x 128 texels). Not measured on a real GPU.
