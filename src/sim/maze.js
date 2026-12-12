// CPU maze generation. Pure JavaScript (no three.js, no DOM) so it can be tested in Node.
// Produces the initial cell grid, the static progress map used for fitness, the initial exit
// scent, and turret placements. The GPU takes over from here.

import { CONFIG, mazeSize, mazeLevel } from '../config.js';

export const CELL = { OPEN: 0, SOFT: 1, HARD: 2, BORDER: 3, TURRET: 4 };
export const ZONE = { NONE: 0, SPAWN: 1, EXIT: 2 };
export const TURRET_TYPE = { SENTINEL: 0, PULSE: 1 };

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Smooth value noise on a coarse lattice, bilinearly interpolated. Returns values in [0, 1).
function valueNoise(width, height, cellSize, rand) {
  const gw = Math.ceil(width / cellSize) + 2;
  const gh = Math.ceil(height / cellSize) + 2;
  const lattice = new Float32Array(gw * gh);
  for (let i = 0; i < lattice.length; i++) lattice[i] = rand();
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const gy = y / cellSize;
    const y0 = Math.floor(gy);
    const fy = gy - y0;
    const sy = fy * fy * (3 - 2 * fy);
    for (let x = 0; x < width; x++) {
      const gx = x / cellSize;
      const x0 = Math.floor(gx);
      const fx = gx - x0;
      const sx = fx * fx * (3 - 2 * fx);
      const a = lattice[y0 * gw + x0];
      const b = lattice[y0 * gw + x0 + 1];
      const c = lattice[(y0 + 1) * gw + x0];
      const d = lattice[(y0 + 1) * gw + x0 + 1];
      out[y * width + x] = (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
    }
  }
  return out;
}

// Dial's algorithm (bucket queue Dijkstra) for small integer step costs, 4-connected.
// costOf(i) returns the cost of entering cell i, or -1 if impassable.
function dijkstra(width, height, sources, costOf) {
  const n = width * height;
  const dist = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  let maxCost = 1;
  for (let i = 0; i < n; i++) {
    const c = costOf(i);
    if (c > maxCost) maxCost = c;
  }
  const B = maxCost + 1;
  const buckets = Array.from({ length: B }, () => []);
  for (const s of sources) {
    dist[s] = 0;
    buckets[0].push(s);
  }
  let pending = sources.length;
  let d = 0;
  while (pending > 0) {
    const bucket = buckets[d % B];
    while (bucket.length > 0) {
      const i = bucket.pop();
      pending--;
      if (done[i] || dist[i] !== d) continue;
      done[i] = 1;
      const x = i % width;
      const y = (i / width) | 0;
      const nb = [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, y > 0 ? i - width : -1, y < height - 1 ? i + width : -1];
      for (const j of nb) {
        if (j < 0 || done[j]) continue;
        const c = costOf(j);
        if (c < 0) continue;
        const nd = d + c;
        if (dist[j] === -1 || nd < dist[j]) {
          dist[j] = nd;
          buckets[nd % B].push(j);
          pending++;
        }
      }
    }
    d++;
  }
  return dist;
}

/**
 * Generate maze number `n` (1-based).
 * @returns {{
 *   n:number, width:number, height:number, seed:number,
 *   cells:Uint8Array, hp:Float32Array, zone:Uint8Array,
 *   progress:Float32Array, scent:Float32Array,
 *   spawn:{x0:number,y0:number,x1:number,y1:number}, exit:{x0:number,y0:number,x1:number,y1:number},
 *   route:number[], turrets:{x:number,y:number,type:number,range:number}[], routeLength:number
 * }}
 */
