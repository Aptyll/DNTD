// GLSL for the simulation passes. GLSL ES 3.00 (WebGL2). GLSL_COMMON from gpu.js is prepended.
//
// Texture layouts (all RGBA float, one texel per cell / unit / lineage / turret):
//   world   (maze W x H):  R cell type (0 open, 1 soft, 2 hard, 3 border, 4 turret), G hp, B dug flag (1 = was wall), A unused
//   fields  (maze W x H):  R pheromone, G damage this tick, B exit scent, A turret threat
//   info    (maze W x H):  R progress to exit (0..1, static, fitness only), G zone (0 none, 1 spawn, 2 exit), B energy reward when dug (economy)
//   deposit (maze W x H):  R pheromone laid, G dig damage, B unit count  (cleared and re-scattered every tick)
//   unitsA  (S x S):       R x, G y (cell units), B heading (radians), A energy
//   unitsB  (S x S):       R version * 256 + lineage, G hp (0 = never spawned, -1 = died this tick), B best progress, A action (0 move, 1 dig, 2 blocked)
//   genome  (3 x L):       texel 0 = genes 0-3, texel 1 = genes 4-7, texel 2 R = lineage version
//   cdf     (L x 1):       R cumulative respawn probability
//   turretDefs  (TW x TH): R x, G y, B type (0 sentinel, 1 pulse), A range   (slot i at (i % TW, i / TW))
//   turretState (TW x TH): R alive, G seconds since last shot, B,A target x,y
//   damage  (maze W x H):  R turret damage dealt to each cell this tick (scattered by DAMAGE_VERT)
//   fitnessSum/Max (L x 1): R best progress at death (sum or max), G deaths, B units that reached the exit

export const COPY_FRAG = /* glsl */ `
uniform sampler2D uSrc;
out vec4 outColor;
void main() { outColor = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0); }
`;

// Applies a short list of cell edits (from the Architect, later maybe the player) to the world.
// An edit only lands if the cell still allows it, so a stale CPU decision cannot break the maze:
//   kind 1 / 2 (membrane): open cell, outside spawn/exit zones, no unit standing in it -> soft / hard wall
//   kind 4 (turret):   soft or hard wall, or an open cell outside the zones with no unit in it -> turret
//   kind 5 (repair):   turret -> turret with the given HP
//   kind 6 (crumble):  soft or hard wall or turret -> open ground (dug): Architect structures that withered
// Each edit is vec4(x, y, kind, hp).
export const MAX_CELL_EDITS = 32;
export const EDIT_FRAG = /* glsl */ `
uniform sampler2D uWorld;
uniform sampler2D uDeposit;
uniform sampler2D uInfo;
uniform vec4 uEdits[${MAX_CELL_EDITS}];
uniform int uEditCount;
out vec4 outWorld;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 w = texelFetch(uWorld, c, 0);
  int t = int(w.r + 0.5);
  for (int i = 0; i < ${MAX_CELL_EDITS}; i++) {
    if (i >= uEditCount) break;
    vec4 e = uEdits[i];
    if (ivec2(e.xy) != c) continue;
    int kind = int(e.z + 0.5);
    if ((kind == 1 || kind == 2) && t == 0 && texelFetch(uInfo, c, 0).g < 0.5 && texelFetch(uDeposit, c, 0).b < 0.5) w = vec4(float(kind), e.w, 0.0, 0.0);
    else if (kind == 4 && (t == 1 || t == 2 || (t == 0 && texelFetch(uInfo, c, 0).g < 0.5 && texelFetch(uDeposit, c, 0).b < 0.5))) w = vec4(4.0, e.w, 0.0, 0.0);
    else if (kind == 5 && t == 4) w.g = e.w;
    else if (kind == 6 && (t == 1 || t == 2 || t == 4)) w = vec4(0.0, 0.0, 1.0, 0.0);
  }
  outWorld = w;
}
`;

