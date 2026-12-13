// Visual cues for the Architect, drawn over any view in maze cell coordinates. No text:
//   - gaze: a faint coral haze over the sectors the Architect currently values most
//     (it "looks" at your swarm before it builds)
//   - telegraph: a ring closing in on a site for telegraphSeconds before a build lands
//   - landing: a short ring burst when it lands
//   - ownership: thin coral rings on turrets it grew (one extra ring per upgrade) and on membrane cells
//   - alarm: coral waves rolling out from the exit when the swarm's front crosses a threshold
//   - front: a small blue ring breathing at the furthest point the swarm holds
//   - maze events: a blue ripple (quake, helps the swarm) or a closing coral ring (bloom, helps the maze)
//     during the telegraph, then a burst when it strikes
// Colours follow the Night style: danger coral #ff6d60.
//
//   const av = new ArchitectView(renderer, architect);
//   // each frame, after the main view:  av.render(camera, sim.tick + tickFraction)

import * as THREE from 'three';
import { CONFIG } from '../config.js';

const DANGER = new THREE.Color(0xff6d60);
const PATH = new THREE.Color(0x7ea6ff); // exit/path blue: things that favour the swarm
const MAX_RINGS = 4096;

const GAZE_VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const GAZE_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
uniform sampler2D uAttention;
uniform vec3 uColor;
uniform float uTime;
uniform float uStrength;
out vec4 outColor;
void main() {
  float a = texture(uAttention, vUv).r;
  float breathe = 0.75 + 0.25 * sin(uTime * 2.2);
  outColor = vec4(uColor, a * a * uStrength * breathe);
}
`;

const RING_VERT = /* glsl */ `
in vec3 position;
in vec4 aRing; // x, y, radius, alpha
in float aWidth;
in float aTint; // 0 = danger coral, 1 = path blue
uniform mat4 projectionMatrix;
uniform mat4 modelViewMatrix;
out vec2 vLocal;
out float vAlpha;
out float vWidth;
out float vRadius;
out float vTint;
void main() {
  vTint = aTint;
  float pad = aRing.z + aWidth + 0.5;
  vLocal = position.xy * pad;
  vAlpha = aRing.w;
  vWidth = aWidth;
  vRadius = aRing.z;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(aRing.xy + vLocal, 0.02, 1.0);
}
`;
const RING_FRAG = /* glsl */ `
precision highp float;
in vec2 vLocal;
in float vAlpha;
in float vWidth;
in float vRadius;
in float vTint;
uniform vec3 uColor;
uniform vec3 uColor2;
out vec4 outColor;
void main() {
  float d = abs(length(vLocal) - vRadius);
  float aa = fwidth(length(vLocal)) * 1.2;
  float a = 1.0 - smoothstep(vWidth * 0.5, vWidth * 0.5 + aa, d);
  if (a * vAlpha < 0.004) discard;
  outColor = vec4(mix(uColor, uColor2, vTint), a * vAlpha);
}
`;

export class ArchitectView {
  constructor(renderer, architect, events = null) {
    this.renderer = renderer;
    this.architect = architect;
    this.events = events;
    this.waves = []; // alarm waves { x, y, tick, size }
    this.strikes = []; // maze events that just struck { x, y, r, tint, tick }
    this.withers = []; // structures that just withered
    this.scene = new THREE.Scene();
    this.visible = true;
    this.bursts = []; // { x, y, tick }
    const G = architect.G;

    this.attData = new Float32Array(G * G * 4);
    this.attTex = new THREE.DataTexture(this.attData, G, G, THREE.RGBAFormat, THREE.FloatType);
    this.attTex.minFilter = THREE.LinearFilter;
    this.attTex.magFilter = THREE.LinearFilter;
    this.gazeMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: GAZE_VERT,
      fragmentShader: GAZE_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { uAttention: { value: this.attTex }, uColor: { value: DANGER }, uTime: { value: 0 }, uStrength: { value: 0.1 } },
    });
    this.gaze = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.gazeMat);
    this.gaze.frustumCulled = false;
    this.scene.add(this.gaze);

    const quad = new THREE.InstancedBufferGeometry();
    quad.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    quad.setIndex([0, 1, 2, 0, 2, 3]);
    this.ringData = new Float32Array(MAX_RINGS * 4);
    this.widthData = new Float32Array(MAX_RINGS);
    this.tintData = new Float32Array(MAX_RINGS);
    this.tintAttr = new THREE.InstancedBufferAttribute(this.tintData, 1).setUsage(THREE.DynamicDrawUsage);
    this.ringAttr = new THREE.InstancedBufferAttribute(this.ringData, 4).setUsage(THREE.DynamicDrawUsage);
    this.widthAttr = new THREE.InstancedBufferAttribute(this.widthData, 1).setUsage(THREE.DynamicDrawUsage);
    quad.setAttribute('aRing', this.ringAttr);
    quad.setAttribute('aWidth', this.widthAttr);
    quad.setAttribute('aTint', this.tintAttr);
    quad.instanceCount = 0;
    this.ringGeom = quad;
    this.ringMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: RING_VERT,
      fragmentShader: RING_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { uColor: { value: DANGER }, uColor2: { value: PATH } },
    });
    this.rings = new THREE.Mesh(quad, this.ringMat);
    this.rings.frustumCulled = false;
    this.rings.renderOrder = 2;
    this.scene.add(this.rings);

    architect.on('build', (b) => {
      const c = b.site.cells[0];
      this.bursts.push({ x: c.x + 0.5, y: c.y + 0.5, tick: architect.sim.tick });
    });
    architect.on('alarm', (a) => {
      const ex = a.exit;
      const p = a.purge;
      const size = p ? p.radius : architect.sim.maze.width * 0.3;
      const seconds = p ? (p.endTick - p.startTick) / CONFIG.ticksPerSecond : 1.2;
      this.waves.push({ x: (ex.x0 + ex.x1) / 2, y: (ex.y0 + ex.y1) / 2, tick: a.tick, size, seconds, strength: p ? p.chance : 0.4, level: a.level });
    });
    // Withering: a faint ring shrinking onto each structure that dies of age or hunger.
    architect.on('wither', (list) => {
      const W = architect.sim.maze.width;
      for (const st of list) this.withers.push({ x: st.x + 0.5, y: st.y + 0.5, tick: architect.sim.tick, cells: st.slot == null ? st.cells.map((i) => [(i % W) + 0.5, Math.floor(i / W) + 0.5]) : null });
    });
    if (events) {
      events.on('start', (e) => this.strikes.push({ x: e.x, y: e.y, r: e.radius, tint: e.kind === 'quake' ? 1 : 0, tick: architect.sim.tick }));
    }
  }

  /** Call after the maze changes (or every frame; it is cheap). */
  fit(maze) {
    if (this.fitted === maze) return;
    this.fitted = maze;
    this.gaze.geometry.dispose();
    this.gaze.geometry = new THREE.PlaneGeometry(maze.width, maze.height);
    this.gaze.geometry.translate(maze.width / 2, maze.height / 2, 0.01);
    this.bursts = [];
    this.waves = [];
    this.strikes = [];
    this.withers = [];
  }

  render(camera, tick) {
    const a = this.architect;
    const sim = a.sim;
    if (!this.visible || !a.enabled || !sim.maze || !a.brain.maze) return;
    this.fit(sim.maze);
    const tps = CONFIG.ticksPerSecond;

    // Gaze, eased towards the brain's latest attention map.
    const att = a.brain.attention;
    for (let i = 0; i < att.length; i++) this.attData[i * 4] += (att[i] - this.attData[i * 4]) * 0.05;
    this.attTex.needsUpdate = true;
    this.gazeMat.uniforms.uTime.value = tick / tps;

    let n = 0;
    const ring = (x, y, r, alpha, width, tint = 0) => {
      if (n >= MAX_RINGS || alpha <= 0) return;
      this.ringData.set([x, y, r, alpha], n * 4);
      this.widthData[n] = width;
      this.tintData[n] = tint;
      n++;
    };
    const sec = tick / tps;

    // Alarm: the purge wave rolls out from the exit (its front is where units die), with a
    // fainter echo per alarm level behind it.
    this.waves = this.waves.filter((w) => tick - w.tick < tps * (w.seconds + 0.6));
    for (const w of this.waves) {
      for (let k = 0; k <= w.level; k++) {
        const t = (tick - w.tick - k * tps * 0.15) / (tps * w.seconds);
        if (t < 0 || t > 1.3) continue;
        const fade = t > 1 ? 1 - (t - 1) / 0.3 : 1;
        const main = k === 0 ? 1 : 0.4;
        ring(w.x, w.y, 1 + Math.min(1, t) * w.size, fade * main * (0.35 + 0.5 * w.strength), (0.5 + 0.9 * w.strength) * main);
      }
    }
    // The swarm's front: a small breathing blue ring at the furthest sector it holds.
    const b0 = a.brain;
    if (b0.frontSector >= 0 && b0.front > 0) {
      const G = b0.G;
      const fx = ((b0.frontSector % G) + 0.5) * b0.ss;
      const fy = (Math.floor(b0.frontSector / G) + 0.5) * b0.ss;
      ring(fx, fy, b0.ss * (0.7 + 0.12 * Math.sin(sec * 3)), 0.35, 0.18, 1);
    }
    // Maze events: telegraph, then a burst when it strikes.
    const ev = this.events && this.events.current;
    if (ev && tick < ev.startTick) {
      const t = Math.min(1, Math.max(0, (tick - ev.decidedTick) / Math.max(1, ev.startTick - ev.decidedTick)));
      const tint = ev.kind === 'quake' ? 1 : 0;
      ring(ev.x, ev.y, ev.radius, 0.25 + 0.35 * t, 0.2, tint);
      if (ev.kind === 'quake') {
        // Ripples spreading out from the centre, faster as it nears.
        for (let k = 0; k < 3; k++) {
          const ph = (sec * (1 + 2 * t) + k / 3) % 1;
          ring(ev.x, ev.y, ph * ev.radius, (1 - ph) * (0.2 + 0.4 * t), 0.18, 1);
        }
      } else {
        // A ring closing in: the maze is about to grow over this spot.
        ring(ev.x, ev.y, ev.radius * (1 - t * 0.85), 0.2 + 0.5 * t, 0.25, 0);
      }
    } else if (ev) {
      ring(ev.x, ev.y, ev.radius, 0.7, 0.35, ev.kind === 'quake' ? 1 : 0);
    }
    this.withers = this.withers.filter((w) => tick - w.tick < tps * 0.9);
    for (const w of this.withers) {
      const t = (tick - w.tick) / (tps * 0.9);
      ring(w.x, w.y, 1.4 * (1 - t) + 0.2, 0.4 * (1 - t), 0.12);
    }
    this.strikes = this.strikes.filter((s) => tick - s.tick < tps * 1.2);
    for (const s of this.strikes) {
      const t = (tick - s.tick) / (tps * 1.2);
      ring(s.x, s.y, s.r * (1 + t * 0.6), (1 - t) * 0.6, 0.4, s.tint);
    }

    // Telegraphs: a ring closes onto the site.
    for (const b of a.pending) {
      const t = Math.min(1, Math.max(0, (tick - b.decidedTick) / Math.max(1, b.landTick - b.decidedTick)));
      for (const c of b.site.cells) {
        const big = (b.site.cells.length === 1 ? 7 : 3) * (b.emergency ? 0.6 : 1);
        ring(c.x + 0.5, c.y + 0.5, 0.6 + (1 - t * t) * big, 0.25 + 0.6 * t, 0.18 + 0.12 * t);
      }
    }
    // Landing bursts.
    this.bursts = this.bursts.filter((b) => tick - b.tick < tps * 0.7);
    for (const b of this.bursts) {
      const t = (tick - b.tick) / (tps * 0.7);
      ring(b.x, b.y, 0.8 + t * 3.5, (1 - t) * 0.8, 0.25);
    }
    // Ownership marks.
    for (const st of a.brain.structures) {
      if (!st.alive || !st.landed) continue;
      if (st.slot != null) {
        if (st.owner !== 'architect' && st.level === 0) continue;
        const glow = Math.min(1, st.rate / 3); // brighter while it is killing
        for (let k = 0; k <= st.level; k++) ring(st.x + 0.5, st.y + 0.5, 1.1 + k * 0.45, 0.35 + 0.45 * glow, 0.12);
      } else {
        // Rings fade as the membrane ages towards withering.
        const life = st.emergency ? CONFIG.architect.alarm.wallLifetime : CONFIG.architect.wallLifetime;
        const age = life > 0 && st.landedTime != null ? Math.min(1, (a.brain.time - st.landedTime) / life) : 0;
        for (const i of st.cells) ring((i % sim.maze.width) + 0.5, Math.floor(i / sim.maze.width) + 0.5, 0.38, 0.5 * (1 - 0.8 * age), 0.1);
      }
    }

    this.ringAttr.needsUpdate = true;
    this.widthAttr.needsUpdate = true;
    this.tintAttr.needsUpdate = true;
    this.ringGeom.instanceCount = n;
    const r = this.renderer;
    const prevAuto = r.autoClear;
    r.autoClear = false;
    r.setRenderTarget(null);
    r.render(this.scene, camera);
    r.autoClear = prevAuto;
  }

  dispose() {
    this.attTex.dispose();
    this.gazeMat.dispose();
    this.gaze.geometry.dispose();
    this.ringGeom.dispose();
    this.ringMat.dispose();
  }
}
