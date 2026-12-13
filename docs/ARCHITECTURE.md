# Simulation architecture

Everything per cell and per unit runs on the GPU as three.js render passes into float textures.
The CPU generates mazes, breeds genomes every 2 seconds and reads back two tiny textures
(256 x 1) for fitness and win detection. Rendering is separate: a view only reads textures.

## One tick (fixed 30 per second)

| # | Pass | Kind | Reads | Writes |
|---|---|---|---|---|
| 1 | Turrets | gather, 64 x 16 (1,024 slots) | turret state, world, last deposit (unit density) | turret state |
| 1b | Damage | scatter (one point sprite per turret, additive) | turret state and defs | turret damage per cell this tick |
| 2 | World | gather, W x H | world, last deposit (dig damage), fields, info | world (walls lose HP, become open at 0; dug tunnels regrow; maze events) |
| 3 | Fields | gather, W x H | fields, world, deposit, info, damage | pheromone, damage this tick (turrets + purge wave), exit scent, threat |
| 4 | Units | gather, S x S, 2 outputs (MRT) | units, world, fields, info, genome, respawn CDF | units A and B |
| 5 | Deposit | scatter (points, additive) | units, genome | pheromone laid, dig damage, unit count per cell |
| 6 | Fitness | scatter (points, add and max) | units | per lineage: progress at death, deaths, exits |

Shaders can only write their own pixel, so updates "gather" from neighbours. When units change the
world (digging, trails) they are drawn as 1-pixel points with additive blending into the deposit
texture, and the next tick's gather passes read the totals. Units share cells; there is no collision.

Every 2 seconds the CPU reads the fitness textures asynchronously, breeds (`src/sim/evolution.js`),
and uploads the genome texture and the respawn distribution. Every 6 ticks it reads the max-fitness
texture to detect a unit at the exit (progress 1.0).

The Architect (maze-side AI, `src/enemy/`, docs/ENEMY.md) hooks the `tick` event after pass 6: it
scatters units into a 32 x 32 sector heat texture, and every 3 s reads it back and may change cells
with `applyCellEdits` (checked on the GPU) and define turrets with `setTurret`.

## Textures

Channel layouts are documented at the top of `src/sim/shaders.js`. Summary:

| Texture | Size | Holds |
|---|---|---|
| world (ping-pong) | maze W x H | cell type, HP, dug flag |
| fields (ping-pong) | maze W x H | pheromone, damage this tick, exit scent, turret threat |
| info (static) | maze W x H | progress to exit (fitness only, never sensed by units), zone (spawn / exit) |
| deposit | maze W x H, half float | pheromone laid, dig damage, unit count |
| units (ping-pong, MRT) | S x S (512, 724 or 1024) | A: x, y, heading, energy. B: lineage + version, HP, best progress, action |
| genome | 3 x 256 | 8 gene weights + version per lineage |
| cdf | 256 x 1 | cumulative respawn probability |
| turret defs / state | 64 x 16 (slot i at i % 64, i / 64) | position, type, range / alive, time since shot, target |
| damage | maze W x H | turret damage dealt to each cell this tick |

Units are addressed by `gl_VertexID` in scatter passes, so no per-unit vertex data is uploaded.

## How a unit decides

Each tick a unit scores five directions (-90, -45, 0, +45, +90 degrees) one cell ahead with its
lineage's eight weights:

- **seek**: climb the exit scent (sensed only within `exitScentRange` cells of open path from the exit)
- **flock**: climb the pheromone trail (negative = avoid trails)
- **flee**: descend turret threat
- **hug**: prefer directions with a wall on the right (wall following)
- **dig**: how attractive a diggable wall is (above 1 = prefers digging to walking)
- **wander**: random noise per candidate
- **persist**: prefer keeping the current heading
- **lay**: how much pheromone it leaves

It turns at most 45 degrees per tick, then moves (sliding along walls), digs, or waits. Energy drains
every tick; units die at 0 energy or 0 HP, report their best progress to their lineage, and respawn
at the spawn gate under a lineage drawn from the respawn distribution.

## Evolution (`src/sim/evolution.js`)

256 lineages. Fitness = smoothed mean best progress at death + 0.25 x best single unit. Every round,
up to 12.5% of lineages in the bottom half (with at least 8 deaths of evidence) are replaced by a
mutated crossover of two tournament-picked parents from the top half. Respawns pick lineages by a
softmax over fitness, with 15% spread uniformly so every lineage keeps being evaluated. Units of a
replaced lineage respawn on their next tick (their genome changed under them).

## Writing a view

The style prototype can replace `src/render/debugView.js` without touching `src/sim/`. A view needs:

- `sim.textures`: `{ world, fields, info, deposit, unitsA, unitsB, turretDefs, turretState, genome }`.
  Read these every frame: the ping-pong objects swap each tick.
- `sim.maze`: `{ width, height, spawn, exit, turrets, n, ... }` from `generateMaze` (CPU copy of the start state).
- `sim.unitSide`, `sim.capacity`, `sim.activeUnits`: draw `activeUnits` points with `gl_VertexID`
  mapped to `(id % unitSide, id / unitSide)` in the unit textures, as the debug view does.
- `sim.fieldsInfo`: `{ scentRange, scentK }` to decode the exit scent.
- Events: `sim.on('win', ...)` when a unit reaches the exit, `sim.on('breed', stats)` after each round
  (stats include mean progress, deaths, exits, best genome: material for the lab notebook).

World units are maze cells: cell (x, y) covers [x, x+1) x [y, y+1), y up. The maze flip animation and
any per-tile look belong in the view's shaders.

## Performance notes

- Measured only in software rendering so far (see the benchmark section of docs/LEARNING_TEST.md).
  Real numbers need `bench.html` on a real GPU.
- Requires WebGL2 with `EXT_color_buffer_float`. Uses `EXT_float_blend` for fitness sums; without it
  falls back to half floats (less precise above roughly 100K units).
- Generating a 1000 x 1000 maze takes about 0.4 s on the CPU (Node, this machine). Moving it to a
  worker would hide that behind the flip animation.

## First real-GPU benchmark (2026-12-12)

Noah's machine: Intel Iris Xe (integrated laptop GPU), Chrome via ANGLE/D3D11. Measured with the same
method as `bench.html` (60 ticks after a 90-tick warm-up, forced GPU sync), run from the deployed page
while the browser pane was in the background, so treat it as approximate.

| maze | cells | units | sim tick (ms) |
|---|---|---|---|
| 1 | 128 x 128 | 16,384 | 0.85 |
| 1 | 128 x 128 | 262,144 | 4.95 |
| 6 | 391 x 391 | 262,144 | 5.61 |
| 11 | 1000 x 1000 | 262,144 | 11.0 |
| 11 | 1000 x 1000 | 524,176 | 16.4 |
| 11 | 1000 x 1000 | 1,048,576 | 27.1 |

Reading: units cost roughly 20 ms per million per tick and a full 1000 x 1000 maze about 6 ms per tick
on this GPU. At 30 ticks per second, 262K units at maze 11 uses about a third of the GPU; 1M units
does not fit. On integrated GPUs the low tier (262K) is the realistic ceiling until the per-cell passes
are optimised (candidate: update pheromone and threat at half rate). Dedicated GPUs are untested.
Turret damage is no longer a loop over all turrets in every cell (that was cells x turrets and capped
turrets at 64): each turret stamps its blast or ring as a point sprite into a damage texture, so up to
1,024 turrets cost about as much as one extra small scatter pass. Not yet measured on a real GPU.