// World update: digging, then the maze's living tissue.
//   Regrowth: a cell the swarm dug out grows back as soft tissue once traffic has left it
//   (no unit on it, pheromone faded) and enough of its 8 neighbours are wall. Busy highways
//   stay open; abandoned tunnels heal. Spawn and exit zones never grow.
//   Events (src/enemy/events.js), inside a circle uEvent = (x, y, radius, kind) for a moment:
//   kind 1 quake: soft and hard tissue crumble to open ground (turrets and the border hold)
//   kind 2 bloom: ground the swarm dug out (never the original corridors, so the maze cannot be
//   sealed shut) with some wall around it and no unit on it grows back as soft tissue
//   Grown tissue keeps the dug flag (world.B), so the economy does not pay twice for digging it again.
export const WORLD_FRAG = /* glsl */ `
uniform sampler2D uWorld;
uniform sampler2D uDeposit;
uniform sampler2D uFields;
uniform sampler2D uInfo;
uniform ivec2 uSize;
uniform float uHardFactor;
uniform vec4 uRegrow; // chance per tick, min wall neighbours (of 8), pheromone quiet level, hp
uniform vec4 uEvent;  // x, y, radius, kind (0 none)
uniform float uEventChance; // per tick, per cell, while the event is active
uniform uint uTick;
uniform uint uSeed;
out vec4 outWorld;
int T(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y) return 3;
  return int(texelFetch(uWorld, p, 0).r + 0.5);
}
int wallsAround(ivec2 c) {
  int n = 0;
  for (int dy = -1; dy <= 1; dy++)
    for (int dx = -1; dx <= 1; dx++)
      if ((dx != 0 || dy != 0) && T(c + ivec2(dx, dy)) != 0) n++;
  return n;
}
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 w = texelFetch(uWorld, c, 0);
  int t = int(w.r + 0.5);
  float dig = texelFetch(uDeposit, c, 0).g;
  if ((t == 1 || t == 2 || t == 4) && dig > 0.0) {
    w.g -= dig * (t == 1 ? 1.0 : uHardFactor);
    if (w.g <= 0.0) { w = vec4(0.0, 0.0, 1.0, 0.0); t = 0; }
  }
  bool inEvent = uEvent.w > 0.5 && distance(vec2(c) + 0.5, uEvent.xy) <= uEvent.z;
  if (inEvent && uEvent.w < 1.5 && (t == 1 || t == 2)) {
    if (rand3(uint(c.x + c.y * uSize.x), uTick, uSeed + 77u) < uEventChance) w = vec4(0.0, 0.0, 1.0, 0.0);
  } else if (t == 0 && dig <= 0.0) {
    bool free = texelFetch(uDeposit, c, 0).b < 0.5 && texelFetch(uInfo, c, 0).g < 0.5;
    if (free) {
      float u = rand3(uint(c.x + c.y * uSize.x), uTick, uSeed + 91u);
      if (inEvent && uEvent.w > 1.5) {
        if (u < uEventChance && w.b > 0.5 && wallsAround(c) >= 2) w = vec4(1.0, uRegrow.w, w.b, 0.0);
      } else if (w.b > 0.5 && u < uRegrow.x && texelFetch(uFields, c, 0).r < uRegrow.z && wallsAround(c) >= int(uRegrow.y)) {
        w = vec4(1.0, uRegrow.w, w.b, 0.0);
      }
    }
  }
  outWorld = w;
}
`;

