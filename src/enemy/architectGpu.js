// The Architect in the running game: gathers a sector heat map from the swarm on the GPU,
// runs the brain (architect.js) every cycle, and applies its builds to the simulation after a
// visible telegraph delay. Rendering of its cues lives in architectView.js.
//
//   const architect = new Architect(sim, { seed, policy: 'learn' });
//   architect.on('intent', (b) => ...)  // a build was decided; it lands in telegraphSeconds
//   architect.on('build', (b) => ...)   // a build landed
//   architect.on('cycle', (stats) => ...)
//   architect.on('alarm', (a) => ...)   // the swarm's front crossed a threshold: emergency builds follow
//
// It hooks itself to sim 'tick' and 'maze' events; nothing else needs to call it.

import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { createTarget, dataTexture, FullscreenPass, ScatterPass, clearTarget } from '../sim/gpu.js';
import { ArchitectBrain } from './architect.js';

// Every live unit adds dt to its sector's presence, and dt x its best progress while digging; a
// unit that died this tick adds its best progress as a kill (it still had energy, so damage
// killed it) or 1 as a starvation death. Units that reached the exit are ignored.
// Weighting by progress is deliberate: killing a unit near the spawn gate costs the swarm almost
// nothing (it respawns at once), stopping one that got far is what makes the game harder.
const HEAT_VERT = /* glsl */ `
uniform sampler2D uUnitsA;
uniform sampler2D uUnitsB;
uniform int uUnitSide;
uniform int uSectors;
uniform float uSectorSize;
uniform float uDt;
out vec4 vValue;
void main() {
  int id = gl_VertexID;
  ivec2 uc = ivec2(id % uUnitSide, id / uUnitSide);
  vec4 A = texelFetch(uUnitsA, uc, 0);
  vec4 B = texelFetch(uUnitsB, uc, 0);
  gl_PointSize = 1.0;
  vValue = vec4(0.0);
  gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  if (B.y > 0.0) {
    bool digging = B.w > 0.5 && B.w < 1.5;
    vValue = vec4(uDt, 0.0, digging ? uDt * B.z : 0.0, 0.0);
  } else if (B.y > -1.5 && B.y < -0.5 && B.z < 1.0) {
    vValue = A.w > 0.0 ? vec4(0.0, B.z, 0.0, 0.0) : vec4(0.0, 0.0, 0.0, 1.0);
  } else {
    return;
  }
  vec2 s = clamp(floor(A.xy / uSectorSize), vec2(0.0), vec2(float(uSectors - 1)));
  gl_Position = vec4((s + 0.5) / float(uSectors) * 2.0 - 1.0, 0.0, 1.0);
}
`;

const SCATTER_FRAG = /* glsl */ `
in vec4 vValue;
out vec4 outColor;
void main() { outColor = vValue; }
`;

// Reads the world at up to PROBES listed cells (for membrane liveness).
const PROBES = 256;
const PROBE_FRAG = /* glsl */ `
uniform sampler2D uWorld;
uniform sampler2D uProbes;
uniform int uCount;
out vec4 outColor;
void main() {
  int i = int(gl_FragCoord.x);
  if (i >= uCount) { outColor = vec4(-1.0); return; }
  vec2 p = texelFetch(uProbes, ivec2(i, 0), 0).xy;
  outColor = texelFetch(uWorld, ivec2(p), 0);
}
`;

export class Architect {
  /**
   * @param {import('../sim/simulation.js').Simulation} sim
   * @param {{ seed?:number, policy?:'learn'|'random'|'heat', config?:object }} [opts]
   */
  constructor(sim, { seed = 1, policy, config = CONFIG.architect } = {}) {
    this.sim = sim;
    this.cfg = config;
    this.enabled = config.enabled;
    this.brain = new ArchitectBrain({ seed, policy: policy || (config.learn ? 'learn' : 'random'), config });
    this.listeners = { intent: [], build: [], cycle: [], alarm: [], wither: [] };
    this.pending = []; // decided builds waiting out their telegraph
    this.busy = false;
    this.epoch = 0;
    this.swarmProgress = 0;
    const G = config.sectors;
    this.G = G;
    const caps = sim.caps;
    this.heatTarget = createTarget(G, G, { type: caps.floatBlend ? THREE.FloatType : THREE.HalfFloatType });
    this.heatRead = caps.floatBlend ? null : createTarget(G, G);
    this.heatPass = new ScatterPass(HEAT_VERT, SCATTER_FRAG, {
      uUnitsA: { value: null },
      uUnitsB: { value: null },
      uUnitSide: { value: sim.unitSide },
      uSectors: { value: G },
      uSectorSize: { value: 1 },
      uDt: { value: 1 / CONFIG.ticksPerSecond },
    }, sim.capacity, 'add');
    this.probeData = new Float32Array(PROBES * 4);
    this.probeTex = dataTexture(this.probeData, PROBES, 1);
    this.probeTarget = createTarget(PROBES, 1);
    this.probePass = new FullscreenPass(PROBE_FRAG, { uWorld: { value: null }, uProbes: { value: this.probeTex }, uCount: { value: 0 } });
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    sim.on('maze', (maze) => this.startMaze(maze));
    sim.on('tick', (tick) => this.onTick(tick));
    sim.on('breed', (s) => {
      // Smoothed swarm progress drives the mercy rule.
      this.swarmProgress += (s.meanDeathProgress - this.swarmProgress) * 0.25;
    });
    if (sim.maze) this.startMaze(sim.maze);
  }

