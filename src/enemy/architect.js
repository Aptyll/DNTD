// The Architect's brain: pure JS (no three.js, no DOM), testable in Node.
//
// Every cycle it is shown a coarse heat map of what the swarm did (where units walked, dug,
// were killed, starved), credits each of its structures with the value it produced, feeds
// those values to a small learner per action, and plans what to build next. The GPU side
// (architectGpu.js) gathers the heat map, picks concrete cells and applies the builds.
//
// Actions: grow a Sentinel or a Pulse turret out of an existing wall, seal a corridor with a
// soft membrane (diggable), or upgrade a turret (+range, HP refill).

import { CONFIG } from '../config.js';
import { CELL, ZONE, TURRET_TYPE, mulberry32 } from '../sim/maze.js';
import { LinearUCB } from './learner.js';

export const ACTIONS = ['sentinel', 'pulse', 'wall'];
// Feature names, in order. Shown in the lab notebook and docs; keep them short.
export const FEATURES = ['bias', 'heat', 'progress', 'kills', 'dig', 'covered', 'choke', 'surge', 'lost'];
const D = FEATURES.length;

export class ArchitectBrain {
  /**
   * @param {object} opts
   * @param {'learn'|'random'|'heat'} [opts.policy] learn = LinUCB; random = random eligible site;
   *   heat = always the hottest eligible site with a fixed action rotation (non-learning baseline)
   */
  constructor({ seed = 1, policy = 'learn', config = CONFIG.architect, turretConfig = CONFIG.turrets, mazeConfig = CONFIG.maze } = {}) {
    this.cfg = config;
    this.tcfg = turretConfig;
    this.mcfg = mazeConfig;
    this.policy = policy;
    this.rand = mulberry32((seed * 7919) ^ 0x5bd1e995);
    this.G = config.sectors;
    this.models = Object.fromEntries(ACTIONS.map((a) => [a, new LinearUCB(D, config)]));
    // Starting instinct (like the swarm's hand-made brains): "build where the swarm is".
    // Learning then corrects it. Weights are in FEATURES order.
    for (const a of ACTIONS) {
      const w0 = config.instinct[a] || {};
      FEATURES.forEach((f, k) => (this.models[a].w[k] = w0[f] || 0));
    }
    this.maze = null;
    this.history = []; // per-cycle stats for the lab notebook and tests
    this.cycle = 0;
  }

  // ---------------------------------------------------------------- maze setup

