# Economy

Code: `src/economy/` (model, safe zone, income harvest, traits), `src/ui/` (HUD). Tuning: `CONFIG.economy`.

## Income sources

| Source | Amount | How it is detected |
|---|---|---|
| Generators | 2 energy/s per level (basic), paid every 2 s as a visible pulse | CPU, per sim second |
| Digging | 0.02 per soft cell, 0.08 per hard cell | GPU: 8x8 reduction of (dug flag x info.B reward) to 1 texel, read back every 0.5 s |
| Turret bounty | 150 x maze number (maze turrets), 6 x maze number (Architect turrets, there are hundreds; withered ones pay nothing) | 64x16 turret state read back every 0.5 s; alive -> dead pays once |
| Maze clear | 100 x maze number, x1.5 under 60 s | sim `win` event |

The sim's info texture carries the reward per wall cell in its B channel (set in `Simulation.loadMaze`).
Income only counts while the run is `running` (not in the lab, the summary or a replay).

## Measured (2026-12-12, headless Chromium, SwiftShader, seed 1, 150 sim s)

`node tools/economy-check.mjs --seconds 150` with a simple bot that buys units, upgrades one
generator and maxes Jaws reached maze 4 and earned: generators 957, digging 1355, turrets 3750 (7 kills),
clears 900.

- With the GDD's first guess (1 per soft cell, 4 per hard) digging paid about 29,500 energy per
  sim minute and swamped everything (a 16K swarm digs thousands of cells a minute), so the wall
  rewards are 50x smaller now.
- Turret bounties are now the largest source. That matches the MOBA idea, but they grow with maze
  number while costs barely do, so late runs may get rich. Untested beyond maze 4.
- One bot, one seed. Real tuning needs human playtests.

## Hooks for other modules

- Run loop (`window.DNTD.run`): on `'start'` the economy resets with `meta.bonuses()`
  (`startingEnergy` is added to the base 150, `generatorCostMult`, `unlockedGenerators`, optional
  `plots`). The run sets the starting unit count itself. The economy writes `run.stats.energyEarned`.
- Meta (`window.DNTD.meta`): `saveLayout(economy.getLayout())` whenever a generator is built,
  `loadLayout()` once at boot. Layout shape: `{ v: 1, blueprint: [{ cell, type }] }`.
- Generator type ids: `basic`, `tier2`, `tier3`.
- Events: `economy.on('earn' | 'spend' | 'change' | 'layout', fn)`.