  on(event, fn) {
    this.listeners[event].push(fn);
  }
  emit(event, data) {
    for (const fn of this.listeners[event]) fn(data);
  }

  startMaze(maze) {
    this.epoch++;
    this.pending = [];
    this.brain.pending = this.pending;
    this.busy = false;
    this.swarmProgress = 0;
    this.purge = null;
    this.purges = 0;
    this.sim.setPurge(null);
    this.brain.startMaze(maze);
    this.heatPass.uniforms.uSectorSize.value = maze.width / this.G;
    this.lastCycleTick = this.sim.tick;
    clearTarget(this.sim.renderer, this.heatTarget);
  }

  onTick(tick) {
    if (!this.enabled || !this.sim.maze) return;
    const sim = this.sim;
    const r = sim.renderer;

    // Accumulate heat from this tick's unit state.
    const hu = this.heatPass.uniforms;
    hu.uUnitsA.value = sim.units.read.textures[0];
    hu.uUnitsB.value = sim.units.read.textures[1];
    this.heatPass.geometry.setDrawRange(0, sim.activeUnits);
    this.heatPass.render(r, this.camera, this.heatTarget);

    // The purge wave, if one is rolling.
    if (this.purge) {
      const p = this.purge;
      const t = Math.min(1, (tick - p.startTick) / Math.max(1, p.endTick - p.startTick));
      const r1 = p.radius * t;
      if (t >= 1 || tick > p.endTick) {
        this.purge = null;
        sim.setPurge(null);
      } else {
        sim.setPurge({ x: p.x, y: p.y, r0: p.lastR, r1, chance: p.chance });
        p.lastR = r1;
      }
    }

    // Land builds whose telegraph has run out.
    // (Emergency builds have a shorter telegraph, so pending is not sorted by landTick.)
    if (this.pending.some((b) => b.landTick <= tick)) {
      const due = this.pending.filter((b) => b.landTick <= tick);
      const rest = this.pending.filter((b) => b.landTick > tick);
      this.pending.length = 0;
      this.pending.push(...rest);
      for (const b of due) {
        if (b.site.turret) sim.setTurret(b.site.slot, b.site.turret);
      }
      sim.applyCellEdits(due.flatMap((b) => b.site.cells));
      for (const b of due) {
        this.brain.land(b.structure);
        this.emit('build', b);
      }
    }

    const cycleTicks = Math.round(this.cfg.cycleSeconds * CONFIG.ticksPerSecond);
    if (!this.busy && tick - this.lastCycleTick >= cycleTicks) this.startCycle(tick);
  }