export const TURRET_FRAG = /* glsl */ `
uniform sampler2D uTurretState;
uniform sampler2D uTurretDefs;
uniform sampler2D uWorld;
uniform sampler2D uDeposit;
uniform int uTurretCount;
uniform int uTexW;
uniform ivec2 uSize;
uniform float uDt;
uniform vec4 uSentinel; // range, period, blast radius, damage
uniform vec4 uPulse;    // range, period, speed, width
out vec4 outState;
void main() {
  ivec2 tc = ivec2(gl_FragCoord.xy);
  int i = tc.x + tc.y * uTexW;
  if (i >= uTurretCount) { outState = vec4(0.0); return; }
  vec4 s = texelFetch(uTurretState, tc, 0);
  vec4 d = texelFetch(uTurretDefs, tc, 0);
  ivec2 home = ivec2(d.xy);
  bool alive = int(texelFetch(uWorld, home, 0).r + 0.5) == 4;
  if (!alive) { outState = vec4(0.0, 1e6, d.xy + 0.5); return; }
  float t = s.g + uDt;
  if (d.z < 0.5) {
    // Sentinel: when ready, fire at the densest spot in range (sampled every 2 cells).
    if (t >= uSentinel.y) {
      int R = int(d.w);
      float best = 0.0;
      vec2 bp = s.zw;
      for (int dy = -R; dy <= R; dy += 2) {
        for (int dx = -R; dx <= R; dx += 2) {
          if (dx * dx + dy * dy > R * R) continue;
          ivec2 p = home + ivec2(dx, dy);
          if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y) continue;
          float den = texelFetch(uDeposit, p, 0).b;
          if (den > best) { best = den; bp = vec2(p) + 0.5; }
        }
      }
      if (best > 0.0) { t = 0.0; s.zw = bp; } else { t = uSentinel.y; }
    }
  } else {
    // Pulse: an expanding ring every period.
    if (t >= uPulse.y) t = 0.0;
    s.zw = d.xy + 0.5;
  }
  outState = vec4(1.0, t, s.zw);
}
`;

export const FIELDS_FRAG = /* glsl */ `
uniform sampler2D uFields;
uniform sampler2D uWorld;
uniform sampler2D uDeposit;
uniform sampler2D uInfo;
uniform sampler2D uDamage;
uniform ivec2 uSize;
uniform float uScentDecay;
uniform float uEvaporation;
uniform float uDiffusion;
uniform float uThreatDecay;
uniform vec4 uPurge;       // x, y, radius last tick, radius now (the Architect's alarm wave; 0 = none)
uniform float uPurgeChance; // share of cells the wave front kills as it passes
uniform uint uTick;
uniform uint uSeed;
out vec4 outFields;

vec4 F(ivec2 c) { return texelFetch(uFields, clamp(c, ivec2(0), uSize - 1), 0); }

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  int t = int(texelFetch(uWorld, c, 0).r + 0.5);
  bool open = t == 0;
  vec4 f = F(c);
  vec4 fl = F(c + ivec2(-1, 0));
  vec4 fr = F(c + ivec2(1, 0));
  vec4 fd = F(c + ivec2(0, -1));
  vec4 fu = F(c + ivec2(0, 1));

  float pher = 0.0;
  if (open) {
    float avg = 0.25 * (fl.r + fr.r + fd.r + fu.r);
    pher = mix(f.r, avg, uDiffusion) * uEvaporation + texelFetch(uDeposit, c, 0).r;
  }

  float zone = texelFetch(uInfo, c, 0).g;
  float scent = 0.0;
  if (zone > 1.5) scent = 1.0;
  else if (open) scent = max(max(fl.b, fr.b), max(fd.b, fu.b)) * uScentDecay;

  float threat = 0.0;
  if (t == 4) threat = 1.0;
  else if (open) threat = max(max(fl.a, fr.a), max(fd.a, fu.a)) * uThreatDecay;

  // Turret damage was scattered into uDamage this tick (DAMAGE_VERT): its cost grows with the
  // number of turrets, not with turrets x cells.
  float dmg = texelFetch(uDamage, c, 0).r;
  vec2 p = vec2(c) + 0.5;
  // Purge: the alarm wave kills on the cells its front passes this tick (walls do not stop it).
  if (uPurge.w > uPurge.z) {
    float pd = distance(p, uPurge.xy);
    if (pd > uPurge.z && pd <= uPurge.w && rand3(uint(c.x + c.y * uSize.x), uTick, uSeed + 133u) < uPurgeChance) dmg += 100.0;
  }
  outFields = vec4(pher, dmg, scent, threat);
}
`;

