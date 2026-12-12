// Visual cues for the Architect, drawn over any view in maze cell coordinates. No text:
//   - gaze: a faint coral haze over the sectors the Architect currently values most
//     (it "looks" at your swarm before it builds)
//   - telegraph: a ring closing in on a site for telegraphSeconds before a build lands
//   - landing: a short ring burst when it lands
//   - ownership: thin coral rings on turrets it grew (one extra ring per upgrade) and on membrane cells
// Colours follow the Night style: danger coral #ff6d60.
//
//   const av = new ArchitectView(renderer, architect);
//   // each frame, after the main view:  av.render(camera, sim.tick + tickFraction)

import * as THREE from 'three';
import { CONFIG } from '../config.js';

const DANGER = new THREE.Color(0xff6d60);
const MAX_RINGS = 1024;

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
uniform mat4 projectionMatrix;
uniform mat4 modelViewMatrix;
out vec2 vLocal;
out float vAlpha;
out float vWidth;
out float vRadius;
void main() {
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
uniform vec3 uColor;
out vec4 outColor;
void main() {
  float d = abs(length(vLocal) - vRadius);
  float aa = fwidth(length(vLocal)) * 1.2;
  float a = 1.0 - smoothstep(vWidth * 0.5, vWidth * 0.5 + aa, d);
  if (a * vAlpha < 0.004) discard;
  outColor = vec4(uColor, a * vAlpha);
}
`;

export class ArchitectView {
  constructor(renderer, architect) {
    this.renderer = renderer;
    this.architect = architect;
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
      uniforms: { uAttention: { value: this.attTex }, uColor: { value: DANGER }, uTime: { value: 0 }, uStrength: { value: 0.16 } },
    });
    this.gaze = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.gazeMat);
    this.gaze.frustumCulled = false;
    this.scene.add(this.gaze);

    const quad = new THREE.InstancedBufferGeometry();
    quad.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    quad.setIndex([0, 1, 2, 0, 2, 3]);
    this.ringData = new Float32Array(MAX_RINGS * 4);
    this.widthData = new Float32Array(MAX_RINGS);
    this.ringAttr = new THREE.InstancedBufferAttribute(this.ringData, 4).setUsage(THREE.DynamicDrawUsage);
    this.widthAttr = new THREE.InstancedBufferAttribute(this.widthData, 1).setUsage(THREE.DynamicDrawUsage);
    quad.setAttribute('aRing', this.ringAttr);
    quad.setAttribute('aWidth', this.widthAttr);
    quad.instanceCount = 0;
    this.ringGeom = quad;
    this.ringMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: RING_VERT,
      fragmentShader: RING_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { uColor: { value: DANGER } },
    });
    this.rings = new THREE.Mesh(quad, this.ringMat);
    this.rings.frustumCulled = false;
    this.rings.renderOrder = 2;
    this.scene.add(this.rings);

    architect.on('build', (b) => {
      const c = b.site.cells[0];
      this.bursts.push({ x: c.x + 0.5, y: c.y + 0.5, tick: architect.sim.tick });
    });
  }

  /** Call after the maze changes (or every frame; it is cheap). */
  fit(maze) {
    if (this.fitted === maze) return;
    this.fitted = maze;
    this.gaze.geometry.dispose();
    this.gaze.geometry = new THREE.PlaneGeometry(maze.width, maze.height);
    this.gaze.geometry.translate(maze.width / 2, maze.height / 2, 0.01);
    this.bursts = [];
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
    const ring = (x, y, r, alpha, width) => {
      if (n >= MAX_RINGS || alpha <= 0) return;
      this.ringData.set([x, y, r, alpha], n * 4);
      this.widthData[n] = width;
      n++;
    };

    // Telegraphs: a ring closes onto the site.
    for (const b of a.pending) {
      const t = Math.min(1, Math.max(0, (tick - b.decidedTick) / Math.max(1, b.landTick - b.decidedTick)));
      for (const c of b.site.cells) {
        const big = b.site.cells.length === 1 ? 7 : 3;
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
        for (const i of st.cells) ring((i % sim.maze.width) + 0.5, Math.floor(i / sim.maze.width) + 0.5, 0.38, 0.45, 0.1);
      }
    }

    this.ringAttr.needsUpdate = true;
    this.widthAttr.needsUpdate = true;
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
