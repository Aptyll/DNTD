// Debug view of the simulation: a flat plane drawn from the world/field textures plus one
// Points object for the units. Deliberately plain. The styled view (Mini Motorways-like) can
// replace this file: it only needs the same inputs (sim.textures, sim.maze, sim.unitSide,
// sim.activeUnits). See docs/ARCHITECTURE.md, "Writing a view".

import * as THREE from 'three';

export const VIEW_MODES = ['world', 'exit scent', 'pheromone', 'threat + damage', 'unit density', 'progress map'];

const PLANE_VERT = /* glsl */ `
out vec2 vCell;
uniform vec2 uSize;
void main() {
  vCell = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const PLANE_FRAG = /* glsl */ `
precision highp float;
precision highp sampler2D;
in vec2 vCell;
uniform sampler2D uWorld;
uniform sampler2D uFields;
uniform sampler2D uInfo;
uniform sampler2D uDeposit;
uniform vec2 uSize;
uniform int uMode;
uniform float uScentRange;
uniform float uScentK;
out vec4 outColor;

vec3 ramp(float t) { // light paper to ink
  return mix(vec3(0.93, 0.92, 0.89), vec3(0.12, 0.14, 0.18), clamp(t, 0.0, 1.0));
}

void main() {
  ivec2 c = clamp(ivec2(floor(vCell)), ivec2(0), ivec2(uSize) - 1);
  vec4 w = texelFetch(uWorld, c, 0);
  vec4 f = texelFetch(uFields, c, 0);
  vec4 info = texelFetch(uInfo, c, 0);
  int t = int(w.r + 0.5);

  vec3 col;
  if (t == 0) col = w.b > 0.5 ? vec3(0.86, 0.85, 0.81) : vec3(0.93, 0.92, 0.89);
  else if (t == 1) col = vec3(0.62, 0.63, 0.64);
  else if (t == 2) col = vec3(0.40, 0.42, 0.45);
  else if (t == 3) col = vec3(0.22, 0.23, 0.26);
  else col = vec3(0.80, 0.30, 0.25); // turret
  if (info.g > 0.5 && info.g < 1.5) col = mix(col, vec3(0.55, 0.70, 0.85), 0.5); // spawn gate
  if (info.g > 1.5) col = vec3(0.95, 0.75, 0.30); // exit

  if (uMode == 1) {
    float s = f.b > 0.0 ? max(0.0, uScentRange + log(f.b) * uScentK) / uScentRange : 0.0;
    if (t == 0) col = mix(col, vec3(0.95, 0.70, 0.20), s);
  } else if (uMode == 2) {
    if (t == 0) col = mix(col, vec3(0.20, 0.45, 0.80), clamp(log(1.0 + 10.0 * f.r) * 0.5, 0.0, 1.0));
  } else if (uMode == 3) {
    if (t == 0) col = mix(col, vec3(0.85, 0.35, 0.30), clamp(f.a, 0.0, 1.0) * 0.6);
    if (f.g > 0.0) col = vec3(0.70, 0.05, 0.05);
  } else if (uMode == 4) {
    float d = texelFetch(uDeposit, c, 0).b;
    if (t == 0) col = d > 0.0 ? ramp(0.2 + 0.25 * log2(1.0 + d)) : col;
  } else if (uMode == 5) {
    col = mix(col, ramp(info.r), 0.75);
  }

  // Thin cell grid when zoomed in.
  vec2 g = abs(fract(vCell) - 0.5);
  float line = smoothstep(0.5 - fwidth(vCell.x) * 1.0, 0.5, max(g.x, g.y));
  float zoomFade = clamp(1.0 / max(fwidth(vCell.x), 1e-4) / 12.0 - 1.0, 0.0, 1.0);
  col = mix(col, col * 0.93, line * zoomFade);

  outColor = vec4(col, 1.0);
}
`;

const UNIT_VERT = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uUnitsA;
uniform sampler2D uUnitsB;
uniform int uUnitSide;
uniform float uPointSize;
uniform int uColorByLineage;
out vec3 vColor;
out float vAlive;

vec3 hue(float h) {
  vec3 k = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
  return mix(vec3(0.5), k, 0.65) * 0.8;
}

void main() {
  int id = gl_VertexID;
  ivec2 uc = ivec2(id % uUnitSide, id / uUnitSide);
  vec4 A = texelFetch(uUnitsA, uc, 0);
  vec4 B = texelFetch(uUnitsB, uc, 0);
  vAlive = B.y > 0.0 ? 1.0 : 0.0;
  float lineage = mod(B.x, 256.0);
  vColor = uColorByLineage == 1 ? hue(fract(lineage * 0.61803)) : vec3(0.10, 0.36, 0.62);
  if (B.w > 0.5 && B.w < 1.5) vColor = mix(vColor, vec3(0.0), 0.35); // digging
  gl_Position = projectionMatrix * modelViewMatrix * vec4(A.xy, 0.01, 1.0);
  if (vAlive < 0.5) gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  gl_PointSize = uPointSize;
}
`;

