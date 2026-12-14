// The production view in the "Night" style chosen from the visual concept (concept/index.html).
// Everything is drawn from the simulation textures on the GPU, so the cost does not depend on
// how many cells or units the CPU knows about:
//   - maze: one plane, a fragment shader turns world cells into merged rounded wall blocks with
//     soft drop shadows, floor tiles with hairline gaps, dug "scars", trails and kill marks
//   - units: one Points draw of square, lattice-snapped cells (plus a shadow draw when zoomed in)
//   - turrets: one instanced quad per turret, range ring, shots and pulses are analytic
//   - goal: breathing rings around the exit
//   - tile flip: one instanced quad per cell, old maze on the front, new maze on the back
//   - replay: a ribbon along the winning unit's recorded path (see pathRecorder.js)
// Same inputs as debugView.js; see docs/RENDERING.md.

import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { FullscreenPass, ScatterPass, createTarget } from '../sim/gpu.js';
import { SCATTER_FRAG } from '../sim/shaders.js';

// Night palette (concept/index.html STYLES.night). sRGB, written to the screen unconverted.
export const NIGHT = {
  bg: 0x101215,
  floor: 0x1c1f24,
  scar: 0x16181c,
  gate: 0x21252b,
  goalTile: 0x22304d,
  wall: 0x30353d,
  wallHard: 0x3a4049,
  border: 0x262a30,
  unit: 0xeef0f3,
  danger: 0xff6d60,
  goal: 0x7ea6ff,
  trail: 0x9ab8ff,
};

