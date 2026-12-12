// The run loop: one 10-minute run of as many maze clears as possible.
// Pure JS (no DOM, no three.js); main.js feeds it time and wins, it calls loadMaze and emits events.
//
// States (read run.state; other modules poll it, so it stays a plain property):
//   'lobby'   between runs, research lab open; sim may keep running in the background
//   'running' the run clock counts down in sim time
//   'replay'  winner replay after a clear; sim held, clock paused (real-time length)
//   'flip'    maze flip after the replay; sim held, clock paused (real-time length, default 0)
//   'ended'   summary screen
//
// Events (run.on(name, fn)):
//   'state'       { state, prev }
//   'start'       { seed, bonuses, brain }      the population and maze 1 are already reset
//   'clear'       { maze, seconds, at, lineage } a unit reached the exit
//   'replayStart' { maze, lineage, seconds, skip }
//   'replayEnd'   { maze }
//   'beforeMaze'  { n, skip }                    right before the next maze loads (renderer snapshots for its flip)
//   'maze'        { n }                          the next maze is loaded
//   'end'         { summary }
//   'lobby'       {}

import { META } from '../meta/upgrades.js';

export class RunController {
  /**
   * @param {object} o
   * @param {import('../meta/meta.js').MetaProgress} o.meta
   * @param {(n:number, seed:number) => void} o.loadMaze
   * @param {(info:{seed:number, brain:object|null, bonuses:object}) => void} [o.resetRun] reset population, units etc.
   */
  constructor({ meta, loadMaze, resetRun = () => {}, runSeconds = META.runSeconds, replaySeconds = META.replaySeconds }) {
    this.meta = meta;
    this.loadMaze = loadMaze;
    this.resetRun = resetRun;
    this.runSeconds = runSeconds;
    this.replaySeconds = replaySeconds;
    this.flipSeconds = 0; // the renderer may set this to hold the clock during its tile flip
    this.listeners = {};
    this.state = 'lobby';
    this.runIndex = 0;
    this.summary = null;
    this.resetCounters();
  }

  resetCounters() {
    this.timeLeft = this.runSeconds;
    this.elapsed = 0; // run-clock seconds used
    this.mazeNumber = 1;
    this.mazeElapsed = 0;
    this.mazeProgress = 0; // best progress seen on the current maze (0..1), from breeding stats
    this.clears = [];
    this.transitionLeft = 0;
    this.pendingClear = null;
    this.stats = { energyEarned: 0 }; // the economy writes energyEarned
  }

  on(event, fn) {
    (this.listeners[event] ||= []).push(fn);
    return () => (this.listeners[event] = this.listeners[event].filter((f) => f !== fn));
  }
  emit(event, data = {}) {
    for (const fn of this.listeners[event] || []) fn(data);
  }
  setState(state) {
    const prev = this.state;
    this.state = state;
    this.emit('state', { state, prev });
  }

  get mazesCleared() {
    return this.clears.length;
  }
  /** True while the main loop must not step the sim (replay and flip). */
  get holdsSim() {
    return this.state === 'replay' || this.state === 'flip';
  }
  get active() {
    return this.state === 'running' || this.state === 'replay' || this.state === 'flip';
  }

  start() {
    this.runIndex++;
    this.resetCounters();
    this.summary = null;
    const seed = this.meta.settings.fixedSeed ? 1 : (Date.now() % 1e6) + this.runIndex;
    this.seed = seed;
    const bonuses = this.meta.bonuses();
    const brain = this.meta.startingBrain();
    this.resetRun({ seed, brain, bonuses });
    this.loadMaze(1, seed);
    this.setState('running');
    this.emit('start', { seed, bonuses, brain });
    this.emit('maze', { n: 1 });
  }

  /** Advance the run clock by sim seconds actually simulated. */
  advance(simSeconds) {
    if (this.state !== 'running') return;
    this.elapsed += simSeconds;
    this.mazeElapsed += simSeconds;
    this.timeLeft = Math.max(0, this.runSeconds - this.elapsed);
    if (this.timeLeft <= 0) this.end('time');
  }

  /** Advance real-time transitions (replay, flip). */
  frame(realSeconds) {
    if (!this.holdsSim) return;
    this.transitionLeft -= realSeconds;
    if (this.transitionLeft > 0) return;
    if (this.state === 'replay') this.finishReplay();
    else if (this.state === 'flip') this.setState('running');
  }

  /** Best progress on the current maze, e.g. from breeding stats (roundMax). */
  noteProgress(p) {
    if (this.state === 'running') this.mazeProgress = Math.max(this.mazeProgress, p);
  }

  /** A unit reached the exit (sim 'win' event). */
  win({ lineage = -1, maze } = {}) {
    if (this.state !== 'running') return;
    const clear = { maze: maze ?? this.mazeNumber, seconds: this.mazeElapsed, at: this.elapsed, lineage };
    this.clears.push(clear);
    this.emit('clear', clear);
    const skip = !!this.meta.settings.skipReplay;
    this.pendingClear = clear;
    this.emit('replayStart', { maze: clear.maze, lineage, seconds: skip ? 0 : this.replaySeconds, skip });
    if (skip) this.finishReplay();
    else {
      this.transitionLeft = this.replaySeconds;
      this.setState('replay');
    }
  }

  finishReplay() {
    this.emit('replayEnd', { maze: this.pendingClear?.maze });
    this.pendingClear = null;
    this.mazeNumber++;
    this.mazeElapsed = 0;
    this.mazeProgress = 0;
    this.emit('beforeMaze', { n: this.mazeNumber, skip: !!this.meta.settings.skipReplay });
    this.loadMaze(this.mazeNumber, this.seed);
    this.emit('maze', { n: this.mazeNumber });
    if (this.flipSeconds > 0 && !this.meta.settings.skipReplay) {
      this.transitionLeft = this.flipSeconds;
      this.setState('flip');
    } else this.setState('running');
  }

  /** End the run ('time' when the clock runs out, 'quit' when the player gives up). */
  end(reason = 'time') {
    if (!this.active) return;
    const mazesCleared = this.clears.length;
    const lastClearAt = mazesCleared ? this.clears[mazesCleared - 1].at : null;
    const { research, newBest } = this.meta.recordRun({ mazesCleared, firstMaze: 1, lastProgress: this.mazeProgress, seconds: this.elapsed, lastClearAt });
    this.summary = {
      reason,
      mazesCleared,
      clears: this.clears.slice(),
      seconds: this.elapsed,
      lastClearAt,
      unfinishedMaze: this.mazeNumber,
      unfinishedProgress: this.mazeProgress,
      research,
      newBest,
      best: this.meta.progress.records.bestCleared,
      energyEarned: this.stats.energyEarned,
      seed: this.seed,
      fixedSeed: !!this.meta.settings.fixedSeed,
    };
    this.setState('ended');
    this.emit('end', { summary: this.summary });
  }

  toLobby() {
    if (this.active) return;
    this.setState('lobby');
    this.emit('lobby');
  }
}