// Scatter: one point sprite per turret slot (gl_PointSize in cells) stamps this tick's damage
// into the damage texture: a Sentinel's blast where it fired this tick, a Pulse's expanding ring.
export const DAMAGE_VERT = /* glsl */ `
uniform sampler2D uTurretState;
uniform sampler2D uTurretDefs;
uniform int uTexW;
uniform ivec2 uSize;
uniform float uDt;
uniform vec4 uSentinel; // range, period, blast radius, damage
uniform vec4 uPulse;    // range, period, speed, width
uniform float uMaxPoint;
flat out vec4 vShot; // centre x, y, radius, kind (0 blast, 1 ring)
void main() {
  int id = gl_VertexID;
  ivec2 tc = ivec2(id % uTexW, id / uTexW);
  vec4 s = texelFetch(uTurretState, tc, 0);
  vec4 d = texelFetch(uTurretDefs, tc, 0);
  gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  gl_PointSize = 1.0;
  vShot = vec4(0.0);
  if (s.r < 0.5) return;
  vec2 centre;
  float extent;
  if (d.z < 0.5) {
    if (s.g >= uDt * 0.5) return; // fired this tick only
    centre = s.zw;
    vShot = vec4(centre, uSentinel.z, 0.0);
    extent = uSentinel.z;
  } else {
    float r = s.g * uPulse.z;
    if (r > d.w) return;
    centre = d.xy + 0.5;
    vShot = vec4(centre, r, 1.0);
    extent = r + uPulse.w;
  }
  gl_PointSize = min(uMaxPoint, ceil(extent * 2.0) + 2.0);
  gl_Position = vec4(centre / vec2(uSize) * 2.0 - 1.0, 0.0, 1.0);
}
`;
export const DAMAGE_FRAG = /* glsl */ `
flat in vec4 vShot;
uniform vec4 uSentinel;
uniform vec4 uPulse;
uniform float uPulseDamage;
out vec4 outColor;
void main() {
  float dist = distance(gl_FragCoord.xy, vShot.xy); // pixel centre = cell centre
  float dmg = 0.0;
  if (vShot.w < 0.5) { if (dist <= vShot.z) dmg = uSentinel.w; }
  else if (abs(dist - vShot.z) < uPulse.w) dmg = uPulseDamage;
  if (dmg <= 0.0) discard;
  outColor = vec4(dmg, 0.0, 0.0, 0.0);
}
`;