const rgb = (hex) => new THREE.Vector3(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// Shared GLSL: world texel access and the merged-wall signed distance.
const WALL_GLSL = /* glsl */ `
uniform vec3 uMaxHp; // soft, hard, turret

vec4 W(sampler2D world, ivec2 size, ivec2 c) {
  if (c.x < 0 || c.y < 0 || c.x >= size.x || c.y >= size.y) return vec4(-1.0);
  return texelFetch(world, c, 0);
}
int typeOf(vec4 w) { return w.r < -0.5 ? -1 : int(w.r + 0.5); }
bool isSolid(int t) { return t >= 1 && t <= 3; }
float hpOf(vec4 w, int t) {
  if (t == 1) return clamp(w.g / uMaxHp.x, 0.0, 1.0);
  if (t == 2) return clamp(w.g / uMaxHp.y, 0.0, 1.0);
  if (t == 4) return clamp(w.g / uMaxHp.z, 0.0, 1.0);
  return 1.0;
}
bool intactSolid(vec4 w) { int t = typeOf(w); return isSolid(t) && hpOf(w, t) > 0.999; }

// Signed distance in cells to wall material at p (negative inside). Intact neighbouring walls
// merge into one block; damaged walls shrink into their own rounded block.
float wallSDF(sampler2D world, ivec2 size, vec2 p, out int wt, out float hp) {
  ivec2 c = ivec2(floor(p));
  vec2 f = p - vec2(c);
  ivec2 s = ivec2(f.x < 0.5 ? -1 : 1, f.y < 0.5 ? -1 : 1);
  vec2 q = (f - 0.5) * vec2(s); // 0 at the cell centre, 0.5 at the quadrant's corner
  vec4 w = W(world, size, c);
  int t = typeOf(w);
  wt = t;
  hp = 1.0;
  vec4 wx = W(world, size, c + ivec2(s.x, 0));
  vec4 wy = W(world, size, c + ivec2(0, s.y));
  bool nx = intactSolid(wx);
  bool ny = intactSolid(wy);
  if (isSolid(t)) {
    hp = hpOf(w, t);
    bool intact = hp > 0.999;
    float inset = intact ? 0.0 : 0.06 + (1.0 - hp) * 0.28;
    bool mx = nx && intact;
    bool my = ny && intact;
    vec2 ext = vec2(mx ? 1.0 : 0.5 - inset, my ? 1.0 : 0.5 - inset);
    float r = (!mx && !my) ? (intact ? 0.24 : 0.3) : 0.0;
    vec2 d = q - ext + r;
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
  }
  if (t == 4) { // turret pad
    hp = hpOf(w, t);
    return length(f - 0.5) - 0.34 * (0.55 + 0.45 * hp);
  }
  // Floor: distance to the straight edges of intact neighbouring walls (for anti-aliasing and
  // soft shadows), and a fillet in the concave corner between two of them.
  float dist = 1.0;
  if (nx && 0.5 - q.x < dist) { dist = 0.5 - q.x; wt = typeOf(wx); }
  if (ny && 0.5 - q.y < dist) { dist = 0.5 - q.y; wt = typeOf(wy); }
  if (nx && ny) {
    float rf = 0.28;
    vec2 k = q - (0.5 - rf);
    if (k.x > 0.0 && k.y > 0.0) dist = min(dist, rf - length(k));
  }
  return dist;
}
`;

const PLANE_VERT = /* glsl */ `
out vec2 vCell;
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
uniform sampler2D uHeat;
uniform ivec2 uSize;
uniform float uTrails;
uniform vec3 cBg, cFloor, cScar, cGate, cGoalTile, cWall, cWallHard, cBorder, cUnit, cDanger;
out vec4 outColor;
${WALL_GLSL}
void main() {
  vec2 p = vCell;
  ivec2 c = clamp(ivec2(floor(p)), ivec2(0), uSize - 1);
  vec4 w = texelFetch(uWorld, c, 0);
  vec4 info = texelFetch(uInfo, c, 0);
  vec4 fl = texelFetch(uFields, c, 0);
  float aa = max(fwidth(p.x), 1e-5); // cells per device pixel
  float detail = smoothstep(0.1, 0.05, aa); // 0 when a cell is under ~10 px, 1 above ~20 px

  // Floor
  vec3 col = w.b > 0.5 ? cScar : cFloor;
  if (info.g > 0.5 && info.g < 1.5) col = cGate;
  if (info.g > 1.5) col = cGoalTile;
  col = mix(col, cUnit, uTrails * clamp(log(1.0 + 10.0 * fl.r) * 0.03, 0.0, 0.06));
  // Kill marks: a soft dot per cell up close, the whole cell when zoomed out.
  float heat = texelFetch(uHeat, c, 0).r;
  float dot0 = mix(1.0, 1.0 - smoothstep(0.18, 0.5, length(fract(p) - 0.5)), detail);
  col = mix(col, cDanger, (1.0 - exp(-heat)) * 0.55 * dot0);

  // Hairline gaps between floor tiles, only when cells are big enough to read them.
  vec2 f = fract(p);
  vec2 e2 = min(f, 1.0 - f);
  float edge = min(e2.x, e2.y);
  col = mix(col, cBg, detail * (1.0 - smoothstep(0.012, 0.012 + aa, edge)) * 0.7);

  // Soft drop shadow: light from the upper left, so shadows fall right and down.
  int st; float sh;
  float ds = wallSDF(uWorld, uSize, p + vec2(-0.17, 0.17), st, sh);
  float shadow = 1.0 - smoothstep(-0.1, 0.12, ds);
  col *= 1.0 - 0.42 * shadow;

  // Walls and turret pads
  int wt; float hp;
  float d = wallSDF(uWorld, uSize, p, wt, hp);
  float cover = 1.0 - smoothstep(-aa * 0.6, aa * 0.6, d);
  vec3 wc = wt == 2 ? cWallHard : (wt == 3 ? cBorder : cWall);
  if (wt == 4) wc = cWall * 0.9;
  wc = mix(wc * 0.8, wc, hp); // damaged walls darken as they crumble
  // Bevel: a lighter rim on edges facing the light, a darker one on the far side.
  vec2 g = vec2(dFdx(d), dFdy(d));
  float gl = length(g);
  vec2 n = gl > 1e-6 ? g / gl : vec2(0.0);
  float rim = 1.0 - smoothstep(0.0, 0.09, -d);
  float facing = dot(n, vec2(-0.7071, 0.7071));
  wc *= 1.0 + rim * facing * 0.22 * detail;
  col = mix(col, wc, cover);

  outColor = vec4(col, 1.0);
}
`;

// Units: square cells on a lattice finer than the maze (CONFIG.unitLattice), like a cellular
// automaton. Drawn twice when zoomed in: a dark offset shadow, then the body.
const UNIT_VERT = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uUnitsA;
uniform sampler2D uUnitsB;
uniform int uUnitSide;
uniform float uPointSize;
uniform float uLattice;
uniform vec2 uOffset;
uniform int uLineageTint;
out vec3 vTint;
vec3 hue(float h) {
  vec3 k = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
  return mix(vec3(1.0), k, 0.45);
}
void main() {
  int id = gl_VertexID;
  ivec2 uc = ivec2(id % uUnitSide, id / uUnitSide);
  vec4 A = texelFetch(uUnitsA, uc, 0);
  vec4 B = texelFetch(uUnitsB, uc, 0);
  vTint = uLineageTint == 1 ? hue(fract(mod(B.x, 256.0) * 0.61803)) : vec3(1.0);
  // Snap to the centre of a lattice cell (uLattice per maze cell) so units read as CA cells.
  vec2 p = (floor(A.xy * uLattice) + 0.5) / uLattice;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p + uOffset, 0.0, 1.0);
  if (B.y <= 0.0) gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  gl_PointSize = uPointSize;
}
`;

const UNIT_FRAG = /* glsl */ `
precision highp float;
in vec3 vTint;
uniform vec3 uColor;
uniform float uOpacity;
out vec4 outColor;
void main() {
  // A hard-edged square: the point sprite is the cell. Units sharing a lattice cell stack
  // their alpha, so crowded cells glow brighter.
  outColor = vec4(uColor * vTint, uOpacity);
}
`;

// Turrets: one quad per turret covering its range. Everything inside is analytic.
const TURRET_VERT = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uDefs;
uniform sampler2D uState;
out vec2 vLocal;
flat out vec4 vDef;
flat out vec4 vState;
void main() {
  int i = gl_InstanceID;
  ivec2 tc = ivec2(i % ${CONFIG.turrets.texWidth}, i / ${CONFIG.turrets.texWidth});
  vDef = texelFetch(uDefs, tc, 0);
  vState = texelFetch(uState, tc, 0);
  float R = vDef.w + 1.5;
  vLocal = position.xy * R;
  vec2 c = vDef.xy + 0.5;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(c + vLocal, 0.0, 1.0);
  if (vState.r < 0.5) gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
}
`;

