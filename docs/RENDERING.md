# Rendering: the Night view, winner replay and tile flip

The game is drawn by `src/render/nightView.js` in the Night style chosen from the visual concept
(`concept/index.html`, palette below). The debug view is still there: **V** toggles, `?view=debug` starts in it.
`src/render/views.js` wraps both views and the path recorder; `main.js` and the run loop only talk to it.

## Hooks (who calls what)

| Call | When | By |
|---|---|---|
| `views.setMaze(sim)` | after every `sim.loadMaze()` | `main.js` loadMaze |
| `views.afterStep(sim)` | after **every** `sim.step()` | `main.js` step loop. Skipping it breaks the replay path. |
| `views.render(sim, camera, pixelsPerCell, dt)` | every frame | `main.js` |
| `views.replay(sim, seconds)` | on `replayStart` (not when skipped) | `src/run/install.js` |
| `views.prepareFlip(sim)` | on `beforeMaze`, right before the next maze loads | `src/run/install.js` |
| `views.flipSeconds` | how long the run holds the sim for the flip (`run.flipSeconds`) | `src/run/install.js` |
| `controls.fitBounds(x0, y0, x1, y1, seconds)` | camera fit; seconds > 0 glides (used during the flip) | `main.js` |

## What is drawn, and how it scales

Nothing per cell or per unit is built on the CPU, so cost does not grow with what the CPU knows about.

| Layer | Draw | Notes |
|---|---|---|
| Maze | 1 plane, fragment shader | Reads world, fields, info and a kill-mark texture. Intact neighbouring walls merge into one rounded block (signed distance per cell quadrant, fillets in concave corners); damaged walls shrink into their own rounded block and darken. Soft drop shadow by sampling the wall distance offset toward the light. Floor tile hairlines and bevels fade out when a cell is under about 10 px. Dug cells are a darker "scar"; pheromone trails tint the floor faintly. About 12 texel fetches per pixel. |
| Kill marks | per-tick scatter + per-frame decay pass, maze-sized half-float texture | Units killed with energy left add a strong mark, starved units a faint one. Half-life about 2 s. |
| Units | 1 `Points` draw (`gl_VertexID` -> unit texel), plus a shadow draw when a cell is over 10 px | Hard-edged squares snapped to a lattice of 3 x 3 per maze cell (`CONFIG.unitLattice`), so the swarm reads as cellular-automaton cells, not particles. A cell is one lattice pitch minus a hairline gap (gap dropped under ~4 px), never under 1.5 px; units sharing a lattice cell stack alpha and glow brighter. Lower opacity when tiny so dense swarms do not become a white sheet. The replay head is a square too. |
| Turrets | 1 instanced quad per turret (max 1,024) | Range ring, core, sentinel barrel / tracer / blast, pulse ring: all analytic from the turret state texture. |
| Goal | 1 quad | Steady ring plus a breathing ring. |
| Replay | ribbon mesh (a few hundred vertices) + head point | Constant pixel width; revealed over 75% of the replay, then held. |
| Tile flip | 1 instanced quad per cell of the larger maze | Old maze snapshot on the front, new maze on the back; a wave starting at the old exit; tiles lift slightly and darken edge-on. Runs `flipSeconds` (1.8 s) however big the maze. |

Not measured yet: frame rate on a real GPU. Headless tests run in SwiftShader (software), which only proves
correctness. The 1000 x 1000 maze flip draws a million instanced quads for 1.8 s; that should be fine on any
discrete or recent integrated GPU, but it is the first thing to check if a big flip stutters.

## The winner replay shows the real unit

No unit keeps a path in the sim, so `src/render/pathRecorder.js` records one for every active unit on the GPU:

- Every `CONFIG.replay.samplePeriod` ticks (8, about 0.27 s) each unit's cell step since its previous sample is
  packed into one byte (dx, dy each -8..7; at the maximum Speed trait a unit moves at most 4.9 cells in 8 ticks)
  and written into a ring buffer. Three bytes fit exactly in one float32 channel, so 12 samples per RGBA32F
  texel ("page"). The ring is sized for the longest possible life (Stamina trait maxed: 1350 ticks, 16 pages,
  192 samples) unless that exceeds `CONFIG.replay.historyBudgetMB` (128) at the tier's full capacity.
- A "last" texture holds each unit's last sampled cell, samples in this life, and energy (energy jumping up means a
  respawn, so the count restarts).
- Every tick a tiny scatter finds a unit that died at the exit this tick and copies its death position and "last"
  texel into a 2 x 1 texture.
- On a clear the CPU reads that texture and 8 texels of the winner, then walks the steps backwards from the last
  sampled cell. That is about 150 bytes of readback; it takes a few frames (about 0.1 s in tests).

The replay is the real path at 0.27 s resolution, smoothed with a Catmull-Rom curve between samples. It can cut a
corner between two samples; it never invents a route.

Memory: (pages + 3) x 16 bytes per active unit; rows are allocated for active units only and grow with the unit
count. Low tier (default): 16 pages, 304 B per unit, so 16K units use 5 MB and the full 262K use 80 MB. Mid tier
fits 13 pages (a maxed-Stamina life of more than about 41 s replays only its last 41 s). High tier (1M units)
fits 5 pages, so lives longer than 16 s replay only their last 16 s; raising the budget or `samplePeriod` trades
memory against that.

`tools/test-render.mjs` checks the recovered path ends in the exit, has no jumps, and (when the whole life fit in the
ring) starts at the spawn gate, which only works if every step decoded correctly. A one-off comparison against the
unit's true positions read every sample matched exactly. That comparison found one real bug worth knowing about:
adding 0.5 before `uint()` on a float above 2^23 rounds odd values up, which corrupted the first byte of each word.

## Night palette

| | |
|---|---|
| background | `#101215` |
| floor / dug floor / spawn gate | `#1c1f24` / `#16181c` / `#21252b` |
| walls soft / hard / border | `#30353d` / `#3a4049` / `#262a30` |
| units | `#eef0f3` |
| danger (turrets, kill marks) | `#ff6d60` |
| goal / goal tile / replay trail | `#7ea6ff` / `#22304d` / `#9ab8ff` |

Colours are written to the screen as sRGB without conversion, so the hex values above are what appears.

## Not done yet (ideas, not promises)

- The tilted camera from the concept demo; this view is top-down only.
- Sound and screen shake on turret kills.
- A colour-blind check of danger vs goal (red vs blue should be safe, untested).

## Screenshots (headless, software rendering)

Replay of the winning unit on maze 1: ![replay](img/night-replay.png)

Close-up with a turret, kill marks and crumbling walls: ![close-up](img/night-closeup.png)

Tile flip from maze 1 to maze 2, the wave starting at the old exit: ![flip](img/night-flip.png)
