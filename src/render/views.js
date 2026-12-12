// The game's views behind one object: the Night renderer (default), the debug view (V toggles),
// and the GPU path recorder that feeds the winner replay. main.js and the run loop talk only to
// this object:
//   views.setMaze(sim)        after every sim.loadMaze()
//   views.afterStep(sim)      after EVERY sim.step() (path recording and kill marks)
//   views.render(sim, camera, pixelsPerCell, dt)
//   views.replay(sim, seconds)  on a clear: draws the winning unit's recorded path
//   views.prepareFlip(sim)    right before loading the next maze: the next setMaze flips tiles
//   views.flipSeconds         how long that flip takes

import { DebugView, VIEW_MODES } from './debugView.js';
import { NightView } from './nightView.js';
import { PathRecorder } from './pathRecorder.js';

export { VIEW_MODES };

export class Views {
  constructor(renderer, sim, { mode = 'night' } = {}) {
    this.night = new NightView(renderer);
    this.debug = new DebugView(renderer);
    this.recorder = new PathRecorder(renderer, sim);
    this.mode = mode === 'debug' ? 'debug' : 'night';
    this.lastReplay = null; // for tests: what the last replay showed
    this.applyMode();

    window.addEventListener('keydown', (e) => {
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
      if (e.key === 'v' || e.key === 'V') this.toggle();
      else if (e.key === 'Tab' && this.mode === 'debug') {
        e.preventDefault();
        this.debug.cycleMode(e.shiftKey ? -1 : 1);
      } else if (e.key === 'l' || e.key === 'L') {
        this.debug.colorByLineage = !this.debug.colorByLineage;
        this.night.lineageTint = !this.night.lineageTint;
      }
    });
  }

  toggle() {
    this.mode = this.mode === 'night' ? 'debug' : 'night';
    this.applyMode();
  }

  applyMode() {
    document.body.classList.toggle('view-night', this.mode === 'night');
    document.body.classList.toggle('view-debug', this.mode === 'debug');
  }

  get flipSeconds() {
    return this.night.flipSeconds;
  }

  get flipping() {
    return this.night.flipping || !!this.night.pendingFlip;
  }

  setMaze(sim) {
    this.debug.setMaze(sim);
    this.night.setMaze(sim);
    this.recorder.reset();
  }

  afterStep(sim) {
    this.recorder.afterStep(sim);
    this.night.afterStep(sim);
  }

  /** Reads the winner's path from the GPU and replays it. Resolves when the path is on screen. */
  async replay(sim, seconds) {
    const t0 = performance.now();
    let path = null;
    try {
      path = await this.recorder.readWinnerPath();
    } catch (err) {
      console.warn('Winner path readback failed', err);
    }
    const latency = (performance.now() - t0) / 1000;
    this.lastReplay = path ? { id: path.id, points: path.points.length, sampled: path.sampled, latency } : { none: true, latency };
    if (path) this.night.startReplay(path, Math.max(0.5, seconds - latency));
    return path;
  }

  prepareFlip(sim) {
    this.night.prepareFlip(sim);
  }

  render(sim, camera, pixelsPerCell, dt) {
    if (this.mode === 'debug') this.debug.render(sim, camera, pixelsPerCell);
    else this.night.render(sim, camera, pixelsPerCell, dt);
  }
}