const TURRET_FRAG = /* glsl */ `
precision highp float;
in vec2 vLocal;
flat in vec4 vDef;
flat in vec4 vState;
uniform vec3 cDanger;
uniform vec3 cBg;
uniform vec4 uSentinel; // range, period, blast radius, damage
uniform vec4 uPulse;    // range, period, speed, width
uniform float uOpacity;
out vec4 outColor;

float segDist(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}
float line(float d, float halfW, float aa) { return 1.0 - smoothstep(halfW, halfW + aa, d); }

void main() {
  vec2 p = vLocal;
  float aa = max(fwidth(p.x), 1e-5);
  float lw = max(0.035, aa * 0.7);
  float r = length(p);
  float range = vDef.w;
  float t = vState.g;
  vec3 col = cDanger;
  float a = 0.0;

  a = max(a, 0.22 * line(abs(r - range), lw, aa)); // range ring
  if (vDef.z < 0.5) {
    // Sentinel: barrel toward its target, tracer and blast just after a shot.
    vec2 target = vState.zw - (vDef.xy + 0.5);
    vec2 dir = length(target) > 0.01 ? normalize(target) : vec2(-1.0, 0.0);
    a = max(a, line(segDist(p, vec2(0.0), dir * 0.58), 0.085, aa));
    float flash = 1.0 - clamp(t / 0.25, 0.0, 1.0);
    if (flash > 0.0) {
      a = max(a, 0.85 * flash * line(segDist(p, dir * 0.4, target), lw, aa));
      float br = uSentinel.z * (0.55 + 0.45 * (1.0 - flash));
      float bd = length(p - target);
      a = max(a, 0.7 * flash * line(abs(bd - br), lw * 1.4, aa));
      a = max(a, 0.18 * flash * (1.0 - smoothstep(br - aa, br, bd)));
    }
  } else {
    // Pulse: a torus head and an expanding ring.
    a = max(a, line(abs(r - 0.36), 0.07, aa));
    float pr = t * uPulse.z;
    if (pr <= range) {
      float fade = 1.0 - pr / max(range, 1e-3);
      a = max(a, 0.6 * fade * line(abs(r - pr), max(uPulse.w * 0.25, lw), aa));
    }
  }
  // Core
  float core = 1.0 - smoothstep(0.27 - aa, 0.27, r);
  a = max(a, core);
  col = mix(col, cBg, (1.0 - smoothstep(0.1 - aa, 0.1, r)) * 0.8);
  a *= uOpacity;
  if (a < 0.004) discard;
  outColor = vec4(col, a);
}
`;

// Goal: a steady ring and a breathing ring around the exit zone.
const GOAL_FRAG = /* glsl */ `
precision highp float;
in vec2 vLocal;
uniform vec3 cGoal;
uniform float uRadius;
uniform float uPhase;
uniform float uOpacity;
out vec4 outColor;
float line(float d, float halfW, float aa) { return 1.0 - smoothstep(halfW, halfW + aa, d); }
void main() {
  float aa = max(fwidth(vLocal.x), 1e-5);
  float lw = max(0.05, aa * 0.8);
  float r = length(vLocal);
  float a = 0.9 * line(abs(r - uRadius), lw, aa);
  float br = uRadius * (0.75 + 0.6 * uPhase);
  a = max(a, 0.7 * (1.0 - uPhase) * line(abs(r - br), lw, aa));
  a *= uOpacity;
  if (a < 0.004) discard;
  outColor = vec4(cGoal, a);
}
`;
const GOAL_VERT = /* glsl */ `
uniform vec2 uCenter;
uniform float uExtent;
out vec2 vLocal;
void main() {
  vLocal = position.xy * uExtent;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(uCenter + vLocal, 0.0, 1.0);
}
`;

// Replay ribbon: constant pixel width, revealed from start to end.
const TRAIL_VERT = /* glsl */ `
in vec2 aNormal;
in float aSide;
in float aDist;
uniform float uHalfWidth;
out float vDist;
out float vSide;
void main() {
  vDist = aDist;
  vSide = aSide;
  vec3 p = position + vec3(aNormal * aSide * uHalfWidth, 0.0);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`;
