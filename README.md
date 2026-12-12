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
# open http://localhost:8080/            the sim with a debug view
# open http://localhost:8080/bench.html  GPU benchmark (about a minute)
```

A static server is needed because browsers block ES modules from `file://`.

Controls: drag or WASD to pan, wheel to zoom, F fit, Tab cycles field views (world, exit scent,
pheromone, threat + damage, unit density, progress map), L toggles lineage colours, Space pause,
1 to 4 sim speed, V Architect cues, `[` `]` halve or double units, N skips to the next maze.

URL parameters for testing (see the top of `src/main.js`): `seed`, `maze`, `tier=low|mid|high`, `units`,
`evolve=0` (no breeding), `genome=random`, `scent` (exit scent range), `advance=0` (stay on a maze), `fast=N`.

## Run loop and meta progression

The page opens on the research lab. Play (or Enter) starts a 10-minute run: the clock counts sim time and
pauses during the winner replay and maze flip after each clear. When it runs out, the summary shows mazes
cleared, time per maze and research earned; research buys upgrades in the lab (starting energy, cheaper and
unlocked generator types, more starting units, cryo slots for saved brains). Settings (bottom right): skip
replays and fixed seed for speedruns, hold-to-reset progress. Everything persists in localStorage (`dntd.*`).
`?run=0` (or `advance=0`) turns the run loop off for sim testing. Interfaces for the economy and renderer
are documented at the top of `src/run/run.js` and `src/meta/meta.js`.

## The Architect (enemy AI)

The maze fights back: a learning AI grows turrets and membranes where the swarm is getting through,
telegraphed by coral rings (V toggles its cues). `?architect=learn|heat|random|off`. How it learns,
its fairness knobs and test results: [docs/ENEMY.md](docs/ENEMY.md).

## Tests

```sh
node tools/test-maze.mjs                                   # maze generator checks (Node only)
node tools/test-meta.mjs                                   # meta progression and run loop checks (Node only)
node tools/test-architect.mjs                              # enemy AI brain on a toy swarm (Node only)
node tools/learning-test.mjs --seconds 240 --seeds 1,2,3   # does evolution learn? (needs Playwright + Chromium)
```

Results and what they mean: [docs/LEARNING_TEST.md](docs/LEARNING_TEST.md).
How the sim works and how to plug in a styled view: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Layout

```
index.html, bench.html   entry pages (import map -> vendor/three)
src/config.js            every tuning number
src/sim/                 simulation (maze.js, genome.js, evolution.js are pure JS; gpu.js, shaders.js, simulation.js use three.js)
src/render/              debug view and camera; the styled view replaces debugView.js
src/run/                 run loop (run.js, pure JS), lab / summary / in-run screens (ui.js, run.css), install.js glue
src/enemy/               the Architect: learner.js + architect.js (pure JS brain), architectGpu.js (sim glue), architectView.js (cues)
src/meta/                persistence (store.js), research upgrades and their tuning (upgrades.js), meta.js, seed.js
tools/                   static server, maze tests, learning test
```
