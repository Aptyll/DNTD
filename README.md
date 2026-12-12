# Digital Neuron

Game jam entry (Dec 12 to 19, 2026): evolve a swarm of learning units through a living, destructible maze.
Design: see the GDD (Claude Doc linked in the project).

This repository currently holds the **GPU simulation core** (build plan phases 1 to 4): maze grid,
swarm units, digging, turrets, start and exit zones, breeding, a debug view, a benchmark and a learning test.
Economy, safe zone, meta progression and the final look come later.

## Run it

No build step and no npm. three.js r187 is vendored in `vendor/three/` and mapped with an import map.

```sh
node tools/serve.mjs          # or: python3 -m http.server 8080
# open http://localhost:8080/            the game (Night view; V switches to the debug view)
# open http://localhost:8080/bench.html  GPU benchmark (about a minute)
```

A static server is needed because browsers block ES modules from `file://`.

Controls: drag or WASD to pan, wheel to zoom, F fit, V switches between the Night view and the debug view,
Tab (debug view) cycles field views (world, exit scent, pheromone, threat + damage, unit density, progress map),
L toggles lineage colours, G toggles the Architect's cues, Space pause,
1 to 4 sim speed, `[` `]` halve or double units, N skips to the next maze.

Touch (phones, tablets): tap to buy or build, one finger to pan, pinch to zoom, double tap to fit,
press and hold anything to see what desktop shows on hover. See [docs/MOBILE.md](docs/MOBILE.md).

URL parameters for testing (see the top of `src/main.js`): `seed`, `maze`, `tier=low|mid|high`, `units`,
`evolve=0` (no breeding), `genome=random`, `scent` (exit scent range), `advance=0` (stay on a maze), `fast=N`,
`view=debug` (start in the debug view), `quality=auto|mobile|high` (phones get `mobile` automatically).

## Run loop and meta progression

The page opens on the research lab. Play (or Enter) starts a 10-minute run: the clock counts sim time and
pauses during the winner replay and maze flip after each clear. When it runs out, the summary shows mazes
cleared, time per maze and research earned; research buys upgrades in the lab (starting energy, cheaper and
unlocked generator types, more starting units, cryo slots for saved brains). Settings (bottom right): skip
replays and fixed seed for speedruns, hold-to-reset progress. Everything persists in localStorage (`dntd.*`).
`?run=0` (or `advance=0`) turns the run loop off for sim testing. Interfaces for the economy and renderer
are documented at the top of `src/run/run.js` and `src/meta/meta.js`.

## Safe zone and economy

The safe zone sits left of the maze beside the spawn gate: click an empty plot to build a generator,
click a generator to upgrade it (hover shows the next layer and its cost). The bottom bar sends more
units and buys the five traits (Speed, Armor, Jaws, Stamina, Voice). Energy comes from generators
(paid in visible pulses), walls the swarm digs out, turret bounties and maze clears. Everything resets
each run; the last run's generator layout is remembered as a faint blueprint (via `meta.saveLayout`).
Tuning lives in `CONFIG.economy`. Income measured in a headless run: [docs/ECONOMY.md](docs/ECONOMY.md).

## The Architect (enemy AI)

The maze fights back: a learning AI grows turrets and membranes where the swarm is getting through,
telegraphed by coral rings (G toggles its cues). `?architect=learn|heat|random|off`. How it learns,
its fairness knobs and test results: [docs/ENEMY.md](docs/ENEMY.md).

## Tests

```sh
node tools/test-maze.mjs                                   # maze generator checks (Node only)
node tools/test-meta.mjs                                   # meta progression and run loop checks (Node only)
node tools/test-architect.mjs                              # enemy AI brain on a toy swarm (Node only)
node tools/test-economy.mjs                                # economy model checks (Node only)
node tools/economy-check.mjs --seconds 150                 # economy smoke test + income breakdown (Playwright)
node tools/learning-test.mjs --seconds 240 --seeds 1,2,3   # does evolution learn? (needs Playwright + Chromium)
node tools/test-render.mjs                                 # Night view: winner replay path, tile flip, screenshots (Playwright)
node tools/test-mobile.mjs                                 # phone emulation: touch controls, layout, quality, desktop keys (Playwright)
```

Results and what they mean: [docs/LEARNING_TEST.md](docs/LEARNING_TEST.md).
How the sim works and how to plug in a styled view: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
How the Night view, the winner replay and the tile flip work: [docs/RENDERING.md](docs/RENDERING.md).

## Layout

```
index.html, bench.html   entry pages (import map -> vendor/three)
src/config.js            every tuning number
src/sim/                 simulation (maze.js, genome.js, evolution.js are pure JS; gpu.js, shaders.js, simulation.js use three.js)
src/render/              views.js (entry), nightView.js (game look), pathRecorder.js (winner paths), debugView.js, camera
src/run/                 run loop (run.js, pure JS), lab / summary / in-run screens (ui.js, run.css), install.js glue
src/enemy/               the Architect: learner.js + architect.js (pure JS brain), architectGpu.js (sim glue), architectView.js (cues)
src/meta/                persistence (store.js), research upgrades and their tuning (upgrades.js), meta.js, seed.js
src/economy/             economy model (economy.js, pure JS), safe zone scene, GPU income harvest, traits, index.js glue
src/ui/                  economy HUD (energy, action bar, tooltips, income effects)
tools/                   static server, maze / meta / economy tests, learning test, economy check
```