const TRAIL_FRAG = /* glsl */ `
precision highp float;
in float vDist;
in float vSide;
uniform vec3 uColor;
uniform float uReveal;
uniform float uOpacity;
out vec4 outColor;
void main() {
  if (vDist > uReveal) discard;
  float edge = 1.0 - smoothstep(0.6, 1.0, abs(vSide));
  float tail = 0.55 + 0.45 * smoothstep(uReveal - 0.2, uReveal, vDist);
  outColor = vec4(uColor, uOpacity * tail * (0.35 + 0.65 * edge));
}
`;
const HEAD_VERT = /* glsl */ `
uniform vec2 uPos;
uniform float uSize;
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(uPos, 0.0, 1.0);
  gl_PointSize = uSize;
}
`;
const HEAD_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uColor;
uniform float uOpacity;
out vec4 outColor;
void main() {
  // Square like the units: Chebyshev distance gives a square core and a square halo.
  vec2 q = abs(gl_PointCoord - 0.5) * 2.0;
  float d = max(q.x, q.y);
  float core = 1.0 - step(0.42, d);
  float halo = (1.0 - smoothstep(0.5, 1.0, d)) * 0.35;
  float a = max(core, halo) * uOpacity;
  if (a < 0.01) discard;
  outColor = vec4(mix(uColor, vec3(1.0), core * 0.6), a);
}
`;

// Tile flip: one quad per cell of the larger maze. Front = old maze snapshot, back = new maze.
const FLIP_VERT = /* glsl */ `
precision highp float;
uniform ivec2 uDims;   // union of old and new maze sizes
uniform ivec2 uOld;
uniform ivec2 uNew;
uniform vec2 uOrigin;  // old exit centre: the wave starts there
uniform float uK;      // seconds of delay per cell of distance
uniform float uT;      // seconds since the flip started
uniform float uTileTime;
out vec2 vUv;
flat out ivec2 vCellId;
flat out int vBack;
out float vShade;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float easeIO(float t) { return t < 0.5 ? 4.0 * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 3.0) / 2.0; }

void main() {
  int id = gl_InstanceID;
  ivec2 c = ivec2(id % uDims.x, id / uDims.x);
  vec2 centre = vec2(c) + 0.5;
  float delay = distance(centre, uOrigin) * uK + hash(vec2(c)) * 0.12;
  float e = easeIO(clamp((uT - delay) / uTileTime, 0.0, 1.0));
  float ang = e * 3.14159265;
  bool back = e >= 0.5;
  bool inOld = c.x < uOld.x && c.y < uOld.y;
  bool inNew = c.x < uNew.x && c.y < uNew.y;
  float grow = 1.0;
  if (back && !inOld) grow = e * 2.0 - 1.0;
  if (!back && !inNew) grow = 1.0 - e * 2.0;
  if ((back && !inNew) || (!back && !inOld)) grow = 0.0;
  float lift = 1.0 + 0.22 * sin(ang);
  vec2 local = position.xy; // -0.5..0.5
  vec2 pos = centre + vec2(local.x, local.y * cos(ang)) * lift * grow;
  vUv = vec2(local.x, back ? -local.y : local.y) + 0.5;
  vCellId = c;
  vBack = back ? 1 : 0;
  vShade = 0.55 + 0.45 * abs(cos(ang));
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 0.0, 1.0);
  if (grow <= 0.0) gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
}
`;

const FLIP_FRAG = /* glsl */ `
precision highp float;
precision highp sampler2D;
in vec2 vUv;
flat in ivec2 vCellId;
flat in int vBack;
in float vShade;
uniform sampler2D uOldTex; // R type, G hp fraction, B dug, A zone
uniform sampler2D uNewWorld;
uniform sampler2D uNewInfo;
uniform vec3 uMaxHp;
uniform vec3 cFloor, cScar, cGate, cGoalTile, cWall, cWallHard, cBorder, cDanger;
out vec4 outColor;

float boxSDF(vec2 p, vec2 b, float r) {
  vec2 d = abs(p) - b + r;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
}