export function generateMaze(n, seed, overrides = {}) {
  const mc = { ...CONFIG.maze, ...overrides };
  const level = { ...mazeLevel(n), ...(overrides.level || {}) };
  const size = overrides.size || mazeSize(n);
  const width = size;
  const height = size;
  const N = width * height;
  const rand = mulberry32((seed * 2654435761 + n * 97) >>> 0);

  // 1. Noise fill and border.
  let wall = new Uint8Array(N);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      wall[y * width + x] = border || rand() < mc.wallChance ? 1 : 0;
    }
  }

  // 2. Cave cellular automaton passes.
  let next = new Uint8Array(N);
  for (let pass = 0; pass < mc.caPasses; pass++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
          next[i] = 1;
          continue;
        }
        let count = 0;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && wall[i + dy * width + dx]) count++;
        next[i] = count >= mc.caWallThreshold ? 1 : count <= 3 ? 0 : wall[i];
      }
    }
    [wall, next] = [next, wall];
  }

  // 3. Materials.
  const cells = new Uint8Array(N);
  const material = valueNoise(width, height, Math.max(8, size / 10), rand);
  for (let i = 0; i < N; i++) {
    if (!wall[i]) cells[i] = CELL.OPEN;
    else cells[i] = material[i] < level.hardFrac * 1.6 ? CELL.HARD : CELL.SOFT;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) cells[y * width + x] = CELL.BORDER;
    }
  }

  // 4. Spawn gate (left edge) and exit (right edge), carved open.
  const zone = new Uint8Array(N);
  const spawnH = Math.max(6, Math.round(height * mc.spawnHeightFrac));
  const exitH = Math.max(4, Math.round(height * mc.exitHeightFrac));
  const exitCy = Math.floor(height * (0.2 + 0.6 * rand()));
  const spawn = { x0: 1, x1: 1 + mc.spawnDepth, y0: Math.floor(height / 2 - spawnH / 2), y1: Math.floor(height / 2 + spawnH / 2) };
  const exit = {
    x0: width - 1 - mc.exitDepth,
    x1: width - 1,
    y0: Math.max(1, exitCy - (exitH >> 1)),
    y1: Math.min(height - 1, exitCy - (exitH >> 1) + exitH),
  };
  for (let y = spawn.y0; y < spawn.y1; y++)
    for (let x = spawn.x0; x < spawn.x1; x++) {
      cells[y * width + x] = CELL.OPEN;
      zone[y * width + x] = ZONE.SPAWN;
    }
  for (let y = exit.y0; y < exit.y1; y++)
    for (let x = exit.x0; x < exit.x1; x++) {
      cells[y * width + x] = CELL.OPEN;
      zone[y * width + x] = ZONE.EXIT;
    }

  const exitCells = [];
  for (let i = 0; i < N; i++) if (zone[i] === ZONE.EXIT) exitCells.push(i);

  // 5. Guarantee an open route: shortest path from the spawn gate to the exit where walls are
  // expensive, then carve its wall cells. This connects caves with short tunnels.
  const carveDist = dijkstra(width, height, exitCells, (i) => {
    const c = cells[i];
    if (c === CELL.BORDER) return -1;
    return c === CELL.OPEN ? 1 : mc.routeWallCost;
  });
  const spawnCenter = Math.floor((spawn.y0 + spawn.y1) / 2) * width + spawn.x1 - 1;
  const route = [];
  {
    let i = spawnCenter;
    let guard = N;
    while (zone[i] !== ZONE.EXIT && guard-- > 0) {
      route.push(i);
      if (cells[i] !== CELL.OPEN) cells[i] = CELL.OPEN;
      const x = i % width;
      const y = (i / width) | 0;
      let best = -1;
      let bestD = Infinity;
      const nb = [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, y > 0 ? i - width : -1, y < height - 1 ? i + width : -1];
      for (const j of nb) {
        if (j < 0 || carveDist[j] < 0) continue;
        if (carveDist[j] < bestD) {
          bestD = carveDist[j];
          best = j;
        }
      }
      if (best < 0) break;
      i = best;
    }
    route.push(i);
  }

  // 6. Turrets: wall cells beside the route at evenly spaced points (skipping both ends).
  const turrets = [];
  const count = Math.min(level.turrets, CONFIG.turrets.maxTurrets);
  for (let k = 0; k < count; k++) {
    const t = 0.15 + (0.75 * (k + 0.5)) / Math.max(1, count);
    const ri = route[Math.floor(t * (route.length - 1))];
    const rx = ri % width;
    const ry = (ri / width) | 0;
    // Search outward for a wall cell to host the turret.
    let placed = false;
    for (let r = 1; r <= 10 && !placed; r++) {
      for (let a = 0; a < 12 && !placed; a++) {
        const ang = (a / 12) * Math.PI * 2 + rand() * 0.5;
        const x = Math.round(rx + Math.cos(ang) * r);
        const y = Math.round(ry + Math.sin(ang) * r);
        if (x < 2 || y < 2 || x > width - 3 || y > height - 3) continue;
        const j = y * width + x;
        if ((cells[j] === CELL.SOFT || cells[j] === CELL.HARD) && zone[j] === ZONE.NONE) {
          cells[j] = CELL.TURRET;
          const type = k % 2 === 0 ? TURRET_TYPE.SENTINEL : TURRET_TYPE.PULSE;
          const range = type === TURRET_TYPE.SENTINEL ? CONFIG.turrets.sentinel.range : CONFIG.turrets.pulse.range;
          turrets.push({ x, y, type, range });
          placed = true;
        }
      }
    }
  }

  // 7. HP per cell.
  const hp = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const c = cells[i];
    hp[i] = c === CELL.SOFT ? mc.hp.soft : c === CELL.HARD ? mc.hp.hard : c === CELL.TURRET ? mc.hp.turret : 0;
  }

  // 8. Progress map for fitness: weighted distance to the exit (digging counts as slower travel).
  const pc = mc.progressCost;
  const pdist = dijkstra(width, height, exitCells, (i) => {
    const c = cells[i];
    if (c === CELL.BORDER) return -1;
    return c === CELL.OPEN ? pc.open : c === CELL.SOFT ? pc.soft : c === CELL.HARD ? pc.hard : pc.turret;
  });
  let spawnDist = 0;
  for (let y = spawn.y0; y < spawn.y1; y++)
    for (let x = spawn.x0; x < spawn.x1; x++) spawnDist = Math.max(spawnDist, pdist[y * width + x]);
  const progress = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    progress[i] = pdist[i] < 0 ? 0 : Math.max(0, Math.min(1, 1 - pdist[i] / spawnDist));
  }

  // 9. Initial exit scent: decay^(open distance), so the GPU field starts converged.
  const odist = dijkstra(width, height, exitCells, (i) => (cells[i] === CELL.OPEN ? 1 : -1));
  const scent = new Float32Array(N);
  const decay = CONFIG.fields.exitScentDecay;
  for (let i = 0; i < N; i++) scent[i] = odist[i] < 0 ? 0 : Math.pow(decay, odist[i]);

  return {
    n,
    width,
    height,
    seed,
    cells,
    hp,
    zone,
    progress,
    scent,
    spawn,
    exit,
    route,
    routeLength: route.length,
    turrets,
    openRouteLength: odist[spawnCenter],
  };
}