  /** Call when a new maze is loaded. Keeps what the learner knows; drops all structures. */
  startMaze(maze, { turretSlots = this.tcfg.maxTurrets } = {}) {
    const G = this.G;
    const { width: W, height: H } = maze;
    this.maze = maze;
    this.ss = W / G; // cells per sector (float)
    this.budget = this.cfg.startBudget;
    this.time = 0;
    this.structures = [];
    this.nextId = 1;
    this.slots = new Array(turretSlots).fill(null); // structure occupying each turret slot
    const n = G * G;
    this.heat = new Float32Array(n);
    this.heatFast = new Float32Array(n);
    this.kills = new Float32Array(n);
    this.dig = new Float32Array(n);
    this.lost = new Float32Array(n);
    this.lastKills = new Float32Array(n);
    this.lastDig = new Float32Array(n);
    this.blockedUntil = new Float32Array(n * ACTIONS.length); // cycle until which a failed site is skipped
    this.attention = new Float32Array(n); // 0..1, how much the Architect is "looking" at each sector
    this.swarmProgress = 0;
    this.valueScale = 0;
    this.front = 0; // progress of the furthest sector the swarm holds (see updateFront)
    this.frontPeak = 0;
    this.alarmFired = (this.cfg.alarm?.thresholds || []).map(() => false);
    this.alarmUntil = -1; // cycle until which the last alarm is fresh
    this.alarm = null; // the alarm raised by the latest observe(), if any
    this.alarmAllowed = new Uint8Array(n);

    // Static sector features from the maze as generated (it changes as units dig; good enough).
    this.progress = new Float32Array(n);
    this.openFrac = new Float32Array(n);
    this.turretSites = new Uint16Array(n); // wall cells next to open cells
    this.allowed = new Uint8Array(n);
    const counts = new Float32Array(n);
    const opens = new Float32Array(n);
    const sp = maze.spawn;
    const ex = maze.exit;
    const spawnBuf = this.cfg.spawnBuffer * W;
    const exitBuf = this.cfg.exitBuffer * W;
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        const s = this.sectorOf(x, y);
        counts[s]++;
        const c = maze.cells[i];
        if (c === CELL.OPEN) {
          opens[s]++;
          this.progress[s] += maze.progress[i];
        } else if ((c === CELL.SOFT || c === CELL.HARD) && maze.zone[i] === ZONE.NONE) {
          const W4 = [i - 1, i + 1, i - W, i + W];
          if (W4.some((j) => maze.cells[j] === CELL.OPEN)) this.turretSites[s]++;
        }
      }
    }
    for (let s = 0; s < n; s++) {
      this.progress[s] = opens[s] ? this.progress[s] / opens[s] : 0;
      this.openFrac[s] = counts[s] ? opens[s] / counts[s] : 0;
      const cx = ((s % G) + 0.5) * this.ss;
      const cy = (Math.floor(s / G) + 0.5) * this.ss;
      const dSpawn = rectDistance(cx, cy, sp);
      const dExit = rectDistance(cx, cy, ex);
      this.allowed[s] = dSpawn > spawnBuf && dExit > exitBuf ? 1 : 0;
      this.alarmAllowed[s] = dSpawn > spawnBuf && dExit > (this.cfg.alarm?.exitBuffer ?? this.cfg.exitBuffer) * W ? 1 : 0;
    }

    // The maze's own turrets: tracked so kills can be split fairly and they can be upgraded.
    maze.turrets.forEach((t, slot) => {
      this.addStructure({ owner: 'maze', action: t.type === TURRET_TYPE.SENTINEL ? 'sentinel' : 'pulse', x: t.x, y: t.y, cells: [t.y * W + t.x], slot, range: t.range, type: t.type, x0: null });
    });
  }

  sectorOf(x, y) {
    const G = this.G;
    const sx = Math.min(G - 1, Math.max(0, Math.floor(x / this.ss)));
    const sy = Math.min(G - 1, Math.max(0, Math.floor(y / this.ss)));
    return sy * G + sx;
  }

  sectorRect(s, margin = 0) {
    const G = this.G;
    const { width: W, height: H } = this.maze;
    const sx = s % G;
    const sy = Math.floor(s / G);
    const x0 = Math.max(1, Math.floor(sx * this.ss) - margin);
    const y0 = Math.max(1, Math.floor(sy * this.ss) - margin);
    const x1 = Math.min(W - 1, Math.floor((sx + 1) * this.ss) + margin);
    const y1 = Math.min(H - 1, Math.floor((sy + 1) * this.ss) + margin);
    return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
  }

  addStructure(s) {
    const st = {
      id: this.nextId++,
      level: 0,
      alive: true,
      born: this.time,
      value: 0, // total credited value
      rate: 0, // EMA of value per cycle
      samplesLeft: s.owner === 'architect' ? this.cfg.samplesPerBuild : 0,
      landed: s.owner !== 'architect', // architect builds land after their telegraph (see land())
      ...s,
    };
    st.sector = this.sectorOf(st.x, st.y);
    if (st.slot != null) {
      this.slots[st.slot] = st;
      this.computeCoverage(st);
    }
    this.structures.push(st);
    return st;
  }

  computeCoverage(st) {
    const G = this.G;
    const reach = st.range + this.ss * 0.7071;
    st.covers = [];
    const r = Math.ceil(reach / this.ss) + 1;
    const sx0 = Math.floor(st.x / this.ss);
    const sy0 = Math.floor(st.y / this.ss);
    for (let sy = sy0 - r; sy <= sy0 + r; sy++) {
      for (let sx = sx0 - r; sx <= sx0 + r; sx++) {
        if (sx < 0 || sy < 0 || sx >= G || sy >= G) continue;
        const cx = (sx + 0.5) * this.ss;
        const cy = (sy + 0.5) * this.ss;
        if (Math.hypot(cx - st.x - 0.5, cy - st.y - 0.5) <= reach) st.covers.push(sy * G + sx);
      }
    }
  }

  // ---------------------------------------------------------------- observe

  /**
   * @param {object} obs
   * @param {Float32Array} obs.heat sectors^2 x 4: R unit-seconds present, G kills weighted by the
   *   victims' progress, B unit-seconds digging weighted by progress, A starvation deaths
   * @param {number} obs.dt seconds since the last observation
   * @param {Float32Array} [obs.turretAlive] alive flag per turret slot
   * @param {Map<number, number>} [obs.cellTypes] current cell type for probed cells (index -> type)
   * @param {number} [obs.swarmProgress] recent mean progress at death of the swarm (0..1)
   */
  observe({ heat, dt, turretAlive, cellTypes, swarmProgress }) {
    const n = this.G * this.G;
    this.time += dt;
    this.cycle++;
    if (swarmProgress != null) this.swarmProgress = swarmProgress;
    const kSlow = 1 - Math.pow(0.5, dt / this.cfg.heatHalfLife);
    const kFast = 1 - Math.pow(0.5, dt / this.cfg.surgeHalfLife);
    let killsTotal = 0;
    for (let s = 0; s < n; s++) {
      const pres = heat[s * 4] / dt; // mean units present
      const kills = heat[s * 4 + 1];
      const dig = heat[s * 4 + 2];
      const lost = heat[s * 4 + 3];
      killsTotal += kills;
      this.heat[s] += (pres - this.heat[s]) * kSlow;
      this.heatFast[s] += (pres - this.heatFast[s]) * kFast;
      this.kills[s] += (kills / dt - this.kills[s]) * kSlow;
      this.dig[s] += (dig / dt - this.dig[s]) * kSlow;
      this.lost[s] += (lost / dt - this.lost[s]) * kSlow;
      this.lastKills[s] = kills;
      this.lastDig[s] = dig;
    }

    // Credit: kills in a sector are split between the live turrets covering it; membranes earn
    // the digging they absorb in their sector plus a share of the kills there (they hold units in place).
    const cover = new Float32Array(n);
    const walls = new Float32Array(n);
    // Credit goes to everything that stood at the start of the cycle, including structures
    // destroyed during it (a membrane dug through still absorbed that digging).
    const live = this.structures.filter((st) => st.alive && st.landed);
    for (const st of live) {
      if (st.slot != null) for (const s of st.covers) cover[s]++;
      else walls[st.sector]++;
    }
    for (const st of live) {
      let v = 0;
      if (st.slot != null) {
        for (const s of st.covers) v += this.lastKills[s] / cover[s];
      } else {
        const s = st.sector;
        v = (this.lastDig[s] * this.cfg.wallDigValue + this.cfg.wallKillShare * this.lastKills[s]) / walls[s];
      }
      st.value += v;
      st.lastValue = v;
      st.rate += (v - st.rate) * 0.3;
    }
    // Liveness of structures.
    for (const st of this.structures) {
      if (!st.alive || !st.landed) continue;
      if (st.slot != null && turretAlive) st.alive = turretAlive[st.slot] > 0.5;
      else if (st.slot == null && cellTypes) st.alive = st.cells.some((i) => cellTypes.get(i) === CELL.SOFT || cellTypes.get(i) === CELL.HARD);
      if (!st.alive && st.slot != null && this.slots[st.slot] === st) this.slots[st.slot] = null;
    }

    // Learning target: value per unit of cost, relative to a slow running scale (so it does not
    // depend on how many units the player has), squashed so one lucky cycle cannot dominate.
    // (The first cycle after landing is partial and slightly undervalues every build alike; it is
    // kept because a membrane can be dug through within that first cycle, which is worth learning.)
    const mine = live.filter((st) => st.samplesLeft > 0 && st.features);
    if (mine.length) {
      let mean = 0;
      for (const st of live) if (st.owner === 'architect') mean += st.rate / st.cost;
      mean /= Math.max(1, live.filter((st) => st.owner === 'architect').length);
      if (mean > 0) this.valueScale = this.valueScale ? this.valueScale + (mean - this.valueScale) * 0.1 : mean;
    }
    for (const st of mine) {
      const v = st.lastValue;
      if (this.policy === 'learn' && this.valueScale > 0) {
        const y = Math.log1p(v / st.cost / this.valueScale);
        this.models[st.action].update(st.features, y);
      }
      st.samplesLeft--;
    }

    // Income, with mercy when the swarm is struggling.
    const c = this.cfg;
    const mazeN = this.maze.n || 1;
    this.updateFront();
    const dir = c.director;
    if (dir && dir.enabled) {
      const T = dir.seconds + dir.perMaze * (mazeN - 1);
      this.pace = dir.start + (1 - dir.start) * Math.min(1, this.time / T);
      this.gap = this.front - this.pace;
      this.mercy = this.gap >= 0 ? 1 + (dir.boost - 1) * clamp01(this.gap / 0.1) : clamp01(1 + this.gap / dir.behind);
    } else {
      this.mercy = c.mercyFloor + (1 - c.mercyFloor) * clamp01((this.front - c.mercyZero) / (c.mercyTarget - c.mercyZero));
    }
    this.income = c.incomeBase * (1 + c.incomePerMaze * (mazeN - 1)) * this.mercy;
    this.budget += this.income * dt;
    const up = c.upkeep;
    if (up) {
      const mineLive = this.structures.filter((st) => st.alive && st.landed && st.owner === 'architect');
      const nT = mineLive.filter((st) => st.slot != null).length;
      this.upkeep = (nT * up.turret + (mineLive.length - nT) * up.wall);
      this.budget -= this.upkeep * dt;
    }
    this.alarm = this.checkAlarm();

    const stats = {
      cycle: this.cycle,
      time: this.time,
      budget: this.budget,
      income: this.income,
      mercy: this.mercy,
      kills: killsTotal,
      turrets: live.filter((s) => s.owner === 'architect' && s.slot != null).length,
      walls: live.filter((s) => s.slot == null).length,
      front: this.front,
      pace: this.pace,
      upkeep: this.upkeep || 0,
      alarm: this.alarm ? this.alarm.level : -1,
      weights: Object.fromEntries(ACTIONS.map((a) => [a, Array.from(this.models[a].w)])),
    };
    this.history.push(stats);
    return stats;
  }

  // ---------------------------------------------------------------- front and alarm

  /** The swarm's front: progress of the furthest sector with units in it (surge memory). */
  updateFront() {
    const need = this.cfg.alarm?.frontPresence ?? 0.3;
    let f = 0;
    let at = -1;
    for (let s = 0; s < this.heatFast.length; s++) if (this.heatFast[s] >= need && this.progress[s] > f) { f = this.progress[s]; at = s; }
    this.front = f;
    this.frontSector = at;
    this.frontPeak = Math.max(this.frontPeak, f);
  }

  /** Raise an alarm when the front crosses an armed threshold; re-arm those it fell back from. */
  checkAlarm() {
    const a = this.cfg.alarm;
    if (!a || !a.enabled) return null;
    let level = -1;
    a.thresholds.forEach((th, k) => {
      if (this.alarmFired[k] && this.front < th - a.rearmDrop) this.alarmFired[k] = false;
      if (!this.alarmFired[k] && this.front >= th) {
        this.alarmFired[k] = true;
        level = k;
      }
    });
    if (level < 0) return null;
    const mazeN = this.maze.n || 1;
    const grant = a.grant.base + a.grant.perMaze * (mazeN - 1);
    this.budget += grant;
    this.alarmUntil = this.cycle + a.cycles;
    return { level, front: this.front, grant, cycle: this.cycle };
  }

  alarmFresh() {
    return this.cycle <= this.alarmUntil;
  }

  /**
   * Emergency orders for a fresh alarm: membranes and sentinels in the sectors just ahead of the
   * front, closest to it first. A scripted reflex, not learned (they report no samples).
   */
  planAlarm(lim, myTurrets, myWalls) {
    const a = this.cfg.alarm;
    const G = this.G;
    const n = G * G;
    const lo = this.front + a.ahead[0];
    const hi = this.front + a.ahead[1];
    const target = this.front + (a.ahead[0] + a.ahead[1]) * 0.35;
    const pendingSectors = new Set((this.pending || []).map((o) => o.sector));
    const turretSectors = this.structures.filter((st) => st.alive && st.slot != null).map((st) => st.sector);
    const near = (s) => {
      // Units in and around the sector: emergency builds go where the swarm is about to arrive.
      const sx = s % G;
      const sy = Math.floor(s / G);
      let h = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = sx + dx;
        const y = sy + dy;
        if (x >= 0 && y >= 0 && x < G && y < G) h += this.heatFast[y * G + x];
      }
      return h;
    };
    const sites = [];
    let maxNear = 1e-6;
    for (let s = 0; s < n; s++) {
      if (!this.alarmAllowed[s] || !this.openFrac[s] || pendingSectors.has(s)) continue;
      const p = this.progress[s];
      if (p < lo || p > hi) continue;
      const h = near(s);
      if (h <= 0) continue;
      maxNear = Math.max(maxNear, h);
      sites.push({ s, p, h });
    }
    for (const x of sites) x.score = -Math.abs(x.p - target) * 4 + Math.sqrt(x.h / maxNear);
    sites.sort((x, y) => y.score - x.score);
    const orders = [];
    let turretsLeft = lim.turrets - myTurrets.length;
    let wallsLeft = lim.walls - myWalls.length;
    let slotsLeft = this.slots.filter((x) => x === null).length;
    let budget = this.budget;
    for (const site of sites) {
      if (orders.length >= a.builds) break;
      const sx = site.s % G;
      const sy = Math.floor(site.s / G);
      const spaced = turretSectors.every((t) => Math.max(Math.abs((t % G) - sx), Math.abs(Math.floor(t / G) - sy)) >= this.cfg.turretSpacing);
      // Membranes first (they stop the surge), a sentinel behind every other one.
      const wantTurret = !this.siteMap && orders.length % 2 === 1 && spaced && turretsLeft > 0 && slotsLeft > 0;
      const action = wantTurret ? 'sentinel' : wallsLeft > 0 ? 'wall' : !this.siteMap && spaced && turretsLeft > 0 && slotsLeft > 0 ? 'sentinel' : null;
      if (this.siteMap && orders.length >= a.walls) break;
      if (!action) continue;
      const cost = this.cfg.cost[action];
      if (cost > budget) break;
      budget -= cost;
      if (action === 'wall') wallsLeft--;
      else {
        turretsLeft--;
        slotsLeft--;
        turretSectors.push(site.s);
      }
      orders.push({ action, sector: site.s, x: null, score: site.score, cost, emergency: true, wallCells: this.cfg.wallCells * 2 });
    }
    if (this.siteMap) {
      // A gauntlet: many turrets on the road just ahead of the front.
      const lim2 = lim.turrets - myTurrets.length - orders.filter((o) => o.action !== 'wall').length;
      const k = Math.min(a.turrets, lim2, slotsLeft);
      const maxT = Math.max(1e-6, this.siteMap.maxTraffic);
      orders.push(...this.pickSites({
        k,
        budget,
        emergency: true,
        score: (site) => {
          if (!this.alarmAllowed[site.sector]) return null;
          const p = this.progress[site.sector];
          if (p < lo || p > hi) return null;
          return -Math.abs(p - target) * 4 + Math.sqrt(site.traffic / maxT);
        },
      }));
    }
    return orders;
  }

  // ---------------------------------------------------------------- features and plan

  featuresOf(s, coverCount) {
    const G = this.G;
    const n = G * G;
    let maxHeat = 1e-6, maxKills = 1e-6, maxDig = 1e-6, maxLost = 1e-6;
    if (!this._norm || this._norm.cycle !== this.cycle) {
      for (let i = 0; i < n; i++) {
        maxHeat = Math.max(maxHeat, this.heat[i]);
        maxKills = Math.max(maxKills, this.kills[i]);
        maxDig = Math.max(maxDig, this.dig[i]);
        maxLost = Math.max(maxLost, this.lost[i]);
      }
      this._norm = { cycle: this.cycle, maxHeat, maxKills, maxDig, maxLost };
    }
    const z = this._norm;
    const x = new Float64Array(D);
    x[0] = 1;
    x[1] = Math.sqrt(this.heat[s] / z.maxHeat);
    x[2] = this.progress[s];
    x[3] = Math.sqrt(this.kills[s] / z.maxKills);
    x[4] = Math.sqrt(this.dig[s] / z.maxDig);
    x[5] = Math.min(1, coverCount[s] / 2);
    x[6] = this.openFrac[s] > 0 ? 1 - this.openFrac[s] : 0;
    x[7] = Math.max(-1, Math.min(1, (this.heatFast[s] - this.heat[s]) / z.maxHeat * 4));
    x[8] = Math.sqrt(this.lost[s] / z.maxLost);
    return x;
  }

  limits() {
    const n = this.maze.n || 1;
    const c = this.cfg;
    const fresh = c.alarm && c.alarm.enabled && this.alarmFresh && this.alarmFresh();
    const area = this.maze.width * this.maze.height;
    // Turrets scale with the maze's area (cfg.turretDensity), so a big maze gets hundreds.
    const turrets = c.turretDensity ? Math.max(c.maxTurrets.base, Math.round(area * c.turretDensity)) : c.maxTurrets.base + c.maxTurrets.perMaze * (n - 1);
    return {
      turrets: Math.round(turrets * (fresh ? 1 + c.alarm.extraTurretFrac : 1)),
      walls: c.maxWalls.base + c.maxWalls.perMaze * (n - 1) + (fresh ? c.alarm.extraWalls : 0),
    };
  }

  /**
   * Mass turret placement from the GPU site map (one best wall-beside-the-road cell per block, see
   * architectGpu.js). Sites are scored by the learned value of their sector for the better turret
   * type, plus local traffic, and picked greedily with a minimum spacing in cells.
   * @param {object} o
   * @param {number} o.k most sites to pick
   * @param {number} o.budget matter available
   * @param {(site:object)=>number|null} o.score score for a site, or null to skip it
   * @param {boolean} [o.emergency]
   */
  pickSites({ k, budget, score, emergency = false }) {
    const map = this.siteMap;
    if (!map || k <= 0) return [];
    // Defence in depth: at most bandShare of the turret cap in any tenth of the way to the exit,
    // so the turrets form layers along the route instead of one cordon the swarm cannot cross.
    const bandCap = Math.max(4, Math.ceil(this.limits().turrets * (this.cfg.bandShare || 1)));
    const band = (sector) => Math.min(9, Math.floor(this.progress[sector] * 10));
    const inBand = new Array(10).fill(0);
    for (const st of this.structures) if (st.alive && st.slot != null && st.owner === 'architect') inBand[band(st.sector)]++;
    for (const b of this.pending || []) if (b.site && b.site.turret) inBand[band(b.sector)]++;
    const sp = this.cfg.siteSpacing;
    const sp2 = sp * sp;
    // Occupancy buckets of existing and pending turrets, for the spacing rule.
    const bucket = new Map();
    const key = (bx, by) => bx * 4096 + by;
    const add = (x, y) => {
      const kk = key(Math.floor(x / sp), Math.floor(y / sp));
      if (!bucket.has(kk)) bucket.set(kk, []);
      bucket.get(kk).push([x, y]);
    };
    const free = (x, y) => {
      const bx = Math.floor(x / sp);
      const by = Math.floor(y / sp);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const l = bucket.get(key(bx + dx, by + dy));
        if (l) for (const [px, py] of l) if ((px - x) ** 2 + (py - y) ** 2 < sp2) return false;
      }
      return true;
    };
    for (const st of this.structures) if (st.alive && st.slot != null) add(st.x, st.y);
    for (const b of this.pending || []) if (b.site && b.site.turret) add(b.site.turret.x, b.site.turret.y);

    const cands = [];
    for (const site of map.sites) {
      const v = score(site);
      if (v == null) continue;
      cands.push({ site, v: v + this.rand() * 0.05 });
    }
    cands.sort((a, b) => b.v - a.v);
    const out = [];
    for (const c of cands) {
      if (out.length >= k) break;
      const { x, y, sector } = c.site;
      if (!emergency && inBand[band(sector)] >= bandCap) continue;
      if (!free(x, y)) continue;
      const action = this.policy === 'random' ? (this.rand() < 0.5 ? 'sentinel' : 'pulse') : this.bestTurret[sector] || 'sentinel';
      const cost = this.cfg.cost[action];
      if (cost > budget) break;
      budget -= cost;
      add(x, y);
      inBand[band(sector)]++;
      out.push({ action, sector, x: this.sectorX[sector], score: c.v, cost, emergency, cellSite: c.site });
    }
    return out;
  }

  /**
   * Decide what to build this cycle. Returns orders; each must be resolved to cells with
   * resolveSite() (needs the current world around the sector) and then committed.
   */
  plan() {
    const G = this.G;
    const n = G * G;
    const c = this.cfg;
    const lim = this.limits();
    const live = this.structures.filter((st) => st.alive);
    const myTurrets = live.filter((st) => st.owner === 'architect' && st.slot != null);
    const myWalls = live.filter((st) => st.owner === 'architect' && st.slot == null);
    const freeSlot = this.slots.indexOf(null);
    const coverCount = new Float32Array(n);
    for (const st of live) if (st.slot != null) for (const s of st.covers) coverCount[s]++;
    const turretSectors = live.filter((st) => st.slot != null).map((st) => st.sector);
    const wallSectors = new Set(myWalls.map((st) => st.sector));
    const pendingSectors = new Set((this.pending || []).map((o) => o.sector));

    const mass = !!this.siteMap;
    if (mass) {
      // Value of a turret in every sector (also unvisited ones: the Architect prepares ahead).
      this.sectorValue = new Float32Array(n).fill(-Infinity);
      this.bestTurret = new Array(n);
      this.sectorX = new Array(n);
      for (let s = 0; s < n; s++) {
        if (!this.alarmAllowed[s]) continue;
        const x = this.featuresOf(s, coverCount);
        this.sectorX[s] = x;
        let best = -Infinity;
        for (const a of ['sentinel', 'pulse']) {
          const v = this.policy === 'learn' ? this.models[a].score(x) : this.policy === 'heat' ? x[1] : 0;
          if (v > best) { best = v; this.bestTurret[s] = a; }
        }
        this.sectorValue[s] = best;
      }
    }
    // A fresh alarm spends its grant on emergency builds first.
    const emergency = this.alarm && this.policy !== 'none' ? this.planAlarm(lim, myTurrets, myWalls) : [];
    this.alarm = null;
    for (const o of emergency) pendingSectors.add(o.sector);

    const candidates = [];
    this.attention.fill(0);
    let maxAtt = 1e-6;
    for (let s = 0; s < n; s++) {
      if (!this.allowed[s] || this.heat[s] < 0.05 || pendingSectors.has(s)) continue;
      const x = this.featuresOf(s, coverCount);
      const sx = s % G;
      const sy = Math.floor(s / G);
      const spaced = turretSectors.every((t) => Math.max(Math.abs((t % G) - sx), Math.abs(Math.floor(t / G) - sy)) >= c.turretSpacing);
      for (let ai = 0; ai < ACTIONS.length; ai++) {
        const action = ACTIONS[ai];
        if (this.blockedUntil[s * ACTIONS.length + ai] > this.cycle) continue;
        if (action === 'wall') {
          if (myWalls.length >= lim.walls || this.openFrac[s] === 0 || wallSectors.has(s)) continue;
        } else {
          if (myTurrets.length >= lim.turrets || freeSlot < 0 || (!this.turretSites[s] && !this.openFrac[s]) || !spaced) continue;
        }
        if (mass && action !== 'wall') {
          // Turrets are placed by pickSites() below; still let them draw the gaze.
          const att = this.policy === 'learn' ? this.models[action].predict(x) : x[1];
          if (att > this.attention[s]) this.attention[s] = att;
          if (att > maxAtt) maxAtt = att;
          continue;
        }
        let score;
        if (this.policy === 'learn') score = this.models[action].score(x);
        else if (this.policy === 'heat') score = x[1] + (action === ACTIONS[this.cycle % 3] ? 10 : 0);
        else score = this.rand();
        candidates.push({ action, sector: s, x, score, cost: c.cost[action] });
        const att = this.policy === 'learn' ? this.models[action].predict(x) : x[1];
        if (att > this.attention[s]) this.attention[s] = att;
        if (att > maxAtt) maxAtt = att;
      }
    }
    for (let s = 0; s < n; s++) this.attention[s] = Math.max(0, this.attention[s] / maxAtt);

    // Upgrades: data-driven but not learned. Predicted value scales a turret's observed kill
    // rate by the extra area that the longer range covers.
    const upgradeable = live.filter((st) => st.slot != null && st.level < c.maxUpgrade && st.rate > 0);
    for (const st of upgradeable) {
      const gain = Math.pow(1 + c.rangeGain, 2) - 1;
      const scale = this.valueScale || 1;
      const score = this.policy === 'learn' ? Math.log1p((st.rate * gain) / c.cost.upgrade / scale) : this.policy === 'random' ? this.rand() : -1;
      candidates.push({ action: 'upgrade', sector: st.sector, target: st, score, cost: c.cost.upgrade });
    }

    candidates.sort((a, b) => b.score - a.score);
    const orders = [...emergency];
    const used = new Set(emergency.map((o) => o.sector));
    let budget = this.budget - emergency.reduce((s, o) => s + o.cost, 0);
    let turretsLeft = lim.turrets - myTurrets.length - emergency.filter((o) => o.action !== 'wall').length;
    let wallsLeft = lim.walls - myWalls.length - emergency.filter((o) => o.action === 'wall').length;
    let slotsLeft = this.slots.filter((x) => x === null).length - emergency.filter((o) => o.action !== 'wall').length;
    const maxOrders = c.maxBuildsPerCycle + emergency.length;
    for (const cand of candidates) {
      if (orders.length >= maxOrders) break;
      if (used.has(cand.sector)) continue;
      const isTurret = cand.action === 'sentinel' || cand.action === 'pulse';
      if (isTurret && (turretsLeft <= 0 || slotsLeft <= 0)) continue;
      if (cand.action === 'wall' && wallsLeft <= 0) continue;
      // Save up for the best option rather than spending on a worse cheap one.
      if (cand.cost > budget) break;
      budget -= cand.cost;
      used.add(cand.sector);
      if (isTurret) {
        turretsLeft--;
        slotsLeft--;
      }
      if (cand.action === 'wall') wallsLeft--;
      orders.push(cand);
    }
    if (mass) {
      // Normalise sector values over sectors the swarm can reach, then add local traffic.
      let lo = Infinity, hi = -Infinity;
      for (let s = 0; s < n; s++) if (Number.isFinite(this.sectorValue[s])) { lo = Math.min(lo, this.sectorValue[s]); hi = Math.max(hi, this.sectorValue[s]); }
      const span = Math.max(1e-6, hi - lo);
      const maxT = Math.max(1e-6, this.siteMap.maxTraffic);
      const k = Math.min(c.maxTurretBuilds, turretsLeft, slotsLeft);
      const picks = this.pickSites({
        k,
        budget,
        score: (site) => {
          const v = this.sectorValue[site.sector];
          if (!Number.isFinite(v) || !this.allowed[site.sector]) return null;
          if (this.progress[site.sector] < (c.minSiteProgress || 0)) return null; // no camping the spawn side
          if (this.policy === 'random') return this.rand();
          return (v - lo) / span + c.trafficWeight * Math.sqrt(site.traffic / maxT) + (c.progressWeight || 0) * this.progress[site.sector];
        },
      });
      orders.push(...picks);
    }
    this.lastPlan = { candidates: candidates.length, orders: orders.map((o) => o.action) };
    return orders;
  }

  /**
   * Pick concrete cells for an order, given the current world types in the sector rectangle
   * (from sectorRect(order.sector, 1)). Returns null if nothing suitable is left there.
   * @param {object} order from plan()
   * @param {{x:number,y:number,w:number,h:number,types:Uint8Array}} rect
   */
  resolveSite(order, rect) {
    const site = this.findSite(order, rect);
    if (!site && order.action !== 'upgrade') {
      // The world changed under the static estimate (units dug it out, or it is crowded):
      // skip this sector for this action for a while instead of retrying it every cycle.
      this.blockedUntil[order.sector * ACTIONS.length + ACTIONS.indexOf(order.action)] = this.cycle + this.cfg.blockedCycles;
    }
    return site;
  }

  /** A turret site the GPU site map already chose (mass placement): no readback needed. */
  cellSiteFor(order) {
    const c = order.cellSite;
    const slot = this.slots.indexOf(null);
    if (slot < 0) return null;
    const type = order.action === 'sentinel' ? TURRET_TYPE.SENTINEL : TURRET_TYPE.PULSE;
    const range = type === TURRET_TYPE.SENTINEL ? this.tcfg.sentinel.range : this.tcfg.pulse.range;
    return { cells: [{ x: c.x, y: c.y, kind: 'turret', hp: this.mcfg.hp.turret }], turret: { x: c.x, y: c.y, type, range, owner: 'architect' }, slot };
  }

  findSite(order, rect) {
    if (order.cellSite) return this.cellSiteFor(order);
    const { width: W } = this.maze;
    const zone = this.maze.zone;
    const at = (x, y) => {
      const lx = x - rect.x;
      const ly = y - rect.y;
      if (lx < 0 || ly < 0 || lx >= rect.w || ly >= rect.h) return CELL.BORDER;
      return rect.types[ly * rect.w + lx];
    };
    const inner = this.sectorRect(order.sector, 0);
    const insideSector = (x, y) => x >= inner.x && y >= inner.y && x < inner.x + inner.w && y < inner.y + inner.h;
    const countOpenWithin = (x, y, r) => {
      let k = 0;
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (at(x + dx, y + dy) === CELL.OPEN) k++;
      return k;
    };

    if (order.action === 'upgrade') {
      const st = order.target;
      if (!st.alive) return null;
      const range = st.range * (1 + this.cfg.rangeGain);
      const hp = this.mcfg.hp.turret;
      return { cells: [{ x: st.x, y: st.y, kind: 'repair', hp }], turret: { x: st.x, y: st.y, type: st.type, range, owner: st.owner }, slot: st.slot };
    }

    if (order.action === 'wall') {
      // Seed at the narrowest open cell, then grow across the corridor.
      let best = null;
      let bestScore = -1;
      for (let y = inner.y; y < inner.y + inner.h; y++) {
        for (let x = inner.x; x < inner.x + inner.w; x++) {
          if (at(x, y) !== CELL.OPEN || zone[y * W + x] !== ZONE.NONE) continue;
          const score = 25 - countOpenWithin(x, y, 2) + this.rand() * 0.5;
          if (score > bestScore) { bestScore = score; best = [x, y]; }
        }
      }
      if (!best) return null;
      const chosen = [];
      const seen = new Set([best[1] * W + best[0]]);
      let frontier = [best];
      const want = order.wallCells || this.cfg.wallCells;
      while (frontier.length && chosen.length < want) {
        // Prefer cells with more wall around them, so the membrane spans the corridor.
        frontier.sort((a, b) => countOpenWithin(a[0], a[1], 1) - countOpenWithin(b[0], b[1], 1));
        const [x, y] = frontier.shift();
        chosen.push({ x, y, kind: this.cfg.wallHard ? 'hardwall' : 'wall', hp: this.cfg.wallHp });
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx;
          const ny = y + dy;
          const j = ny * W + nx;
          if (seen.has(j) || at(nx, ny) !== CELL.OPEN || zone[j] !== ZONE.NONE) continue;
          seen.add(j);
          frontier.push([nx, ny]);
        }
      }
      return { cells: chosen };
    }

    // Turret: a wall cell next to open ground, overlooking as much open ground as possible
    // (an open cell if the sector has been dug flat).
    let best = null;
    let bestScore = -1;
    for (let y = inner.y; y < inner.y + inner.h; y++) {
      for (let x = inner.x; x < inner.x + inner.w; x++) {
        const t = at(x, y);
        if ((t !== CELL.SOFT && t !== CELL.HARD) || zone[y * W + x] !== ZONE.NONE || !insideSector(x, y)) continue;
        if (at(x - 1, y) !== CELL.OPEN && at(x + 1, y) !== CELL.OPEN && at(x, y - 1) !== CELL.OPEN && at(x, y + 1) !== CELL.OPEN) continue;
        const score = countOpenWithin(x, y, 3) + this.rand() * 0.5;
        if (score > bestScore) { bestScore = score; best = [x, y]; }
      }
    }
    if (!best) {
      // Swarms dig whole regions flat; then the turret sprouts on open ground instead.
      for (let y = inner.y; y < inner.y + inner.h; y++) {
        for (let x = inner.x; x < inner.x + inner.w; x++) {
          if (at(x, y) !== CELL.OPEN || zone[y * W + x] !== ZONE.NONE) continue;
          const score = countOpenWithin(x, y, 3) + this.rand() * 0.5;
          if (score > bestScore) { bestScore = score; best = [x, y]; }
        }
      }
    }
    if (!best) return null;
    const type = order.action === 'sentinel' ? TURRET_TYPE.SENTINEL : TURRET_TYPE.PULSE;
    const range = type === TURRET_TYPE.SENTINEL ? this.tcfg.sentinel.range : this.tcfg.pulse.range;
    const slot = this.slots.indexOf(null);
    if (slot < 0) return null;
    return { cells: [{ x: best[0], y: best[1], kind: 'turret', hp: this.mcfg.hp.turret }], turret: { x: best[0], y: best[1], type, range, owner: 'architect' }, slot };
  }

  /** Reserve budget and slot for a resolved order. Returns the structure (alive once applied). */
  commit(order, site) {
    this.budget -= order.cost;
    const W = this.maze.width;
    if (order.action === 'upgrade') {
      const st = order.target;
      st.level++;
      st.range = site.turret.range;
      this.computeCoverage(st);
      return st;
    }
    const c0 = site.cells[0];
    return this.addStructure({
      owner: 'architect',
      action: order.action,
      x: c0.x,
      y: c0.y,
      cells: site.cells.map((c) => c.y * W + c.x),
      slot: site.turret ? site.slot : null,
      range: site.turret ? site.turret.range : 0,
      type: site.turret ? site.turret.type : null,
      features: order.x,
      cost: order.cost,
      emergency: !!order.emergency,
    });
  }

  /** Mark a committed build as real (its telegraph ran out and the GPU edit was applied). */
  land(st) {
    st.landed = true;
    st.landedCycle = this.cycle;
    st.landedTime = this.time;
  }

  /**
   * Membranes past their lifetime: marked dead and returned, so the GPU side can crumble their
   * cells. The learner already got its samples from them (lifetime > samplesPerBuild cycles).
   */
  expire() {
    const out = [];
    for (const st of this.structures) {
      if (!st.alive || !st.landed || st.slot != null || st.owner !== 'architect') continue;
      const life = st.emergency ? this.cfg.alarm.wallLifetime : this.cfg.wallLifetime;
      if (life > 0 && this.time - st.landedTime >= life) {
        st.alive = false;
        out.push(st);
      }
    }
    return out;
  }

  /**
   * When upkeep has driven the budget below zero, the weakest turrets (lowest kill rate, oldest
   * first on ties) wither. Returns them, marked dead; the GPU side crumbles their cells.
   */
  starve() {
    const dir = this.cfg.director;
    if (dir && dir.enabled && this.gap != null && this.gap < -dir.retreatGap) {
      // Behind the pace line: withdraw the weakest turrets so the swarm can push again.
      const mine = this.structures.filter((st) => st.alive && st.landed && st.owner === 'architect' && st.slot != null);
      mine.sort((a, b) => a.rate - b.rate || a.born - b.born);
      const out = mine.slice(0, Math.ceil(mine.length * dir.retreatShare));
      for (const st of out) {
        st.alive = false;
        st.withered = true;
        if (this.slots[st.slot] === st) this.slots[st.slot] = null;
      }
      this.budget = Math.max(0, this.budget);
      return out;
    }
    if (this.budget >= 0) return [];
    const mine = this.structures.filter((st) => st.alive && st.landed && st.owner === 'architect' && st.slot != null);
    if (!mine.length) {
      this.budget = 0;
      return [];
    }
    mine.sort((a, b) => a.rate - b.rate || a.born - b.born);
    const k = Math.min(mine.length, Math.max(1, Math.ceil(mine.length * this.cfg.witherShare)), Math.ceil(-this.budget / this.cfg.cost.sentinel));
    const out = mine.slice(0, k);
    for (const st of out) {
      st.alive = false;
      st.withered = true;
      if (this.slots[st.slot] === st) this.slots[st.slot] = null;
    }
    this.budget = 0;
    return out;
  }

  /** Cells whose type the GPU should report next cycle (membrane cells). */
  probeCells() {
    const out = [];
    for (const st of this.structures) if (st.alive && st.landed && st.slot == null) out.push(...st.cells);
    return out;
  }

  /** What the Architect has learned, for persistence between runs (meta progression). */
  toJSON() {
    return { version: 1, models: Object.fromEntries(ACTIONS.map((a) => [a, this.models[a].toJSON()])) };
  }

  load(data) {
    if (!data || data.version !== 1) return;
    for (const a of ACTIONS) this.models[a].load(data.models[a]);
  }
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function rectDistance(x, y, r) {
  const dx = Math.max(r.x0 - x, 0, x - r.x1);
  const dy = Math.max(r.y0 - y, 0, y - r.y1);
  return Math.hypot(dx, dy);
}