const UNIT_FRAG = /* glsl */ `
precision highp float;
in vec3 vColor;
in float vAlive;
uniform float uPointSize;
out vec4 outColor;
void main() {
  if (uPointSize > 3.0) {
    vec2 p = gl_PointCoord - 0.5;
    if (dot(p, p) > 0.25) discard;
  }
  outColor = vec4(vColor, 0.85);
}
`;

export class DebugView {
  constructor(renderer) {
    this.renderer = renderer;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xd9d6cf);
    this.mode = 0;
    this.colorByLineage = true;

    this.planeMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PLANE_VERT,
      fragmentShader: PLANE_FRAG,
      uniforms: {
        uWorld: { value: null },
        uFields: { value: null },
        uInfo: { value: null },
        uDeposit: { value: null },
        uSize: { value: new THREE.Vector2(1, 1) },
        uMode: { value: 0 },
        uScentRange: { value: 1 },
        uScentK: { value: 1 },
      },
    });
    this.plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.planeMat);
    this.scene.add(this.plane);

    this.unitMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: UNIT_VERT,
      fragmentShader: UNIT_FRAG,
      transparent: true,
      depthTest: false,
      uniforms: {
        uUnitsA: { value: null },
        uUnitsB: { value: null },
        uUnitSide: { value: 1 },
        uPointSize: { value: 2 },
        uColorByLineage: { value: 1 },
      },
    });
    this.unitGeom = new THREE.BufferGeometry();
    this.units = new THREE.Points(this.unitGeom, this.unitMat);
    this.units.frustumCulled = false;
    this.units.renderOrder = 1;
    this.scene.add(this.units);
  }

  /** Call after sim.loadMaze(). */
  setMaze(sim) {
    const { width: W, height: H } = sim.maze;
    this.plane.geometry.dispose();
    this.plane.geometry = new THREE.PlaneGeometry(W, H);
    this.plane.geometry.translate(W / 2, H / 2, 0);
    this.planeMat.uniforms.uSize.value.set(W, H);
    if (this.unitCapacity !== sim.capacity) {
      this.unitCapacity = sim.capacity;
      this.unitGeom.setAttribute('position', new THREE.BufferAttribute(new Uint8Array(sim.capacity), 1));
      this.unitGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
    }
    this.unitMat.uniforms.uUnitSide.value = sim.unitSide;
    this.planeMat.uniforms.uScentRange.value = sim.fieldsInfo.scentRange;
    this.planeMat.uniforms.uScentK.value = sim.fieldsInfo.scentK;
  }

  cycleMode(dir = 1) {
    this.mode = (this.mode + dir + VIEW_MODES.length) % VIEW_MODES.length;
    return VIEW_MODES[this.mode];
  }

  render(sim, camera, pixelsPerCell) {
    const tex = sim.textures;
    const pu = this.planeMat.uniforms;
    pu.uWorld.value = tex.world;
    pu.uFields.value = tex.fields;
    pu.uInfo.value = tex.info;
    pu.uDeposit.value = tex.deposit;
    pu.uMode.value = this.mode;
    const uu = this.unitMat.uniforms;
    uu.uUnitsA.value = tex.unitsA;
    uu.uUnitsB.value = tex.unitsB;
    uu.uPointSize.value = Math.max(1.5, Math.min(24, pixelsPerCell * 0.45)) * this.renderer.getPixelRatio();
    uu.uColorByLineage.value = this.colorByLineage ? 1 : 0;
    this.unitGeom.setDrawRange(0, sim.activeUnits);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.scene, camera);
  }
}