void main() {
  float type, hp, dug, zone;
  if (vBack == 0) {
    vec4 o = texelFetch(uOldTex, vCellId, 0);
    type = o.r; hp = o.g; dug = o.b; zone = o.a;
  } else {
    vec4 w = texelFetch(uNewWorld, vCellId, 0);
    type = w.r; hp = 1.0; dug = w.b; zone = texelFetch(uNewInfo, vCellId, 0).g;
  }
  int t = int(type + 0.5);
  vec2 p = vUv - 0.5;
  float aa = max(fwidth(vUv.x), 1e-5);
  vec3 col = dug > 0.5 ? cScar : cFloor;
  if (zone > 0.5 && zone < 1.5) col = cGate;
  if (zone > 1.5) col = cGoalTile;
  float d = boxSDF(p, vec2(0.485), 0.08);
  float a = 1.0 - smoothstep(-aa, aa, d);
  if (t >= 1 && t <= 3) {
    vec3 wc = t == 2 ? cWallHard : (t == 3 ? cBorder : cWall);
    float s = 0.5 - (0.02 + (1.0 - hp) * 0.3);
    float dw = boxSDF(p, vec2(s), 0.16);
    col = mix(col, wc * 1.08, 1.0 - smoothstep(-aa, aa, dw));
  } else if (t == 4) {
    float dt = length(p) - 0.3;
    col = mix(col, cDanger, 1.0 - smoothstep(-aa, aa, dt));
  }
  if (a < 0.01) discard;
  outColor = vec4(col * vShade, 1.0);
}
`;

// Old maze snapshot for the flip: type, hp fraction, dug, zone.
const SNAPSHOT_FRAG = /* glsl */ `
uniform sampler2D uWorld;
uniform sampler2D uInfo;
uniform vec3 uMaxHp;
out vec4 outColor;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 w = texelFetch(uWorld, c, 0);
  int t = int(w.r + 0.5);
  float m = t == 1 ? uMaxHp.x : (t == 2 ? uMaxHp.y : (t == 4 ? uMaxHp.z : 1.0));
  float hp = t == 3 ? 1.0 : clamp(w.g / m, 0.0, 1.0);
  outColor = vec4(w.r, hp, w.b, texelFetch(uInfo, c, 0).g);
}
`;

// Kill marks: units that died this tick (not at the exit) add heat to their cell.
const DEATH_VERT = /* glsl */ `
uniform sampler2D uUnitsA;
uniform sampler2D uUnitsB;
uniform ivec2 uSize;
uniform int uUnitSide;
out vec4 vValue;
void main() {
  int id = gl_VertexID;
  ivec2 uc = ivec2(id % uUnitSide, id / uUnitSide);
  vec4 B = texelFetch(uUnitsB, uc, 0);
  gl_PointSize = 1.0;
  vValue = vec4(0.0);
  gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  if (B.y > -0.5 || B.y < -1.5 || B.z >= 1.0) return;
  vec4 A = texelFetch(uUnitsA, uc, 0);
  // Energy ran out: a faint mark. Killed (hp gone, energy left): a strong one.
  vValue = vec4(A.w > 0.0 ? 0.5 : 0.04, 0.0, 0.0, 0.0);
  gl_Position = vec4((floor(A.xy) + 0.5) / vec2(uSize) * 2.0 - 1.0, 0.0, 1.0);
}
`;
const DECAY_FRAG = /* glsl */ `
uniform sampler2D uSrc;
uniform float uDecay;
out vec4 outColor;
void main() { outColor = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0) * uDecay; }
`;

function colorUniforms(keys) {
  const u = {};
  for (const k of keys) u['c' + k[0].toUpperCase() + k.slice(1)] = { value: rgb(NIGHT[k]) };
  return u;
}

export class NightView {
  constructor(renderer) {
    this.renderer = renderer;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(NIGHT.bg);
    this.camera2 = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.trails = true;
    this.lineageTint = false;
    this.time = 0;
    this.flip = null;
    this.replay = null;
    this.pendingFlip = null;
    this.flipSeconds = CONFIG.replay.flipSeconds;
    const maxHp = new THREE.Vector3(CONFIG.maze.hp.soft, CONFIG.maze.hp.hard, CONFIG.maze.hp.turret);
    this.maxHp = maxHp;

    // Maze plane
    this.planeMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PLANE_VERT,
      fragmentShader: PLANE_FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uWorld: { value: null },
        uFields: { value: null },
        uInfo: { value: null },
        uHeat: { value: null },
        uSize: { value: new THREE.Vector2(1, 1) },
        uTrails: { value: 1 },
        uMaxHp: { value: maxHp },
        ...colorUniforms(['bg', 'floor', 'scar', 'gate', 'goalTile', 'wall', 'wallHard', 'border', 'unit', 'danger']),
      },
    });
    this.plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.planeMat);
    this.plane.frustumCulled = false;
    this.plane.renderOrder = 0;
    this.scene.add(this.plane);

    // Units (shadow + body share one geometry)
    this.unitGeom = new THREE.BufferGeometry();
    const unitMat = (color, opacity) =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: UNIT_VERT,
        fragmentShader: UNIT_FRAG,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        uniforms: {
          uUnitsA: { value: null },
          uUnitsB: { value: null },
          uUnitSide: { value: 1 },
          uPointSize: { value: 2 },
          uLattice: { value: CONFIG.unitLattice.perCell },
          uOffset: { value: new THREE.Vector2() },
          uLineageTint: { value: 0 },
          uColor: { value: rgb(color) },
          uOpacity: { value: opacity },
        },
      });
    this.unitShadowMat = unitMat(0x000000, 0.4);
    this.unitMat = unitMat(NIGHT.unit, 0.62);
    this.unitShadow = new THREE.Points(this.unitGeom, this.unitShadowMat);
    this.units = new THREE.Points(this.unitGeom, this.unitMat);
    for (const [o, order] of [[this.unitShadow, 1], [this.units, 2]]) {
      o.frustumCulled = false;
      o.renderOrder = order;
      this.scene.add(o);
    }

    // Turrets
    const s = CONFIG.turrets.sentinel;
    const p = CONFIG.turrets.pulse;
    this.turretGeom = new THREE.InstancedBufferGeometry();
    this.turretGeom.copy(new THREE.PlaneGeometry(2, 2));
    this.turretGeom.instanceCount = 0;
    this.turretMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: TURRET_VERT,
      fragmentShader: TURRET_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uDefs: { value: null },
        uState: { value: null },
        uSentinel: { value: new THREE.Vector4(s.range, s.period, s.blastRadius, s.damage) },
        uPulse: { value: new THREE.Vector4(p.range, p.period, p.speed, p.width) },
        uOpacity: { value: 1 },
        ...colorUniforms(['danger', 'bg']),
      },
    });
    this.turrets = new THREE.Mesh(this.turretGeom, this.turretMat);
    this.turrets.frustumCulled = false;
    this.turrets.renderOrder = 3;
    this.scene.add(this.turrets);

    // Goal rings
    this.goalMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: GOAL_VERT,
      fragmentShader: GOAL_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uCenter: { value: new THREE.Vector2() },
        uExtent: { value: 1 },
        uRadius: { value: 1 },
        uPhase: { value: 0 },
        uOpacity: { value: 1 },
        ...colorUniforms(['goal']),
      },
    });
    this.goal = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.goalMat);
    this.goal.frustumCulled = false;
    this.goal.renderOrder = 3;
    this.scene.add(this.goal);

    // Replay ribbon and head
    this.trailMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: TRAIL_VERT,
      fragmentShader: TRAIL_FRAG,
      side: THREE.DoubleSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { uHalfWidth: { value: 0.2 }, uColor: { value: rgb(NIGHT.trail) }, uReveal: { value: 0 }, uOpacity: { value: 1 } },
    });
    this.trail = new THREE.Mesh(new THREE.BufferGeometry(), this.trailMat);
    this.trail.frustumCulled = false;
    this.trail.renderOrder = 4;
    this.trail.visible = false;
    this.scene.add(this.trail);
    this.headMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: HEAD_VERT,
      fragmentShader: HEAD_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { uPos: { value: new THREE.Vector2() }, uSize: { value: 12 }, uColor: { value: rgb(NIGHT.trail) }, uOpacity: { value: 1 } },
    });
    const headGeom = new THREE.BufferGeometry();
    headGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3));
    this.head = new THREE.Points(headGeom, this.headMat);
    this.head.frustumCulled = false;
    this.head.renderOrder = 5;
    this.head.visible = false;
    this.scene.add(this.head);

    // Tile flip
    this.flipGeom = new THREE.InstancedBufferGeometry();
    this.flipGeom.copy(new THREE.PlaneGeometry(1, 1));
    this.flipGeom.instanceCount = 0;
    this.flipMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FLIP_VERT,
      fragmentShader: FLIP_FRAG,
      side: THREE.DoubleSide, // the back half of a flip faces away from the camera
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uDims: { value: new THREE.Vector2(1, 1) },
        uOld: { value: new THREE.Vector2(1, 1) },
        uNew: { value: new THREE.Vector2(1, 1) },
        uOrigin: { value: new THREE.Vector2() },
        uK: { value: 0 },
        uT: { value: 0 },
        uTileTime: { value: 0.6 },
        uOldTex: { value: null },
        uNewWorld: { value: null },
        uNewInfo: { value: null },
        uMaxHp: { value: maxHp },
        ...colorUniforms(['floor', 'scar', 'gate', 'goalTile', 'wall', 'wallHard', 'border', 'danger']),
      },
    });
    this.flipMesh = new THREE.Mesh(this.flipGeom, this.flipMat);
    this.flipMesh.frustumCulled = false;
    this.flipMesh.visible = false;
    this.scene.add(this.flipMesh);
    this.snapshotPass = new FullscreenPass(SNAPSHOT_FRAG, { uWorld: { value: null }, uInfo: { value: null }, uMaxHp: { value: maxHp } });

    // Kill marks
    this.heat = null;
    this.deathPass = null;
    this.decayPass = new FullscreenPass(DECAY_FRAG, { uSrc: { value: null }, uDecay: { value: 1 } });
  }

  /** Call after sim.loadMaze(). Starts the tile flip if prepareFlip() ran before the load. */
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
    this.unitShadowMat.uniforms.uUnitSide.value = sim.unitSide;
    this.turretGeom.instanceCount = sim.maze.turrets.length;

    const e = sim.maze.exit;
    const ex = (e.x0 + e.x1) / 2;
    const ey = (e.y0 + e.y1) / 2;
    const radius = Math.max(e.x1 - e.x0, e.y1 - e.y0) * 0.75 + 1;
    this.goalMat.uniforms.uCenter.value.set(ex, ey);
    this.goalMat.uniforms.uRadius.value = radius;
    this.goalMat.uniforms.uExtent.value = radius * 1.5 + 1;
    this.exitCenter = { x: ex, y: ey };

    // Kill-mark heat, sized to the maze.
    if (this.heat) {
      this.heat.read.dispose();
      this.heat.write.dispose();
    }
    this.heat = { read: createTarget(W, H, { type: THREE.HalfFloatType }), write: createTarget(W, H, { type: THREE.HalfFloatType }) };
    clear(this.renderer, this.heat.read);
    clear(this.renderer, this.heat.write);
    if (!this.deathPass) {
      this.deathPass = new ScatterPass(DEATH_VERT, SCATTER_FRAG, {
        uUnitsA: { value: null },
        uUnitsB: { value: null },
        uSize: { value: new THREE.Vector2(W, H) },
        uUnitSide: { value: sim.unitSide },
      }, sim.capacity, 'add');
    }
    this.deathPass.uniforms.uSize.value.set(W, H);

    this.endReplay();
    if (this.pendingFlip) this.startFlip(sim);
  }

  /** Call right after every sim.step(): records kill marks. */
  afterStep(sim) {
    if (!this.deathPass || !this.heat) return;
    const r = this.renderer;
    const prev = r.getRenderTarget();
    const prevAuto = r.autoClear;
    r.autoClear = false;
    const u = this.deathPass.uniforms;
    u.uUnitsA.value = sim.textures.unitsA;
    u.uUnitsB.value = sim.textures.unitsB;
    this.deathPass.geometry.setDrawRange(0, sim.activeUnits);
    this.deathPass.render(r, this.camera2, this.heat.read);
    r.autoClear = prevAuto;
    r.setRenderTarget(prev);
  }

  // ---- Replay -------------------------------------------------------------------------------

  /**
   * Show the winner's path. `path` is from PathRecorder.readWinnerPath(): points in cells.
   * Resolves after `seconds`.
   */
  startReplay(path, seconds) {
    this.endReplay();
    if (!path || path.points.length < 2) return;
    const pts = smoothPath(path.points, 4);
    const n = pts.length;
    const pos = new Float32Array(n * 2 * 3);
    const nor = new Float32Array(n * 2 * 2);
    const side = new Float32Array(n * 2);
    const dist = new Float32Array(n * 2);
    let total = 0;
    const cum = [0];
    for (let i = 1; i < n; i++) {
      total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      cum.push(total);
    }
    for (let i = 0; i < n; i++) {
      const a = pts[Math.max(0, i - 1)];
      const b = pts[Math.min(n - 1, i + 1)];
      let tx = b.x - a.x;
      let ty = b.y - a.y;
      const l = Math.hypot(tx, ty) || 1;
      tx /= l;
      ty /= l;
      for (let k = 0; k < 2; k++) {
        const v = i * 2 + k;
        pos.set([pts[i].x, pts[i].y, 0], v * 3);
        nor.set([-ty, tx], v * 2);
        side[v] = k === 0 ? -1 : 1;
        dist[v] = total > 0 ? cum[i] / total : 0;
      }
    }
    const index = [];
    for (let i = 0; i < n - 1; i++) {
      const a = i * 2;
      index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aNormal', new THREE.BufferAttribute(nor, 2));
    g.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
    g.setAttribute('aDist', new THREE.BufferAttribute(dist, 1));
    g.setIndex(index);
    this.trail.geometry.dispose();
    this.trail.geometry = g;
    this.trail.visible = true;
    this.head.visible = true;
    this.trailMat.uniforms.uOpacity.value = 1;
    this.headMat.uniforms.uOpacity.value = 1;
    this.replay = { pts, cum, total, t: 0, seconds: Math.max(0.5, seconds) };
  }

  endReplay() {
    this.replay = null;
    this.trail.visible = false;
    this.head.visible = false;
  }

  get replaying() {
    return !!this.replay && this.replay.t < this.replay.seconds;
  }

  updateReplay(dt) {
    const rp = this.replay;
    if (!rp) return;
    rp.t += dt;
    // Draw the path over 75% of the time, then hold so it can be read.
    const k = ease(Math.min(1, rp.t / (rp.seconds * 0.75)));
    this.trailMat.uniforms.uReveal.value = k + 1e-4;
    const d = k * rp.total;
    let i = 1;
    while (i < rp.cum.length - 1 && rp.cum[i] < d) i++;
    const a = rp.pts[i - 1];
    const b = rp.pts[i];
    const seg = rp.cum[i] - rp.cum[i - 1] || 1;
    const f = Math.min(1, Math.max(0, (d - rp.cum[i - 1]) / seg));
    this.headMat.uniforms.uPos.value.set(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
  }

  // ---- Tile flip ----------------------------------------------------------------------------

  /** Call right BEFORE sim.loadMaze(next): keeps a copy of the old maze for the flip. */
  prepareFlip(sim) {
    if (!sim.maze) return;
    const { width: W, height: H } = sim.maze;
    if (this.oldTarget) this.oldTarget.dispose();
    this.oldTarget = createTarget(W, H);
    const u = this.snapshotPass.uniforms;
    u.uWorld.value = sim.textures.world;
    u.uInfo.value = sim.textures.info;
    const r = this.renderer;
    const prev = r.getRenderTarget();
    this.snapshotPass.render(r, this.camera2, this.oldTarget);
    r.setRenderTarget(prev);
    this.pendingFlip = { W, H, origin: { ...this.exitCenter } };
  }

  startFlip(sim) {
    const old = this.pendingFlip;
    this.pendingFlip = null;
    const { width: W, height: H } = sim.maze;
    const DW = Math.max(W, old.W);
    const DH = Math.max(H, old.H);
    const fu = this.flipMat.uniforms;
    fu.uDims.value.set(DW, DH);
    fu.uOld.value.set(old.W, old.H);
    fu.uNew.value.set(W, H);
    fu.uOrigin.value.set(old.origin.x, old.origin.y);
    let maxD = 0;
    for (const [x, y] of [[0, 0], [DW, 0], [0, DH], [DW, DH]]) maxD = Math.max(maxD, Math.hypot(x - old.origin.x, y - old.origin.y));
    const tile = Math.min(0.6, this.flipSeconds * 0.35);
    fu.uTileTime.value = tile;
    fu.uK.value = Math.max(0, this.flipSeconds - tile - 0.12) / Math.max(1, maxD);
    fu.uT.value = 0;
    fu.uOldTex.value = this.oldTarget.texture;
    this.flipGeom.instanceCount = DW * DH;
    this.flip = { t: 0, seconds: this.flipSeconds, oldW: old.W, oldH: old.H };
    this.flipMesh.visible = true;
  }

  get flipping() {
    return !!this.flip;
  }

  // ---- Frame ----------------------------------------------------------------------------------

  render(sim, camera, pixelsPerCell, dt = 1 / 60) {
    this.time += dt;
    const tex = sim.textures;
    const r = this.renderer;
    const dpr = r.getPixelRatio();
    const ppc = pixelsPerCell * dpr; // device pixels per cell

    // Kill marks fade (half-life about 2 s).
    if (this.heat) {
      const prev = r.getRenderTarget();
      this.decayPass.uniforms.uSrc.value = this.heat.read.texture;
      this.decayPass.uniforms.uDecay.value = Math.exp(-dt / 2.9);
      this.decayPass.render(r, this.camera2, this.heat.write);
      const t = this.heat.read;
      this.heat.read = this.heat.write;
      this.heat.write = t;
      r.setRenderTarget(prev);
    }

    const pu = this.planeMat.uniforms;
    pu.uWorld.value = tex.world;
    pu.uFields.value = tex.fields;
    pu.uInfo.value = tex.info;
    pu.uHeat.value = this.heat ? this.heat.read.texture : null;
    pu.uTrails.value = this.trails ? 1 : 0;

    // Units: one lattice cell minus a hairline gap (so neighbours read as separate cells, like
    // Game of Life), never under 1.5 px. Below ~4 px the gap would alias, so cells touch.
    const { perCell, gap } = CONFIG.unitLattice;
    const pitch = ppc / perCell;
    const size = Math.max(1.5 * dpr, Math.min(24 * dpr, pitch >= 4 * dpr ? pitch * (1 - gap) : pitch));
    for (const m of [this.unitMat, this.unitShadowMat]) {
      m.uniforms.uUnitsA.value = tex.unitsA;
      m.uniforms.uUnitsB.value = tex.unitsB;
      m.uniforms.uLineageTint.value = this.lineageTint ? 1 : 0;
    }
    this.unitMat.uniforms.uPointSize.value = size;
    this.unitShadowMat.uniforms.uPointSize.value = size;
    this.unitShadowMat.uniforms.uOffset.value.set(0.25 / perCell, -0.25 / perCell);
    this.unitGeom.setDrawRange(0, sim.activeUnits);
    this.unitShadow.visible = ppc > 10;
    // Dense swarms at small sizes would turn into a white sheet: lower opacity as points shrink.
    const baseOpacity = size < 3 * dpr ? 0.45 : 0.62;

    this.turretMat.uniforms.uDefs.value = tex.turretDefs;
    this.turretMat.uniforms.uState.value = tex.turretState;
    // The Architect adds turrets during a maze (src/enemy/), so the count can grow after setMaze.
    this.turretGeom.instanceCount = sim.turretCount ?? sim.maze.turrets.length;
    this.goalMat.uniforms.uPhase.value = (this.time % 1.8) / 1.8;

    // Phases
    let unitFade = 1;
    let worldFade = 1;
    if (this.replay) {
      this.updateReplay(dt);
      unitFade = Math.max(0.15, 1 - this.replay.t * 1.5);
      this.trailMat.uniforms.uHalfWidth.value = Math.max(0.16, (2.2 * dpr) / ppc);
      this.headMat.uniforms.uSize.value = Math.max(10 * dpr, ppc * 0.9);
    }
    if (this.flip) {
      this.flip.t += dt;
      this.flipMat.uniforms.uT.value = this.flip.t;
      worldFade = 0;
      unitFade = 0;
      // The replay trail fades out during the first part of the flip.
      const k = Math.max(0, 1 - this.flip.t / 0.8);
      this.trailMat.uniforms.uOpacity.value = k;
      this.headMat.uniforms.uOpacity.value = k;
      if (k <= 0) this.endReplay();
      if (this.flip.t >= this.flip.seconds) {
        this.flip = null;
        this.flipMesh.visible = false;
        this.flipGeom.instanceCount = 0;
      }
    }
    this.plane.visible = worldFade > 0;
    this.turrets.visible = worldFade > 0;
    this.goal.visible = worldFade > 0;
    this.units.visible = unitFade > 0;
    this.unitShadow.visible = this.unitShadow.visible && unitFade > 0;
    this.unitMat.uniforms.uOpacity.value = baseOpacity * unitFade;
    this.unitShadowMat.uniforms.uOpacity.value = 0.4 * unitFade;
    if (this.flip) this.flipMat.uniforms.uNewWorld.value = tex.world;
    if (this.flip) this.flipMat.uniforms.uNewInfo.value = tex.info;

    r.setRenderTarget(null);
    r.render(this.scene, camera);
  }

  dispose() {
    this.scene.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) o.material.dispose();
    });
    for (const t of [this.heat && this.heat.read, this.heat && this.heat.write, this.oldTarget]) t && t.dispose();
    for (const p of [this.snapshotPass, this.decayPass, this.deathPass]) p && p.dispose();
  }
}

// Catmull-Rom through the recorded cell centres, `sub` points per segment.
function smoothPath(points, sub) {
  const out = [];
  const n = points.length;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(n - 1, i + 2)];
    for (let k = 0; k < sub; k++) {
      const t = k / sub;
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push({ x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) });
    }
  }
  out.push(points[n - 1]);
  return out;
}

function clear(renderer, target) {
  const c = new THREE.Color();
  renderer.getClearColor(c);
  const a = renderer.getClearAlpha();
  const prev = renderer.getRenderTarget();
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, false, false);
  renderer.setClearColor(c, a);
  renderer.setRenderTarget(prev);
}