export const UNITS_FRAG = /* glsl */ `
uniform sampler2D uUnitsA;
uniform sampler2D uUnitsB;
uniform sampler2D uWorld;
uniform sampler2D uFields;
uniform sampler2D uInfo;
uniform sampler2D uGenome;
uniform sampler2D uCdf;
uniform ivec2 uSize;
uniform int uUnitSide;
uniform int uActive;
uniform int uLineages;
uniform uint uTick;
uniform uint uSeed;
uniform vec4 uSpawn;      // x0, y0, x1, y1
uniform float uSpeed;
uniform float uLook;
uniform float uMaxEnergy;
uniform float uMoveCost;
uniform float uDigCost;
uniform float uMaxHp;
uniform float uScentK;    // -1 / log(decay): converts log(scent) to cells
uniform float uScentRange;
layout(location = 0) out vec4 outA;
layout(location = 1) out vec4 outB;

const float PI = 3.14159265;
const float STEP = PI / 4.0;

ivec2 cellOf(vec2 p) { return clamp(ivec2(floor(p)), ivec2(0), uSize - 1); }
int typeAt(vec2 p) { return int(texelFetch(uWorld, cellOf(p), 0).r + 0.5); }
// Exit scent as "cells of range left": 0 when too faint to sense, up to uScentRange at the exit.
float scentAt(vec4 f) {
  if (f.b <= 0.0) return 0.0;
  return max(0.0, uScentRange + log(f.b) * uScentK);
}

int sampleLineage(float u) {
  int lo = 0;
  int hi = uLineages - 1;
  for (int k = 0; k < 10; k++) {
    if (lo >= hi) break;
    int mid = (lo + hi) / 2;
    if (texelFetch(uCdf, ivec2(mid, 0), 0).r < u) lo = mid + 1; else hi = mid;
  }
  return lo;
}

void main() {
  ivec2 uc = ivec2(gl_FragCoord.xy);
  int id = uc.y * uUnitSide + uc.x;
  if (id >= uActive) { outA = vec4(0.0); outB = vec4(0.0); return; }
  uint uid = uint(id);
  vec4 A = texelFetch(uUnitsA, uc, 0);
  vec4 B = texelFetch(uUnitsB, uc, 0);

  int lineage = int(mod(B.x, 256.0) + 0.5);
  float version = floor(B.x / 256.0 + 0.001);
  bool stale = B.y > 0.0 && texelFetch(uGenome, ivec2(2, lineage), 0).r != version;

  if (B.y <= 0.0 || stale) {
    // Respawn at the spawn gate with a lineage drawn from the respawn distribution.
    int lin = sampleLineage(rand3(uid, uTick, uSeed));
    float ver = texelFetch(uGenome, ivec2(2, lin), 0).r;
    vec2 pos = vec2(mix(uSpawn.x, uSpawn.z, rand3(uid, uTick, uSeed + 1u)),
                    mix(uSpawn.y, uSpawn.w, rand3(uid, uTick, uSeed + 2u)));
    float heading = (rand3(uid, uTick, uSeed + 3u) - 0.5) * PI * 0.8;
    float energy = uMaxEnergy * (0.7 + 0.3 * rand3(uid, uTick, uSeed + 4u));
    float prog = texelFetch(uInfo, cellOf(pos), 0).r;
    outA = vec4(pos, heading, energy);
    outB = vec4(ver * 256.0 + float(lin), uMaxHp, prog, 0.0);
    return;
  }

  vec4 g0 = texelFetch(uGenome, ivec2(0, lineage), 0); // seek, flock, flee, hug
  vec4 g1 = texelFetch(uGenome, ivec2(1, lineage), 0); // dig, wander, persist, lay

  vec2 pos = A.xy;
  float heading = A.z;
  vec4 fHere = texelFetch(uFields, cellOf(pos), 0);
  float scentHere = scentAt(fHere);
  float pherHere = log(1.0 + 10.0 * fHere.r);

  // Score five candidate directions: -90, -45, 0, +45, +90 degrees.
  float bestScore = -1e9;
  int bestK = 0;
  bool bestBlocked = false;
  for (int k = -2; k <= 2; k++) {
    float a = heading + float(k) * STEP;
    vec2 dir = vec2(cos(a), sin(a));
    vec2 q = pos + dir * uLook;
    int ct = typeAt(q);
    bool blocked = ct != 0;
    float score = g1.z * cos(float(k) * STEP)
                + g1.y * (rand3(uid, uTick, uSeed + 10u + uint(k + 2)) - 0.5) * 2.0;
    if (!blocked) {
      vec4 fq = texelFetch(uFields, cellOf(q), 0);
      score += g0.x * clamp(scentAt(fq) - scentHere, -2.0, 2.0);
      score += g0.y * (log(1.0 + 10.0 * fq.r) - pherHere);
      score -= g0.z * (fq.a - fHere.a) * 4.0;
      vec2 right = vec2(cos(a - PI * 0.5), sin(a - PI * 0.5));
      score += g0.w * (typeAt(q + right * uLook) != 0 ? 1.0 : 0.0);
    } else {
      bool diggable = ct == 1 || ct == 2 || ct == 4;
      score += diggable ? (g1.x - 1.0) : -100.0;
    }
    if (score > bestScore) { bestScore = score; bestK = k; bestBlocked = blocked; }
  }

  // Turn at most 45 degrees per tick.
  int turn = clamp(bestK, -1, 1);
  heading = mod(heading + float(turn) * STEP + PI, 2.0 * PI) - PI;
  vec2 dir = vec2(cos(heading), sin(heading));

  float energy = A.w;
  float action = 0.0;
  if (bestBlocked && abs(bestK) <= 1) {
    int ct = typeAt(pos + dir * uLook);
    if (ct == 1 || ct == 2 || ct == 4) { action = 1.0; energy -= uDigCost; }
    else { action = 2.0; energy -= uMoveCost; }
  } else if (abs(bestK) <= 1) {
    // Move, sliding along walls when the diagonal step is blocked.
    vec2 q = pos + dir * uSpeed;
    if (typeAt(q) == 0) pos = q;
    else if (typeAt(vec2(q.x, pos.y)) == 0) pos.x = q.x;
    else if (typeAt(vec2(pos.x, q.y)) == 0) pos.y = q.y;
    else action = 2.0;
    energy -= uMoveCost;
  } else {
    energy -= uMoveCost; // turning on the spot
  }

  vec4 fNow = texelFetch(uFields, cellOf(pos), 0);
  vec4 info = texelFetch(uInfo, cellOf(pos), 0);
  float hp = B.y - fNow.g;
  float best = max(B.z, info.r);
  if (info.g > 1.5) { best = 1.0; hp = -1.0; }        // reached the exit
  else if (energy <= 0.0 || hp <= 0.0) { hp = -1.0; } // died this tick

  outA = vec4(pos, heading, energy);
  outB = vec4(B.x, hp, best, action);
}
`;

