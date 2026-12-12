// Records every unit's recent path on the GPU so the replay can show the real winning unit.
//
// How it works (see docs/RENDERING.md for the reasoning):
// - Every `samplePeriod` ticks, each unit's cell is compared with its cell at the previous
//   sample. The step (dx, dy), each in -8..7, is packed into one byte and written into a ring
//   of `slots` samples. Bytes are packed three per float channel (24 bits are exact in a
//   float32), so one RGBA32F texel holds 12 samples. A "page" is one texel per unit.
// - A small "last" texture keeps, per unit: last sampled cell, samples in this life, energy at
//   that sample (energy jumping up means the unit respawned).
// - Every tick a scatter pass looks for a unit that died at the exit this tick and copies its
//   death position and its "last" texel into a 2 x 1 winner texture.
// - On a win, the CPU reads the winner texture and that unit's texel of every page, then walks
//   the steps backwards from the last sampled cell. Nothing per-unit ever reaches the CPU
//   except for that one unit.
// Memory: (pages + 1 + 2) RGBA32F texels per active unit, allocated only for active rows.

import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { createTarget, FullscreenPass, GLSL_COMMON } from '../sim/gpu.js';

const SAMPLES_PER_PAGE = 12;

const UNIT_COMMON = /* glsl */ `
uniform sampler2D uUnitsA;
uniform sampler2D uUnitsB;
uniform sampler2D uLast;
uniform int uUnitSide;
uniform int uActive;
uniform float uMaxCount;

// Returns the new "last" texel and writes the packed step byte.
vec4 sampleUnit(ivec2 uc, out uint stepByte) {
  stepByte = 0x88u; // (0, 0)
  int id = uc.y * uUnitSide + uc.x;
  if (id >= uActive) return vec4(0.0);
  vec4 A = texelFetch(uUnitsA, uc, 0);
  vec4 B = texelFetch(uUnitsB, uc, 0);
  if (B.y <= 0.0) return vec4(0.0);
  vec4 L = texelFetch(uLast, uc, 0);
  vec2 cell = floor(A.xy);
  ivec2 d = ivec2(cell - L.xy);
  bool reset = L.z < 0.5 || A.w > L.w + 0.5 || abs(d.x) > 7 || abs(d.y) > 7;
  if (reset) return vec4(cell, 1.0, A.w);
  stepByte = uint(d.x + 8) | (uint(d.y + 8) << 4u);
  return vec4(cell, min(L.z + 1.0, uMaxCount), A.w);
}
`;

const LAST_FRAG = UNIT_COMMON + /* glsl */ `
out vec4 outColor;
void main() {
  uint b;
  outColor = sampleUnit(ivec2(gl_FragCoord.xy), b);
}
`;

const PAGE_FRAG = UNIT_COMMON + /* glsl */ `
uniform sampler2D uPage;
uniform int uChannel;
uniform uint uShift;
out vec4 outColor;
void main() {
  ivec2 uc = ivec2(gl_FragCoord.xy);
  uint b;
  sampleUnit(uc, b);
  vec4 P = texelFetch(uPage, uc, 0);
  // The word is an exact integer below 2^24. No + 0.5 here: above 2^23 that rounds odd values up.
  uint v = uint(P[uChannel]);
  v = (v & ~(0xFFu << uShift)) | (b << uShift);
  P[uChannel] = float(v);
  outColor = P;
}
`;

// Copies a texture into a target of a different height (rows beyond the source become zero).
const RESIZE_FRAG = /* glsl */ `
uniform sampler2D uSrc;
uniform int uSrcRows;
out vec4 outColor;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  outColor = c.y < uSrcRows ? texelFetch(uSrc, c, 0) : vec4(0.0);
}
`;

const CAPTURE_VERT = /* glsl */ `
uniform sampler2D uUnitsA;
uniform sampler2D uUnitsB;
uniform sampler2D uLast;
uniform int uUnitSide;
uniform int uActive;
uniform float uSamples;
uniform float uTick;
flat out vec4 vValue;
void main() {
  int id = gl_VertexID / 2;
  int which = gl_VertexID - id * 2;
  ivec2 uc = ivec2(id % uUnitSide, id / uUnitSide);
  gl_PointSize = 1.0;
  gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  vValue = vec4(0.0);
  if (id >= uActive) return;
  vec4 B = texelFetch(uUnitsB, uc, 0);
  // Died this tick (hp == -1) with best progress 1: reached the exit (see UNITS_FRAG).
  if (B.y > -0.5 || B.y < -1.5 || B.z < 1.0) return;
  if (which == 0) {
    vec4 A = texelFetch(uUnitsA, uc, 0);
    vValue = vec4(A.xy, float(id), uTick);
  } else {
    vec4 L = texelFetch(uLast, uc, 0);
    vValue = vec4(L.xyz, uSamples);
  }
  gl_Position = vec4((float(which) + 0.5) - 1.0, 0.0, 0.0, 1.0);
}
`;

