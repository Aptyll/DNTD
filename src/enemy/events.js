// Maze events: moments that swing the fight. Every so often the maze shudders somewhere:
//   quake: tissue inside a circle crumbles to open ground (helps the swarm break through)
//   bloom: open ground inside a circle grows soft tissue (chokes the swarm's road)
// Each is telegraphed (a ring and a fill growing over telegraphSeconds), then active for
// activeSeconds; the GPU does the work in WORLD_FRAG via sim.setEvent().
//
// Rubber band: a swarm whose front has stalled is more likely to get a quake near its front; a
// surging swarm (front rising, or an alarm just went off) is more likely to get a bloom across its
// road. The point is back and forth, not punishment or charity.
//
//   const events = new MazeEvents(sim, architect, { seed });
//   events.on('telegraph' | 'start' | 'end', (ev) => ...)
//   events.current  // the event being telegraphed or active, or null

import { CONFIG } from '../config.js';
import { mulberry32 } from '../sim/maze.js';

export class MazeEvents {
  constructor(sim, architect, { seed = 1, config = CONFIG.events } = {}) {
    this.sim = sim;
    this.architect = architect;
    this.cfg = config;
    this.enabled = config.enabled;
    this.rand = mulberry32((seed * 104729) ^ 0x2545f491);
    this.listeners = { telegraph: [], start: [], end: [] };
    this.current = null;
    sim.on('maze', () => this.reset());
    sim.on('tick', (t) => this.onTick(t));
    architect.on('alarm', () => (this.lastAlarmTick = sim.tick));
    if (sim.maze) this.reset();
  }

  on(event, fn) {
    this.listeners[event].push(fn);
  }
  emit(event, data) {
    for (const fn of this.listeners[event]) fn(data);
  }

  reset() {
    const tps = CONFIG.ticksPerSecond;
    if (this.current) this.sim.setEvent(null);
    this.current = null;
    this.nextTick = this.sim.tick + Math.round(this.cfg.firstSeconds * tps);
    this.lastAlarmTick = -1e9;
    this.frontAt = { value: 0, tick: this.sim.tick };
  }

  onTick(tick) {
    if (!this.enabled || !this.sim.maze) return;
    const brain = this.architect.brain;
    if (!brain.maze) return;
    const tps = CONFIG.ticksPerSecond;
    // Track when the front last moved (for the stall rule).
    if (Math.abs(brain.front - this.frontAt.value) > 0.04) this.frontAt = { value: brain.front, tick };

    const ev = this.current;
    if (ev) {
      if (tick === ev.startTick) {
        this.sim.setEvent(ev);
        this.emit('start', ev);
      }
      if (tick >= ev.endTick) {
        this.sim.setEvent(null);
        this.current = null;
        const [g0, g1] = this.cfg.gapSeconds;
        this.nextTick = tick + Math.round((g0 + (g1 - g0) * this.rand()) * tps);
        this.emit('end', ev);
      }
      return;
    }
    if (tick < this.nextTick) return;
    const next = this.pick(tick);
    if (!next) {
      this.nextTick = tick + 2 * tps;
      return;
    }
    next.decidedTick = tick;
    next.startTick = tick + Math.round(this.cfg.telegraphSeconds * tps);
    next.endTick = next.startTick + Math.round(this.cfg.activeSeconds * tps);
    next.maze = this.sim.maze.n;
    this.current = next;
    this.emit('telegraph', next);
  }

  /** Choose the next event's kind and place from how the fight is going. */
  pick(tick) {
    const brain = this.architect.brain;
    const tps = CONFIG.ticksPerSecond;
    const G = brain.G;
    const n = G * G;
    const stalled = tick - this.frontAt.tick > this.cfg.stallSeconds * tps;
    const surging = tick - this.lastAlarmTick < 10 * tps;
    const pQuake = stalled ? 0.8 : surging ? 0.25 : 0.5;
    const kind = this.rand() < pQuake ? 'quake' : 'bloom';

    // Candidate sectors where the swarm is, near its front.
    const front = brain.front;
    let best = -1;
    let bestScore = -Infinity;
    for (let s = 0; s < n; s++) {
      if (!brain.openFrac[s] && kind === 'bloom') continue;
      const h = brain.heat[s];
      if (h < 0.05) continue;
      const p = brain.progress[s];
      let score;
      if (kind === 'quake') {
        // Just behind the front, where the swarm presses against the maze.
        score = -Math.abs(p - (front - 0.03)) * 6 + Math.sqrt(h) * 0.1;
      } else {
        // The swarm's busy road leading up to the front.
        score = Math.sqrt(h) - Math.max(0, front - 0.25 - p) * 4 - Math.max(0, p - front) * 4;
      }
      score += this.rand() * 0.3;
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    if (best < 0) return null;
    const ss = brain.ss;
    const W = this.sim.maze.width;
    const x = ((best % G) + 0.5) * ss;
    const y = (Math.floor(best / G) + 0.5) * ss;
    const r = this.cfg.radius;
    return {
      kind,
      x,
      y,
      radius: r.base + r.perWidth * W,
      chance: kind === 'quake' ? this.cfg.quakeChance : this.cfg.bloomChance,
      stalled,
      surging,
    };
  }
}