// Scatter: each live unit adds to the deposit texture. Mode 0 = its own cell (pheromone,
// unit count); mode 1 = the cell it is digging.
export const DEPOSIT_VERT = /* glsl */ `
uniform sampler2D uUnitsA;
uniform sampler2D uUnitsB;
uniform sampler2D uGenome;
uniform sampler2D uInfo;
uniform ivec2 uSize;
uniform int uUnitSide;
uniform int uMode;
uniform float uLook;
uniform float uLay;
uniform float uDig;
out vec4 vValue;
void main() {
  int id = gl_VertexID;
  ivec2 uc = ivec2(id % uUnitSide, id / uUnitSide);
  vec4 A = texelFetch(uUnitsA, uc, 0);
  vec4 B = texelFetch(uUnitsB, uc, 0);
  gl_PointSize = 1.0;
  vValue = vec4(0.0);
  gl_Position = vec4(2.0, 2.0, 0.0, 1.0); // off-screen unless placed below
  if (B.y <= 0.0) return;
  vec2 cell;
  if (uMode == 0) {
    int lineage = int(mod(B.x, 256.0) + 0.5);
    float lay = texelFetch(uGenome, ivec2(1, lineage), 0).w;
    cell = floor(A.xy);
    // No trail inside the spawn gate: thousands of fresh units there would lay the strongest
    // trail in the maze and a flocking swarm would never leave it (seen once turrets hurt).
    bool atGate = abs(texelFetch(uInfo, ivec2(cell), 0).g - 1.0) < 0.5;
    vValue = vec4(atGate ? 0.0 : uLay * lay, 0.0, 1.0, 0.0);
  } else {
    if (B.w < 0.5 || B.w > 1.5) return;
    cell = floor(A.xy + vec2(cos(A.z), sin(A.z)) * uLook);
    vValue = vec4(0.0, uDig, 0.0, 0.0);
  }
  gl_Position = vec4((cell + 0.5) / vec2(uSize) * 2.0 - 1.0, 0.0, 1.0);
}
`;

// Scatter: each unit that died this tick reports its best progress to its lineage's texel.
export const FITNESS_VERT = /* glsl */ `
uniform sampler2D uUnitsB;
uniform int uUnitSide;
uniform int uLineages;
out vec4 vValue;
void main() {
  int id = gl_VertexID;
  ivec2 uc = ivec2(id % uUnitSide, id / uUnitSide);
  vec4 B = texelFetch(uUnitsB, uc, 0);
  gl_PointSize = 1.0;
  vValue = vec4(0.0);
  gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  if (B.y > -0.5 || B.y < -1.5) return;
  int lineage = int(mod(B.x, 256.0) + 0.5);
  vValue = vec4(B.z, 1.0, B.z >= 1.0 ? 1.0 : 0.0, 0.0);
  gl_Position = vec4((float(lineage) + 0.5) / float(uLineages) * 2.0 - 1.0, 0.0, 0.0, 1.0);
}
`;

export const SCATTER_FRAG = /* glsl */ `
in vec4 vValue;
out vec4 outColor;
void main() { outColor = vValue; }
`;
