# Learning test

The GDD names this as the biggest risk: does the swarm visibly learn fast enough for a 10-minute run?
`tools/learning-test.mjs` runs the real game page in headless Chromium on maze 1 (128 x 128, no turrets,
16,384 units, exit scent range 48 cells) and compares four conditions:

- **instincts + evolution**: the hand-made Seek / Hug / Flock / Flee starting brains, with breeding
- **instincts, no evolution**: the same brains, never bred (control)
- **random + evolution**: random genomes, with breeding
- **random, no evolution**: random genomes, never bred (control)

Metrics: time to the first clear, mean best progress at death (0 = spawn gate, 1 = exit, measured on a
hidden distance map units never sense), and units reaching the exit per minute late in the run.
Times are simulated seconds at 30 ticks per second, not wall-clock.

## Result (current code, seeds 4 to 6, 180 s each)

| condition | seed | first clear (s) | mean progress 0-30 s | mean progress last 60 s | exits/min last 60 s |
|---|---|---|---|---|---|
| instincts + evolution | 4 | 34 | 0.135 | 0.592 | 4,369 |
| instincts + evolution | 5 | 48 | 0.103 | 0.562 | 6,508 |
| instincts + evolution | 6 | 30 | 0.070 | 0.731 | 9,881 |
| instincts, no evolution | 4 | 52 | 0.130 | 0.342 | 114 |
| instincts, no evolution | 5 | 84 | 0.084 | 0.208 | 6 |
| instincts, no evolution | 6 | 44 | 0.061 | 0.186 | 85 |
| random + evolution | 4 | 27 | 0.209 | 0.754 | 8,674 |
| random + evolution | 5 | 32 | 0.110 | 0.669 | 11,524 |
| random + evolution | 6 | 29 | 0.123 | 0.541 | 6,037 |
| random, no evolution | 4 | 29 | 0.133 | 0.294 | 421 |
| random, no evolution | 5 | 47 | 0.100 | 0.177 | 270 |
| random, no evolution | 6 | 29 | 0.085 | 0.160 | 438 |

## What it shows

1. **Evolution works, and strongly.** With breeding, mean progress climbs from about 0.1 to 0.55 to 0.75
   within about 90 seconds, and thousands of units per minute reach the exit. Without breeding it stays
   around 0.2 and almost nobody gets through. That held in all 12 runs across 6 seeds (this table and
   the first round below).
2. **The first clear is mostly luck, not learning.** On maze 1, 16K units find the exit by chance in
   about 30 to 50 seconds, with or without evolution. Learning shows up after that, as the swarm going
   from "one got lucky" to "a river of units". For the game this suggests the visible proof of learning
   is the rising progress line and the thickening flow, and that later mazes (bigger, with turrets) are
   where evolution decides whether you clear at all. Not yet tested on later mazes.
3. **The hand-made instincts are not better than random.** The first version of the instincts was clearly
   worse (first clears at 59 to 77 s, see below). I retuned them once using what evolution found (more
   heading persistence, some digging), and checked on fresh seeds (4 to 6) so the tuning was not fitted to
   the test mazes. They now clear in 30 to 48 s, roughly level with random genomes. Better instincts are
   still open work, and they matter for the GDD's "clear maze 1 in under 60 s" gate, which both now pass
   on these seeds.
4. **Progress peaks and then slips a little** (for example 0.78 down to 0.62 in one run). I have not
   found the cause yet. Candidates: crowding in the main corridor, pheromone saturating the maze, or
   noisy fitness letting good lineages be replaced.

Evolved swarms differ between runs: some favour wall-hugging, others seek + flee + heading persistence,
others dig. That variety is good news for a game where viewers compare swarms.

## First round (original instincts, seeds 1 to 3, 240 s each)

| condition | first clear (s), seeds 1/2/3 | mean progress last 60 s | exits/min last 60 s |
|---|---|---|---|
| instincts + evolution | 77 / 61 / 59 | 0.57 / 0.57 / 0.66 | 7,856 / 4,923 / 7,661 |
| instincts, no evolution | none / none / none | 0.16 / 0.20 / 0.19 | 0 / 0 / 0 |
| random + evolution | 28 / 17 / 28 | 0.59 / 0.58 / 0.61 | 6,531 / 4,910 / 5,129 |
| random, no evolution | 28 / 17 / 28 | 0.16 / 0.24 / 0.21 | 588 / 734 / 590 |

The identical first-clear times for random with and without evolution are expected: breeding has no
deaths to learn from until about 14 s, so both runs replay the same events until the first lucky unit.

## Limits of this test

- Maze 1 only: no turrets, no hard tissue. Later mazes are untested for learning.
- 16,384 units. More units make lucky clears faster and give fitness more samples.
- Software rendering: fine for correctness and simulated time, says nothing about frame rate.
- Three seeds per condition: enough to see a large effect, not to rank close variants.

Reproduce: `node tools/learning-test.mjs --seconds 180 --seeds 4,5,6` (about 5 minutes with 3 parallel
browsers). Raw per-round data is saved in `tools/results/`.
