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
1 to 4 sim speed, `[` `]` halve or double units, N skips to the next maze.

URL parameters for testing (see the top of `src/main.js`): `seed`, `maze`, `tier=low|mid|high`, `units`,
`evolve=0` (no breeding), `genome=random`, `scent` (exit scent range), `advance=0` (stay on a maze), `fast=N`.

## Tests

```sh
node tools/test-maze.mjs                                   # maze generator checks (Node only)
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
tools/                   static server, maze tests, learning test
```