  async startCycle(tick) {
    const sim = this.sim;
    const r = sim.renderer;
    const brain = this.brain;
    const G = this.G;
    const epoch = this.epoch;
    const dt = (tick - this.lastCycleTick) / CONFIG.ticksPerSecond;
    this.lastCycleTick = tick;
    this.busy = true;
    try {
      // 1. Read and clear the heat map; read turret liveness; probe membrane cells.
      const heatSrc = this.heatRead ? (sim.copy(this.heatTarget.texture, this.heatRead), this.heatRead) : this.heatTarget;
      const heat = new Float32Array(G * G * 4);
      const heatP = r.readRenderTargetPixelsAsync(heatSrc, 0, 0, G, G, heat);
      clearTarget(r, this.heatTarget);
      const T = CONFIG.turrets.maxTurrets;
      const tstate = new Float32Array(T * 4);
      const turretP = r.readRenderTargetPixelsAsync(sim.turretState.read, 0, 0, T, 1, tstate);
      const probes = brain.probeCells().slice(0, PROBES);
      const W = sim.maze.width;
      probes.forEach((i, k) => this.probeData.set([i % W, Math.floor(i / W)], k * 4));
      this.probeTex.needsUpdate = true;
      const pu = this.probePass.uniforms;
      pu.uCount.value = probes.length;
      pu.uWorld.value = sim.world.read.texture;
      this.probePass.render(r, this.camera, this.probeTarget);
      const probeBuf = new Float32Array(PROBES * 4);
      const probeP = r.readRenderTargetPixelsAsync(this.probeTarget, 0, 0, PROBES, 1, probeBuf);
      await Promise.all([heatP, turretP, probeP]);
      if (epoch !== this.epoch) return;

      const turretAlive = new Float32Array(T);
      for (let i = 0; i < T; i++) turretAlive[i] = tstate[i * 4];
      const cellTypes = new Map();
      probes.forEach((i, k) => cellTypes.set(i, Math.round(probeBuf[k * 4])));
      const stats = brain.observe({ heat, dt, turretAlive, cellTypes, swarmProgress: this.swarmProgress });
      if (brain.alarm) this.emit('alarm', { ...brain.alarm, tick: sim.tick, maze: sim.maze.n, exit: sim.maze.exit, purge: this.startPurge() });

      // Withered membranes crumble.
      const gone = brain.expire();
      if (gone.length) {
        sim.applyCellEdits(gone.flatMap((st) => st.cells.map((i) => ({ x: i % W, y: Math.floor(i / W), kind: 'crumble', hp: 0 }))));
        this.emit('wither', gone);
      }

      // 2. Plan, then resolve each order against the current world around its sector.
      const orders = brain.plan();
      for (const order of orders) {
        const rect = brain.sectorRect(order.sector, 1);
        const buf = new Float32Array(rect.w * rect.h * 4);
        await r.readRenderTargetPixelsAsync(sim.world.read, rect.x, rect.y, rect.w, rect.h, buf);
        if (epoch !== this.epoch) return;
        const types = new Uint8Array(rect.w * rect.h);
        for (let i = 0; i < types.length; i++) types[i] = Math.round(buf[i * 4]);
        const site = brain.resolveSite(order, { ...rect, types });
        if (!site) continue;
        const structure = brain.commit(order, site);
        const build = {
          action: order.action,
          site,
          structure,
          sector: order.sector,
          decidedTick: sim.tick,
          emergency: !!order.emergency,
          landTick: sim.tick + Math.round((order.emergency ? this.cfg.alarm.telegraphSeconds : this.cfg.telegraphSeconds) * CONFIG.ticksPerSecond),
        };
        this.pending.push(build);
        this.emit('intent', build);
      }
      stats.orders = orders.map((o) => o.action);
      this.emit('cycle', stats);
    } finally {
      if (epoch === this.epoch) this.busy = false;
    }
  }

  /** Send a purge wave from the exit to just past the swarm's front (see CONFIG.architect.alarm.purge). */
  startPurge() {
    const pc = this.cfg.alarm.purge;
    const brain = this.brain;
    const maze = this.sim.maze;
    if (!pc || brain.frontSector < 0) return null;
    const ex = maze.exit;
    const x = (ex.x0 + ex.x1) / 2;
    const y = (ex.y0 + ex.y1) / 2;
    const G = brain.G;
    const fx = ((brain.frontSector % G) + 0.5) * brain.ss;
    const fy = (Math.floor(brain.frontSector / G) + 0.5) * brain.ss;
    const radius = Math.hypot(fx - x, fy - y) + brain.ss + pc.margin;
    const tps = CONFIG.ticksPerSecond;
    const chance = pc.chance * Math.pow(pc.decay, this.purges++);
    this.purge = { x, y, radius, chance, lastR: 0, startTick: this.sim.tick, endTick: this.sim.tick + Math.round(pc.seconds * tps) };
    return this.purge;
  }

  /** Learned state for persistence between runs (meta progression can store this). */
  save() {
    return this.brain.toJSON();
  }
  load(data) {
    this.brain.load(data);
  }

  dispose() {
    for (const x of [this.heatTarget, this.heatRead, this.probeTarget]) x && x.dispose();
    this.heatPass.dispose();
    this.probePass.dispose();
    this.probeTex.dispose();
  }
}
