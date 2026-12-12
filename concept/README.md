# Visual concept demo

`index.html` is a single-file three.js look-and-feel prototype (no build step: ES modules plus an import map from jsDelivr). Open it through any static server, for example `python3 -m http.server` in this folder, then visit `http://localhost:8000`.

What it shows: the safe zone with generators and the nest, a Mazectric (B3/S1234) cellular-automaton maze, a swarm of up to 40k units drawn as GPU points, Sentinel and Pulse turrets, walls the swarm digs through, the winner's path replay, and the tile-by-tile flip into the next, larger maze. Styles: Paper, Night, Ink. Views: top-down, tilted.

Caveat: the swarm here is simulated on the CPU so the look can be judged early. It is not the GPU simulation the game needs for millions of units, and the evolution is a tiny stand-in (32 variants, copy-the-best-with-mutation).