const CAPTURE_FRAG = /* glsl */ `
flat in vec4 vValue;
out vec4 outColor;
void main() { outColor = vValue; }
`;

export class PathRecorder {
  constructor(renderer, sim) {
    this.renderer = renderer;
    this.unitSide = sim.unitSide;
    this.period = CONFIG.replay.samplePeriod;
    // Enough slots for the longest possible life (Stamina trait maxed), plus one page of slack
    // for readback latency, unless that would exceed the memory budget at this tier's full
    // capacity. Then the ring is shorter and a very long life replays only its last part.
    const traits = (CONFIG.economy && CONFIG.economy.traits) || {};
    const stamina = 1 + (traits.staminaPerLevel || 0) * (traits.maxLevel || 0);
    const lifeTicks = (CONFIG.units.maxEnergy * stamina) / CONFIG.units.moveCost;
    const wanted = Math.ceil(lifeTicks / this.period / SAMPLES_PER_PAGE) + 1;
    const budget = Math.floor((CONFIG.replay.historyBudgetMB * 1048576) / (sim.capacity * 16)) - 3;
    this.pages = Math.max(4, Math.min(wanted, budget));
    this.slots = this.pages * SAMPLES_PER_PAGE;
    this.samples = 0; // samples taken so far (global, all units share slot indexing)
    this.rows = 0;
    this.pageTargets = [];
    this.spare = null;
    this.last = null; // { read, write }
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    const common = {
      uUnitsA: { value: null },
      uUnitsB: { value: null },
      uLast: { value: null },
      uUnitSide: { value: this.unitSide },
      uActive: { value: 0 },
      uMaxCount: { value: this.slots },
    };
    this.lastPass = new FullscreenPass(LAST_FRAG, common);
    this.pagePass = new FullscreenPass(PAGE_FRAG, {
      ...common,
      uPage: { value: null },
      uChannel: { value: 0 },
      uShift: { value: 0 },
    });
    // Both passes share uniform objects so one update serves both.
    for (const k of Object.keys(common)) this.pagePass.uniforms[k] = this.lastPass.uniforms[k];
    this.resizePass = new FullscreenPass(RESIZE_FRAG, { uSrc: { value: null }, uSrcRows: { value: 0 } });

    this.winner = createTarget(2, 1);
    this.captureMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: GLSL_COMMON + CAPTURE_VERT,
      fragmentShader: GLSL_COMMON + CAPTURE_FRAG,
      uniforms: {
        uUnitsA: { value: null },
        uUnitsB: { value: null },
        uLast: { value: null },
        uUnitSide: { value: this.unitSide },
        uActive: { value: 0 },
        uSamples: { value: 0 },
        uTick: { value: 0 },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this.captureGeom = new THREE.BufferGeometry();
    this.captureCount = 0;
    this.capturePoints = new THREE.Points(this.captureGeom, this.captureMat);
    this.capturePoints.frustumCulled = false;
    this.captureScene = new THREE.Scene();
    this.captureScene.add(this.capturePoints);
  }

  /** Bytes of GPU memory used right now (for the docs and the debug HUD). */
  get bytes() {
    return this.rows * this.unitSide * 16 * (this.pages + 3) + 32;
  }

  ensureRows(active) {
    const need = Math.max(1, Math.ceil(active / this.unitSide));
    if (need <= this.rows) return;
    let rows = 1;
    while (rows < need) rows *= 2;
    rows = Math.min(rows, this.unitSide);
    const r = this.renderer;
    const prev = r.getRenderTarget();
    const regrow = (old) => {
      const t = createTarget(this.unitSide, rows);
      this.resizePass.uniforms.uSrc.value = old ? old.texture : null;
      this.resizePass.uniforms.uSrcRows.value = old ? this.rows : 0;
      if (old) {
        this.resizePass.render(r, this.camera, t);
        old.dispose();
      } else {
        clear(r, t);
      }
      return t;
    };
    this.pageTargets = Array.from({ length: this.pages }, (_, i) => regrow(this.pageTargets[i]));
    if (this.spare) this.spare.dispose();
    this.spare = createTarget(this.unitSide, rows);
    if (this.last) this.last.write.dispose();
    this.last = { read: regrow(this.last && this.last.read), write: createTarget(this.unitSide, rows) };
    this.rows = rows;
    r.setRenderTarget(prev);
  }

  /** Forget everything (new maze: units are reset anyway). */
  reset() {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    if (this.last) {
      clear(r, this.last.read);
      clear(r, this.last.write);
    }
    clear(r, this.winner);
    r.setRenderTarget(prev);
    this.winnerTick = -1;
  }

  /** Call right after every sim.step(). */
  afterStep(sim) {
    const active = sim.activeUnits;
    this.ensureRows(active);
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    const tex = sim.textures;

    // 1. Winner capture (before sampling, so it sees the "last" texel of the life that ended).
    if (this.captureCount !== active * 2) {
      this.captureCount = active * 2;
      this.captureGeom.setAttribute('position', new THREE.BufferAttribute(new Uint8Array(Math.max(2, active * 2)), 1));
      this.captureGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
    }
    this.captureGeom.setDrawRange(0, active * 2);
    const cu = this.captureMat.uniforms;
    cu.uUnitsA.value = tex.unitsA;
    cu.uUnitsB.value = tex.unitsB;
    cu.uLast.value = this.last.read.texture;
    cu.uActive.value = active;
    cu.uSamples.value = this.samples;
    cu.uTick.value = sim.tick;
    r.setRenderTarget(this.winner);
    r.render(this.captureScene, this.camera);

    // 2. Path sample every `period` ticks.
    if (sim.tick % this.period === 0) {
      const u = this.lastPass.uniforms;
      u.uUnitsA.value = tex.unitsA;
      u.uUnitsB.value = tex.unitsB;
      u.uLast.value = this.last.read.texture;
      u.uActive.value = active;
      const slot = this.samples % this.slots;
      const page = Math.floor(slot / SAMPLES_PER_PAGE);
      const inPage = slot % SAMPLES_PER_PAGE;
      const pu = this.pagePass.uniforms;
      pu.uPage.value = this.pageTargets[page].texture;
      pu.uChannel.value = Math.floor(inPage / 3);
      pu.uShift.value = (inPage % 3) * 8;
      this.pagePass.render(r, this.camera, this.spare);
      const old = this.pageTargets[page];
      this.pageTargets[page] = this.spare;
      this.spare = old;
      this.lastPass.render(r, this.camera, this.last.write);
      const t = this.last.read;
      this.last.read = this.last.write;
      this.last.write = t;
      this.samples++;
    }

    r.autoClear = prevAutoClear;
    r.setRenderTarget(prevTarget);
  }

  /**
   * Reads back the most recent unit that reached the exit and rebuilds its path.
   * Resolves to { id, points: [{x, y}], sampled: n, tick } in cell units, or null.
   */
  async readWinnerPath() {
    const rec = await this.renderer.readRenderTargetPixelsAsync(this.winner, 0, 0, 2, 1, new Float32Array(8));
    const [dx, dy, idF, tick, lx, ly, countF, samplesAtDeath] = rec;
    if (!(dx > 0)) return null; // cleared texture: nobody reached the exit yet
    const id = Math.round(idF);
    const path = await this.decode(id, lx, ly, countF, samplesAtDeath);
    if (!path) return null;
    path.points.push({ x: dx, y: dy });
    path.tick = tick;
    return path;
  }

  /** The current life's sampled path of a living unit (for tests and debugging). */
  async readUnitPath(id) {
    const ux = id % this.unitSide;
    const uy = Math.floor(id / this.unitSide);
    const L = await this.renderer.readRenderTargetPixelsAsync(this.last.read, ux, uy, 1, 1, new Float32Array(4));
    return this.decode(id, L[0], L[1], L[2], this.samples);
  }

  // Walks the ring backwards from the last sampled cell (lx, ly), taken as sample number
  // samplesAt - 1, for count samples.
  async decode(id, lx, ly, countF, samplesAt) {
    const r = this.renderer;
    const ux = id % this.unitSide;
    const uy = Math.floor(id / this.unitSide);
    if (uy >= this.rows) return null;
    const samplesAtRead = this.samples;
    const bufs = await Promise.all(this.pageTargets.map((t) => r.readRenderTargetPixelsAsync(t, ux, uy, 1, 1, new Float32Array(4))));
    const pages = bufs.map((b) => Array.from(b, (v) => Math.round(v)));
    // Steps written after samplesAt overwrote the oldest slots of this unit's ring.
    const overwritten = samplesAtRead - samplesAt;
    const count = Math.max(0, Math.min(Math.round(countF), this.slots - overwritten));
    const cells = [];
    if (count > 0) {
      let cx = lx;
      let cy = ly;
      cells.push({ x: cx + 0.5, y: cy + 0.5 });
      for (let k = 0; k < count - 1; k++) {
        const slot = (((samplesAt - 1 - k) % this.slots) + this.slots) % this.slots;
        const page = Math.floor(slot / SAMPLES_PER_PAGE);
        const inPage = slot % SAMPLES_PER_PAGE;
        const word = pages[page][Math.floor(inPage / 3)];
        const byte = (word >>> ((inPage % 3) * 8)) & 0xff;
        cx -= (byte & 15) - 8;
        cy -= (byte >>> 4) - 8;
        cells.push({ x: cx + 0.5, y: cy + 0.5 });
      }
      cells.reverse();
    }
    return { id, points: cells, sampled: count };
  }

  dispose() {
    for (const t of [...this.pageTargets, this.spare, this.winner, this.last && this.last.read, this.last && this.last.write]) t && t.dispose();
    for (const p of [this.lastPass, this.pagePass, this.resizePass]) p.dispose();
    this.captureMat.dispose();
    this.captureGeom.dispose();
  }
}

function clear(renderer, target) {
  const c = new THREE.Color();
  renderer.getClearColor(c);
  const a = renderer.getClearAlpha();
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, false, false);
  renderer.setClearColor(c, a);
}
