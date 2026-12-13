// Turns what the swarm destroys into energy (the MOBA-style income).
//
// Walls: every harvestInterval the GPU sums, over all cells that have been dug out
// (world.B dug flag), the reward stored in info.B (soft 1, hard 4). A chain of 8x8 reduction
// passes shrinks the maze to 1 texel, which is read back asynchronously (one float4).
// The growth of that total since the last read is the digging income.
//
// Turrets: the 64x1 turret state texture is read back on the same schedule. A turret that was
// alive and now is not pays a bounty of turretPerMaze x maze number.

import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { FullscreenPass, createTarget } from '../sim/gpu.js';

const BLOCK = 8;

const REDUCE_FIRST = /* glsl */ `
uniform sampler2D uWorld;
uniform sampler2D uInfo;
uniform ivec2 uSrcSize;
out vec4 outSum;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * ${BLOCK};
  float reward = 0.0;
  float cells = 0.0;
  for (int dy = 0; dy < ${BLOCK}; dy++) {
    for (int dx = 0; dx < ${BLOCK}; dx++) {
      ivec2 p = base + ivec2(dx, dy);
      if (p.x >= uSrcSize.x || p.y >= uSrcSize.y) continue;
      if (texelFetch(uWorld, p, 0).b > 0.5) {
        reward += texelFetch(uInfo, p, 0).b;
        cells += 1.0;
      }
    }
  }
  outSum = vec4(reward, cells, 0.0, 1.0);
}
`;

const REDUCE_NEXT = /* glsl */ `
uniform sampler2D uSrc;
uniform ivec2 uSrcSize;
out vec4 outSum;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * ${BLOCK};
  vec2 s = vec2(0.0);
  for (int dy = 0; dy < ${BLOCK}; dy++) {
    for (int dx = 0; dx < ${BLOCK}; dx++) {
      ivec2 p = base + ivec2(dx, dy);
      if (p.x >= uSrcSize.x || p.y >= uSrcSize.y) continue;
      s += texelFetch(uSrc, p, 0).rg;
    }
  }
  outSum = vec4(s, 0.0, 1.0);
}
`;

export class Harvester {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {import('../sim/simulation.js').Simulation} sim
   * @param {(e: {source: string, amount: number, x?: number, y?: number, cells?: number}) => void} onIncome
   */
  constructor(renderer, sim, onIncome) {
    this.renderer = renderer;
    this.sim = sim;
    this.onIncome = onIncome;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.first = new FullscreenPass(REDUCE_FIRST, { uWorld: { value: null }, uInfo: { value: null }, uSrcSize: { value: new THREE.Vector2() } });
    this.next = new FullscreenPass(REDUCE_NEXT, { uSrc: { value: null }, uSrcSize: { value: new THREE.Vector2() } });
    this.levels = [];
    this.epoch = -1;
    this.lastTick = 0;
    this.busy = false;
    this.sumBuf = new Float32Array(4);
    this.turretBuf = new Float32Array(CONFIG.turrets.maxTurrets * 4);
    this.enabled = true;
  }

  /** Rebuild the reduction chain for a new maze size and reset the running totals. */
  resetForMaze() {
    const m = this.sim.maze;
    for (const t of this.levels) t.dispose();
    this.levels = [];
    let w = m.width;
    let h = m.height;
    do {
      w = Math.ceil(w / BLOCK);
      h = Math.ceil(h / BLOCK);
      this.levels.push(createTarget(w, h));
    } while (w > 1 || h > 1);
    this.epoch = this.sim.mazeEpoch;
    this.lastReward = 0;
    this.lastCells = 0;
    this.alive = m.turrets.map(() => true);
    this.lastTick = this.sim.tick;
  }

  /** Call once per frame after the sim stepped. Starts a readback when one is due. */
  update() {
    const sim = this.sim;
    if (!sim.maze) return;
    if (this.epoch !== sim.mazeEpoch) this.resetForMaze();
    if (!this.enabled || this.busy) return;
    if (sim.tick - this.lastTick < CONFIG.economy.harvestInterval * CONFIG.ticksPerSecond) return;
    this.lastTick = sim.tick;
    this.sample();
  }

  sample() {
    const r = this.renderer;
    const sim = this.sim;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    let u = this.first.uniforms;
    u.uWorld.value = sim.textures.world;
    u.uInfo.value = sim.textures.info;
    u.uSrcSize.value.set(sim.maze.width, sim.maze.height);
    this.first.render(r, this.camera, this.levels[0]);
    for (let i = 1; i < this.levels.length; i++) {
      u = this.next.uniforms;
      u.uSrc.value = this.levels[i - 1].texture;
      u.uSrcSize.value.set(this.levels[i - 1].width, this.levels[i - 1].height);
      this.next.render(r, this.camera, this.levels[i]);
    }
    r.autoClear = prevAutoClear;
    r.setRenderTarget(prevTarget);

    this.busy = true;
    const epoch = sim.mazeEpoch;
    const top = this.levels[this.levels.length - 1];
    Promise.all([
      r.readRenderTargetPixelsAsync(top, 0, 0, 1, 1, this.sumBuf),
      r.readRenderTargetPixelsAsync(sim.turretState.read, 0, 0, sim.turretTexW, sim.turretTexH, this.turretBuf),
    ])
      .then(([sum, turrets]) => {
        if (epoch !== this.sim.mazeEpoch) return;
        this.collect(sum, turrets);
      })
      .catch((e) => console.warn('harvest readback failed', e))
      .finally(() => (this.busy = false));
  }

  collect(sum, turrets) {
    const reward = sum[0];
    const cells = sum[1];
    // max(0, ...) in case walls ever regrow: the economy never takes energy back.
    // Whole energy only; the fraction carries over to the next read.
    const paid = Math.floor(reward - this.lastReward);
    const newCells = Math.max(0, Math.round(cells - this.lastCells));
    this.lastCells = Math.max(this.lastCells, cells);
    if (paid >= 1) {
      this.lastReward += paid;
      this.onIncome({ source: 'digging', amount: paid, cells: newCells });
    } else if (newCells) this.onIncome({ source: 'digging', amount: 0, cells: newCells });

    const m = this.sim.maze;
    const rw = CONFIG.economy.rewards;
    const owner = this.sim.turretOwner;
    // All slots, including turrets the Architect (src/enemy/) grows during the maze; a slot can be
    // reused after its turret dies, so a slot that comes alive again is tracked again.
    const count = this.sim.turretCount ?? m.turrets.length;
    const defs = this.sim.turretDefsData;
    for (let i = 0; i < count; i++) {
      // Turret cells are diggable; R = 1 while the turret's cell is still a turret.
      const aliveNow = turrets[i * 4] > 0.5;
      if (this.alive[i] && !aliveNow) {
        this.alive[i] = false;
        const x = defs ? defs[i * 4] : m.turrets[i].x;
        const y = defs ? defs[i * 4 + 1] : m.turrets[i].y;
        // The Architect grows turrets by the hundred, so each pays a small bounty; one that
        // withered for lack of upkeep (owner 2) pays nothing.
        if (owner && owner[i] === 2) continue;
        const bounty = (owner && owner[i] ? rw.architectTurretPerMaze : rw.turretPerMaze) * m.n;
        this.onIncome({ source: 'turret', amount: bounty, x: x + 0.5, y: y + 0.5, turret: i });
      } else if (aliveNow) this.alive[i] = true;
    }
  }

  dispose() {
    for (const t of this.levels) t.dispose();
    this.first.dispose();
    this.next.dispose();
  }
}
