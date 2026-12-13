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

// Site map for mass turret placement: each texel covers a block x block patch of the maze and
// returns its best turret site: a soft or hard wall cell (outside the zones) beside open ground,
// scored by the traffic (pheromone) on the open cells around it. If the patch has no such wall
// (the swarm dug it flat), an empty open cell next to traffic can host a turret instead, at half
// the score. Output: x, y, traffic, 1 (or 0 when the block has no site).
const SITE_FRAG = /* glsl */ `
uniform sampler2D uWorld;
uniform sampler2D uFields;
uniform sampler2D uInfo;
uniform sampler2D uDeposit;
uniform ivec2 uSize;
uniform int uBlock;
out vec4 outColor;
int T(ivec2 p) {
  if (p.x < 1 || p.y < 1 || p.x >= uSize.x - 1 || p.y >= uSize.y - 1) return 3;
  return int(texelFetch(uWorld, p, 0).r + 0.5);
}
float traffic(ivec2 p) {
  float t = 0.0;
  for (int dy = -2; dy <= 2; dy++)
    for (int dx = -2; dx <= 2; dx++) {
      ivec2 q = p + ivec2(dx, dy);
      if (T(q) == 0) t += log(1.0 + 10.0 * texelFetch(uFields, q, 0).r);
    }
  return t;
}
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * uBlock;
  vec4 best = vec4(0.0);
  float bestScore = 0.0;
  for (int dy = 0; dy < 16; dy++) {
    if (dy >= uBlock) break;
    for (int dx = 0; dx < 16; dx++) {
      if (dx >= uBlock) break;
      ivec2 c = base + ivec2(dx, dy);
      int t = T(c);
      if (t == 3 || t == 4 || texelFetch(uInfo, c, 0).g > 0.5) continue;
      float score = 0.0;
      if (t == 1 || t == 2) {
        if (T(c + ivec2(1, 0)) != 0 && T(c - ivec2(1, 0)) != 0 && T(c + ivec2(0, 1)) != 0 && T(c - ivec2(0, 1)) != 0) continue;
        score = traffic(c) + 0.01;
      } else if (texelFetch(uDeposit, c, 0).b < 0.5) {
        score = traffic(c) * 0.5 + 0.005;
      }
      if (score > bestScore) { bestScore = score; best = vec4(vec2(c), score, 1.0); }
    }
  }
  outColor = best;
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
    this.sitePass = new FullscreenPass(SITE_FRAG, {
      uWorld: { value: null },
      uFields: { value: null },
      uInfo: { value: null },
      uDeposit: { value: null },
      uSize: { value: new THREE.Vector2(1, 1) },
      uBlock: { value: 1 },
    });
    this.siteTarget = null;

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
    // Site map: up to siteBlocks^2 blocks, each at most 16 x 16 cells.
    const block = Math.min(16, Math.max(1, Math.ceil(Math.max(maze.width, maze.height) / (this.cfg.siteBlocks || 128))));
    this.siteW = Math.ceil(maze.width / block);
    this.siteH = Math.ceil(maze.height / block);
    if (this.siteTarget) this.siteTarget.dispose();
    this.siteTarget = this.cfg.turretDensity ? createTarget(this.siteW, this.siteH) : null;
    this.sitePass.uniforms.uBlock.value = block;
    this.sitePass.uniforms.uSize.value.set(maze.width, maze.height);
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
      const tstate = new Float32Array(sim.turretTexW * sim.turretTexH * 4);
      const turretP = r.readRenderTargetPixelsAsync(sim.turretState.read, 0, 0, sim.turretTexW, sim.turretTexH, tstate);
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
      // Site map for mass turret placement.
      let siteBuf = null;
      let siteP = null;
      if (this.siteTarget) {
        const su = this.sitePass.uniforms;
        su.uWorld.value = sim.world.read.texture;
        su.uFields.value = sim.fields.read.texture;
        su.uInfo.value = sim.infoTex;
        su.uDeposit.value = sim.deposit.texture;
        this.sitePass.render(r, this.camera, this.siteTarget);
        siteBuf = new Float32Array(this.siteW * this.siteH * 4);
        siteP = r.readRenderTargetPixelsAsync(this.siteTarget, 0, 0, this.siteW, this.siteH, siteBuf);
      }
      await Promise.all([heatP, turretP, probeP, siteP]);
      if (epoch !== this.epoch) return;

      const turretAlive = new Float32Array(T);
      for (let i = 0; i < T; i++) turretAlive[i] = tstate[i * 4];
      const cellTypes = new Map();
      probes.forEach((i, k) => cellTypes.set(i, Math.round(probeBuf[k * 4])));
      if (siteBuf) {
        const sites = [];
        let maxTraffic = 0;
        for (let i = 0; i < this.siteW * this.siteH; i++) {
          if (siteBuf[i * 4 + 3] < 0.5) continue;
          const x = Math.round(siteBuf[i * 4]);
          const y = Math.round(siteBuf[i * 4 + 1]);
          const traffic = siteBuf[i * 4 + 2];
          maxTraffic = Math.max(maxTraffic, traffic);
          sites.push({ x, y, traffic, sector: brain.sectorOf(x, y) });
        }
        brain.siteMap = { sites, maxTraffic };
      }
      const stats = brain.observe({ heat, dt, turretAlive, cellTypes, swarmProgress: this.swarmProgress });
      if (brain.alarm) this.emit('alarm', { ...brain.alarm, tick: sim.tick, maze: sim.maze.n, exit: sim.maze.exit, purge: this.startPurge() });

      // Withered membranes crumble; so do the weakest turrets when upkeep runs the budget dry.
      const gone = brain.expire();
      const starved = brain.starve();
      for (const st of starved) sim.turretOwner[st.slot] = 2; // withered: no bounty
      gone.push(...starved);
      if (gone.length) {
        sim.applyCellEdits(gone.flatMap((st) => st.cells.map((i) => ({ x: i % W, y: Math.floor(i / W), kind: 'crumble', hp: 0 }))));
        this.emit('wither', gone);
      }

      // 2. Plan, then resolve each order against the current world around its sector.
      const orders = brain.plan();
      for (const order of orders) {
        if (order.cellSite) {
          // Mass placement: the site map already chose the cell.
          const site = brain.cellSiteFor(order);
          if (!site) continue;
          this.queue(order, site);
          continue;
        }
        const rect = brain.sectorRect(order.sector, 1);
        const buf = new Float32Array(rect.w * rect.h * 4);
        await r.readRenderTargetPixelsAsync(sim.world.read, rect.x, rect.y, rect.w, rect.h, buf);
        if (epoch !== this.epoch) return;
        const types = new Uint8Array(rect.w * rect.h);
        for (let i = 0; i < types.length; i++) types[i] = Math.round(buf[i * 4]);
        const site = brain.resolveSite(order, { ...rect, types });
        if (!site) continue;
        this.queue(order, site);
      }
      stats.orders = orders.map((o) => o.action);
      this.emit('cycle', stats);
    } finally {
      if (epoch === this.epoch) this.busy = false;
    }
  }

  /** Commit a resolved order and start its telegraph. */
  queue(order, site) {
    const sim = this.sim;
    const structure = this.brain.commit(order, site);
    // Stagger mass builds a little so a batch lands as a ripple, not all in one frame.
    const stagger = order.cellSite ? Math.floor(this.pending.length % 12) * 2 : 0;
    const build = {
      action: order.action,
      site,
      structure,
      sector: order.sector,
      decidedTick: sim.tick,
      emergency: !!order.emergency,
      landTick: sim.tick + stagger + Math.round((order.emergency ? this.cfg.alarm.telegraphSeconds : this.cfg.telegraphSeconds) * CONFIG.ticksPerSecond),
    };
    this.pending.push(build);
    this.emit('intent', build);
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
    for (const x of [this.heatTarget, this.heatRead, this.probeTarget, this.siteTarget]) x && x.dispose();
    this.sitePass.dispose();
    this.heatPass.dispose();
    this.probePass.dispose();
    this.probeTex.dispose();
  }
}
