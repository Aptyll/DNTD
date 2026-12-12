// Wires the run loop and meta progression into the game page with a few lines in main.js:
//   const runLoop = installRun({ sim, evolution, loadMaze, views });
//   sim 'win' -> runLoop.run.win(e);  skip sim.step() while runLoop.run.holdsSim;  runLoop.frame(dt, ticks) each frame.

import { CONFIG } from '../config.js';
import { MetaProgress } from '../meta/meta.js';
import { extractBrain, resetPopulation } from '../meta/seed.js';
import { RunController } from './run.js';
import { RunUI } from './ui.js';

/**
 * @param {object} o
 * @param {import('../sim/simulation.js').Simulation} o.sim
 * @param {import('../sim/evolution.js').Evolution} o.evolution
 * @param {(n:number, seed:number) => void} o.loadMaze
 * @param {number} [o.baseUnits] live units at run start before the Larger brood bonus
 * @param {object} [o.views] Night renderer views (optional): replay(sim, seconds), prepareFlip(sim), flipSeconds
 */
export function installRun({ sim, evolution, loadMaze, baseUnits = CONFIG.startingUnits, views = null }) {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('./run.css', import.meta.url).href;
  document.head.appendChild(link);

  const meta = new MetaProgress();
  const run = new RunController({
    meta,
    loadMaze,
    resetRun: ({ seed, brain, bonuses }) => {
      resetPopulation(evolution, { seed, brain });
      sim.genomeTex.needsUpdate = true;
      sim.cdfTex.needsUpdate = true;
      // The economy may change the unit count after 'start'; this is the run's base.
      sim.setActiveUnits(Math.round(baseUnits * bonuses.startingUnitsMult));
    },
  });
  sim.on('breed', (s) => run.noteProgress(s.roundMax));

  if (views) {
    run.on('replayStart', (e) => {
      if (!e.skip && views.replay) views.replay(sim, e.seconds);
    });
    run.on('beforeMaze', (e) => {
      run.flipSeconds = e.skip ? 0 : views.flipSeconds || 0;
      if (!e.skip && views.prepareFlip) views.prepareFlip(sim);
    });
  }

  const ui = new RunUI({ run, meta, extractBrain: (maze) => extractBrain(evolution, maze) });

  return {
    run,
    meta,
    ui,
    /** Call once per frame after stepping: real dt in seconds and the number of sim ticks stepped. */
    frame(dt, ticks) {
      run.advance(ticks / CONFIG.ticksPerSecond);
      run.frame(dt);
      ui.update();
    },
  };
}
