// The GPU simulation core. Owns all simulation textures and runs one fixed tick per step().
// Rendering is not done here: views read the textures exposed by `textures` (see docs/ARCHITECTURE.md).

import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { PingPong, createTarget, dataTexture, FullscreenPass, ScatterPass, clearTarget } from './gpu.js';
import { COPY_FRAG, EDIT_FRAG, MAX_CELL_EDITS, WORLD_FRAG, TURRET_FRAG, FIELDS_FRAG, UNITS_FRAG, DEPOSIT_VERT, FITNESS_VERT, SCATTER_FRAG, DAMAGE_VERT, DAMAGE_FRAG } from './shaders.js';
import { GENOME_TEXELS } from './evolution.js';

export class Simulation {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {object} opts
   * @param {number} opts.unitSide side of the square unit texture (capacity = side^2)
   * @param {import('./evolution.js').Evolution} opts.evolution
   * @param {object} opts.caps result of checkCapabilities()
   */
  constructor(renderer, { unitSide, evolution, caps, seed = 1 }) {
    this.renderer = renderer;
    this.evolution = evolution;
    this.caps = caps;
    this.seed = seed;
    this.unitSide = unitSide;
    this.capacity = unitSide * unitSide;
    this.activeUnits = Math.min(CONFIG.startingUnits, this.capacity);
    this.tick = 0;
    this.mazeEpoch = 0;
    this.maze = null;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.listeners = { win: [], breed: [], tick: [], maze: [] };
    this.busy = { breed: false, win: false };
    this.lastBreedTick = 0;
    this.won = false;
    const L = evolution.L;
    const T = CONFIG.turrets.maxTurrets;
    this.turretTexW = CONFIG.turrets.texWidth;
    this.turretTexH = Math.ceil(T / this.turretTexW);

    // Unit state: two MRT ping-pong targets (A and B outputs).
    this.units = new PingPong(unitSide, unitSide, { count: 2 });

    // Lineage data from the CPU.
    this.genomeTex = dataTexture(evolution.genomeData, GENOME_TEXELS, L);
    this.cdfTex = dataTexture(evolution.cdfData, L, 1);

    // Fitness gathered per breeding round. Sums need float blending for precision; without
    // EXT_float_blend we fall back to half floats (less precise at high unit counts).
    const fitType = caps.floatBlend ? THREE.FloatType : THREE.HalfFloatType;
    this.fitnessSum = createTarget(L, 1, { type: fitType });
    this.fitnessMax = createTarget(L, 1, { type: fitType });
    if (!caps.floatBlend) {
      this.fitnessReadSum = createTarget(L, 1);
      this.fitnessReadMax = createTarget(L, 1);
    }
    this.sumBuf = new Float32Array(L * 4);
    this.maxBuf = new Float32Array(L * 4);
    this.winBuf = new Float32Array(L * 4);

    this.turretState = new PingPong(this.turretTexW, this.turretTexH);

    // Passes.
    this.copyPass = new FullscreenPass(COPY_FRAG, { uSrc: { value: null } });
    const s = CONFIG.turrets.sentinel;
    const p = CONFIG.turrets.pulse;
    const sentinel = new THREE.Vector4(s.range, s.period, s.blastRadius, s.damage);
    const pulse = new THREE.Vector4(p.range, p.period, p.speed, p.width);
    const dt = 1 / CONFIG.ticksPerSecond;
    const size = new THREE.Vector2(1, 1);
    this.sizeUniform = size;

    this.editPass = new FullscreenPass(EDIT_FRAG, {
      uWorld: { value: null },
      uDeposit: { value: null },
      uInfo: { value: null },
      uEdits: { value: Array.from({ length: MAX_CELL_EDITS }, () => new THREE.Vector4()) },
      uEditCount: { value: 0 },
    });
    const rg = CONFIG.regrowth;
    this.worldPass = new FullscreenPass(WORLD_FRAG, {
      uWorld: { value: null },
      uDeposit: { value: null },
      uFields: { value: null },
      uInfo: { value: null },
      uSize: { value: size },
      uHardFactor: { value: CONFIG.units.hardDigFactor },
      uRegrow: { value: new THREE.Vector4(rg.enabled ? rg.chance : 0, rg.minWalls, rg.quietPheromone, CONFIG.maze.hp.soft) },
      uEvent: { value: new THREE.Vector4() },
      uEventChance: { value: 0 },
      uTick: { value: 0 },
      uSeed: { value: seed >>> 0 },
    });
    this.turretPass = new FullscreenPass(TURRET_FRAG, {
      uTurretState: { value: null },
      uTurretDefs: { value: null },
      uWorld: { value: null },
      uDeposit: { value: null },
      uTurretCount: { value: 0 },
      uTexW: { value: this.turretTexW },
      uSize: { value: size },
      uDt: { value: dt },
      uSentinel: { value: sentinel },
      uPulse: { value: pulse },
    });
    // Turret damage, scattered per turret into a maze-sized texture each tick.
    const pointRange = renderer.getContext().getParameter(renderer.getContext().ALIASED_POINT_SIZE_RANGE);
    this.damagePass = new ScatterPass(DAMAGE_VERT, DAMAGE_FRAG, {
      uTurretState: { value: null },
      uTurretDefs: { value: null },
      uTexW: { value: this.turretTexW },
      uSize: { value: size },
      uDt: { value: dt },
      uSentinel: { value: sentinel },
      uPulse: { value: pulse },
      uPulseDamage: { value: p.damage },
      uMaxPoint: { value: pointRange ? pointRange[1] : 64 },
    }, T, 'add');
    this.damagePass.geometry.setDrawRange(0, 0);
    const f = CONFIG.fields;
    this.fieldsInfo = { scentRange: f.exitScentRange, scentK: -1 / Math.log(f.exitScentDecay) };
    this.fieldsPass = new FullscreenPass(FIELDS_FRAG, {
      uFields: { value: null },
      uWorld: { value: null },
      uDeposit: { value: null },
      uInfo: { value: null },
      uDamage: { value: null },
      uSize: { value: size },
      uScentDecay: { value: f.exitScentDecay },
      uEvaporation: { value: f.pheromoneEvaporation },
      uDiffusion: { value: f.pheromoneDiffusion },
      uThreatDecay: { value: f.threatDecay },
      uPurge: { value: new THREE.Vector4() },
      uPurgeChance: { value: 0 },
      uTick: { value: 0 },
      uSeed: { value: seed >>> 0 },
    });
    const u = CONFIG.units;
    this.unitsPass = new FullscreenPass(UNITS_FRAG, {
      uUnitsA: { value: null },
      uUnitsB: { value: null },
      uWorld: { value: null },
      uFields: { value: null },
      uInfo: { value: null },
      uGenome: { value: this.genomeTex },
      uCdf: { value: this.cdfTex },
      uSize: { value: size },
      uUnitSide: { value: unitSide },
      uActive: { value: this.activeUnits },
      uLineages: { value: L },
      uTick: { value: 0 },
      uSeed: { value: seed >>> 0 },
      uSpawn: { value: new THREE.Vector4() },
      uSpeed: { value: u.speed },
      uLook: { value: u.lookDistance },
      uMaxEnergy: { value: u.maxEnergy },
      uMoveCost: { value: u.moveCost },
      uDigCost: { value: u.digCost },
      uMaxHp: { value: u.maxHp },
      uScentK: { value: -1 / Math.log(f.exitScentDecay) },
      uScentRange: { value: f.exitScentRange },
    });
    this.depositPass = new ScatterPass(DEPOSIT_VERT, SCATTER_FRAG, {
      uUnitsA: { value: null },
      uUnitsB: { value: null },
      uGenome: { value: this.genomeTex },
      uInfo: { value: null },
      uSize: { value: size },
      uUnitSide: { value: unitSide },
      uMode: { value: 0 },
      uLook: { value: u.lookDistance },
      uLay: { value: u.layAmount },
      uDig: { value: u.digStrength },
    }, this.capacity, 'add');
    this.fitnessSumPass = new ScatterPass(FITNESS_VERT, SCATTER_FRAG, {
      uUnitsB: { value: null },
      uUnitSide: { value: unitSide },
      uLineages: { value: L },
    }, this.capacity, 'add');
    this.fitnessMaxPass = new ScatterPass(FITNESS_VERT, SCATTER_FRAG, this.fitnessSumPass.uniforms, this.capacity, 'max');
    this.setActiveUnits(this.activeUnits);
  }

  on(event, fn) {
    this.listeners[event].push(fn);
  }
  emit(event, data) {
    for (const fn of this.listeners[event]) fn(data);
  }

  /** Textures a view may read. Their contents change every tick; the objects change on swaps. */
  get textures() {
    return {
      world: this.world.read.texture,
      fields: this.fields.read.texture,
      info: this.infoTex,
      deposit: this.deposit.texture,
      unitsA: this.units.read.textures[0],
      unitsB: this.units.read.textures[1],
      turretDefs: this.turretDefsTex, // turretTexW x turretTexH; slot i at (i % W, i / W)
      turretState: this.turretState.read.texture,
      genome: this.genomeTex,
    };
  }

  setActiveUnits(n) {
    this.activeUnits = Math.max(0, Math.min(this.capacity, Math.floor(n)));
    this.unitsPass.uniforms.uActive.value = this.activeUnits;
    for (const pass of [this.depositPass, this.fitnessSumPass, this.fitnessMaxPass]) {
      pass.geometry.setDrawRange(0, this.activeUnits);
    }
  }

  /** Upload a maze from generateMaze(). Resets units; keeps the evolved population. */
  loadMaze(maze) {
    const { width: W, height: H } = maze;
    const N = W * H;
    this.maze = maze;
    this.mazeEpoch++;
    this.won = false;
    if (this.world) {
      this.world.dispose();
      this.fields.dispose();
      this.deposit.dispose();
      this.damage.dispose();
      this.infoTex.dispose();
      this.turretDefsTex.dispose();
    }
    this.world = new PingPong(W, H);
    this.fields = new PingPong(W, H);
    this.deposit = createTarget(W, H, { type: THREE.HalfFloatType });
    this.damage = createTarget(W, H, { type: THREE.HalfFloatType });
    this.sizeUniform.set(W, H);

    const worldData = new Float32Array(N * 4);
    const fieldData = new Float32Array(N * 4);
    const infoData = new Float32Array(N * 4);
    const rw = CONFIG.economy.rewards;
    const wallReward = { 1: rw.soft, 2: rw.hard }; // turrets pay a separate bounty
    for (let i = 0; i < N; i++) {
      worldData[i * 4] = maze.cells[i];
      worldData[i * 4 + 1] = maze.hp[i];
      fieldData[i * 4 + 2] = maze.scent[i];
      infoData[i * 4] = maze.progress[i];
      infoData[i * 4 + 1] = maze.zone[i];
      infoData[i * 4 + 2] = wallReward[maze.cells[i]] || 0; // energy earned when this cell is dug out
    }
    const worldInit = dataTexture(worldData, W, H);
    const fieldInit = dataTexture(fieldData, W, H);
    this.infoTex = dataTexture(infoData, W, H);

    const T = CONFIG.turrets.maxTurrets;
    const defs = new Float32Array(T * 4);
    const state = new Float32Array(T * 4);
    maze.turrets.forEach((t, i) => {
      defs.set([t.x, t.y, t.type, t.range], i * 4);
      const period = t.type === 0 ? CONFIG.turrets.sentinel.period : CONFIG.turrets.pulse.period;
      state.set([1, ((i * 0.618) % 1) * period, t.x + 0.5, t.y + 0.5], i * 4);
    });
    this.turretDefsData = defs;
    this.turretOwner = new Uint8Array(T); // 1 = grown by the Architect (smaller bounty)
    this.turretDefsTex = dataTexture(defs, this.turretTexW, this.turretTexH);
    const stateInit = dataTexture(state, this.turretTexW, this.turretTexH);
    this.setTurretCount(maze.turrets.length);

    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    this.copy(worldInit, this.world.read);
    this.copy(worldInit, this.world.write);
    this.copy(fieldInit, this.fields.read);
    this.copy(fieldInit, this.fields.write);
    this.copy(stateInit, this.turretState.read);
    this.copy(stateInit, this.turretState.write);
    clearTarget(r, this.deposit);
    clearTarget(r, this.damage);
    for (const t of [this.units.read, this.units.write, this.fitnessSum, this.fitnessMax]) clearTarget(r, t);
    r.autoClear = prevAutoClear;
    r.setRenderTarget(prevTarget);
    worldInit.dispose();
    fieldInit.dispose();
    stateInit.dispose();

    const sp = maze.spawn;
    this.unitsPass.uniforms.uSpawn.value.set(sp.x0, sp.y0, sp.x1, sp.y1);
    this.lastBreedTick = this.tick;
    this.emit('maze', maze);
  }

  /**
   * Change cells of the live world (see EDIT_FRAG for the rules each edit must pass on the GPU).
   * @param {{x:number, y:number, kind:'wall'|'hardwall'|'turret'|'repair'|'crumble', hp:number}[]} edits
   */
  applyCellEdits(edits) {
    if (!edits.length || !this.maze) return;
    const KIND = { wall: 1, hardwall: 2, turret: 4, repair: 5, crumble: 6 };
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    const pu = this.editPass.uniforms;
    for (let start = 0; start < edits.length; start += MAX_CELL_EDITS) {
      const chunk = edits.slice(start, start + MAX_CELL_EDITS);
      chunk.forEach((e, i) => pu.uEdits.value[i].set(e.x, e.y, KIND[e.kind], e.hp));
      pu.uEditCount.value = chunk.length;
      pu.uWorld.value = this.world.read.texture;
      pu.uDeposit.value = this.deposit.texture;
      pu.uInfo.value = this.infoTex;
      this.editPass.render(r, this.camera, this.world.write);
      this.world.swap();
    }
    r.autoClear = prevAutoClear;
    r.setRenderTarget(prevTarget);
  }

  /**
   * Define (or redefine) a turret slot. The turret is alive while its cell is a turret cell,
   * so call applyCellEdits with a 'turret' edit for the same cell.
   */
  setTurret(slot, { x, y, type, range, owner }) {
    if (slot < 0 || slot >= CONFIG.turrets.maxTurrets) return;
    this.turretOwner[slot] = owner === 'architect' ? 1 : 0;
    this.turretDefsData.set([x, y, type, range], slot * 4);
    this.turretDefsTex.needsUpdate = true;
    if (slot >= this.turretCount) this.setTurretCount(slot + 1);
  }

  setTurretCount(n) {
    this.turretCount = n;
    this.turretPass.uniforms.uTurretCount.value = n;
    this.damagePass.geometry.setDrawRange(0, n);
  }

  /**
   * A maze event for the next ticks (src/enemy/events.js): kind 'quake' crumbles tissue,
   * 'bloom' grows it, inside a circle. Pass null to end it.
   */
  setEvent(ev) {
    const u = this.worldPass.uniforms;
    if (!ev) {
      u.uEvent.value.set(0, 0, 0, 0);
      u.uEventChance.value = 0;
      return;
    }
    u.uEvent.value.set(ev.x, ev.y, ev.radius, ev.kind === 'quake' ? 1 : 2);
    u.uEventChance.value = ev.chance;
  }

  /**
   * The Architect's purge wave for this tick: units on cells between radius r0 and r1 around
   * (x, y) die with the given chance per cell. Pass null to stop.
   */
  setPurge(w) {
    const u = this.fieldsPass.uniforms;
    if (!w) {
      u.uPurge.value.set(0, 0, 0, 0);
      u.uPurgeChance.value = 0;
      return;
    }
    u.uPurge.value.set(w.x, w.y, w.r0, w.r1);
    u.uPurgeChance.value = w.chance;
  }

  copy(srcTexture, target) {
    this.copyPass.uniforms.uSrc.value = srcTexture;
    this.copyPass.render(this.renderer, this.camera, target);
  }

  /** Advance the simulation by one fixed tick. */
  step() {
    if (!this.maze) return;
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;

    // 1. Turrets choose targets (reads last tick's unit density).
    let pu = this.turretPass.uniforms;
    pu.uTurretState.value = this.turretState.read.texture;
    pu.uTurretDefs.value = this.turretDefsTex;
    pu.uWorld.value = this.world.read.texture;
    pu.uDeposit.value = this.deposit.texture;
    this.turretPass.render(r, this.camera, this.turretState.write);
    this.turretState.swap();

    // 1b. Turret damage for this tick.
    clearTarget(r, this.damage);
    if (this.turretCount) {
      pu = this.damagePass.uniforms;
      pu.uTurretState.value = this.turretState.read.texture;
      pu.uTurretDefs.value = this.turretDefsTex;
      this.damagePass.render(r, this.camera, this.damage);
    }

    // 2. World: apply last tick's digging.
    pu = this.worldPass.uniforms;
    pu.uWorld.value = this.world.read.texture;
    pu.uDeposit.value = this.deposit.texture;
    pu.uFields.value = this.fields.read.texture;
    pu.uInfo.value = this.infoTex;
    pu.uTick.value = this.tick >>> 0;
    this.worldPass.render(r, this.camera, this.world.write);
    this.world.swap();

    // 3. Fields: pheromone, exit scent, threat, turret damage.
    pu = this.fieldsPass.uniforms;
    pu.uFields.value = this.fields.read.texture;
    pu.uWorld.value = this.world.read.texture;
    pu.uDeposit.value = this.deposit.texture;
    pu.uInfo.value = this.infoTex;
    pu.uDamage.value = this.damage.texture;
    pu.uTick.value = this.tick >>> 0;
    this.fieldsPass.render(r, this.camera, this.fields.write);
    this.fields.swap();

    // 4. Units: sense, decide, move or dig, die, respawn.
    pu = this.unitsPass.uniforms;
    pu.uUnitsA.value = this.units.read.textures[0];
    pu.uUnitsB.value = this.units.read.textures[1];
    pu.uWorld.value = this.world.read.texture;
    pu.uFields.value = this.fields.read.texture;
    pu.uInfo.value = this.infoTex;
    pu.uTick.value = this.tick >>> 0;
    this.unitsPass.render(r, this.camera, this.units.write);
    this.units.swap();

    // 5. Deposits for next tick: pheromone + unit count at own cell, dig damage at the target.
    clearTarget(r, this.deposit);
    pu = this.depositPass.uniforms;
    pu.uInfo.value = this.infoTex;
    pu.uUnitsA.value = this.units.read.textures[0];
    pu.uUnitsB.value = this.units.read.textures[1];
    pu.uMode.value = 0;
    this.depositPass.render(r, this.camera, this.deposit);
    pu.uMode.value = 1;
    this.depositPass.render(r, this.camera, this.deposit);

    // 6. Fitness: units that died this tick report to their lineage.
    this.fitnessSumPass.uniforms.uUnitsB.value = this.units.read.textures[1];
    this.fitnessSumPass.render(r, this.camera, this.fitnessSum);
    this.fitnessMaxPass.render(r, this.camera, this.fitnessMax);

    this.tick++;
    this.emit('tick', this.tick);

    // 7. Periodic CPU work: win check and breeding (both asynchronous readbacks).
    const tps = CONFIG.ticksPerSecond;
    if (this.tick - this.lastBreedTick >= CONFIG.evolution.breedInterval * tps) {
      this.lastBreedTick = this.tick;
      this.startBreeding();
    } else if (this.tick % CONFIG.winCheckInterval === 0) {
      this.startWinCheck();
    }

    r.autoClear = prevAutoClear;
    r.setRenderTarget(prevTarget);
  }

  readable(target, scratch) {
    if (!scratch) return target;
    this.copy(target.texture, scratch);
    return scratch;
  }

  startWinCheck() {
    if (this.busy.win || this.won) return;
    this.busy.win = true;
    const epoch = this.mazeEpoch;
    const L = this.evolution.L;
    const src = this.readable(this.fitnessMax, this.fitnessReadMax);
    this.renderer
      .readRenderTargetPixelsAsync(src, 0, 0, L, 1, this.winBuf)
      .then((buf) => {
        if (epoch === this.mazeEpoch) this.checkWin(buf);
      })
      .finally(() => (this.busy.win = false));
  }

  checkWin(maxes) {
    if (this.won) return;
    for (let i = 0; i < this.evolution.L; i++) {
      if (maxes[i * 4] >= 0.999) {
        this.won = true;
        this.emit('win', { lineage: i, tick: this.tick, maze: this.maze.n });
        return;
      }
    }
  }

  startBreeding() {
    if (this.busy.breed) return;
    this.busy.breed = true;
    const epoch = this.mazeEpoch;
    const L = this.evolution.L;
    const sumBuf = new Float32Array(L * 4);
    const maxBuf = new Float32Array(L * 4);
    const sumSrc = this.readable(this.fitnessSum, this.fitnessReadSum);
    const maxSrc = this.readable(this.fitnessMax, this.fitnessReadMax);
    const reads = Promise.all([
      this.renderer.readRenderTargetPixelsAsync(sumSrc, 0, 0, L, 1, sumBuf),
      this.renderer.readRenderTargetPixelsAsync(maxSrc, 0, 0, L, 1, maxBuf),
    ]);
    // Reads are queued before the clears, so they see this round's totals.
    clearTarget(this.renderer, this.fitnessSum);
    clearTarget(this.renderer, this.fitnessMax);
    reads
      .then(([sums, maxes]) => {
        if (epoch !== this.mazeEpoch) return;
        this.checkWin(maxes);
        const stats = this.evolution.breed(sums, maxes);
        this.genomeTex.needsUpdate = true;
        this.cdfTex.needsUpdate = true;
        stats.tick = this.tick;
        stats.maze = this.maze.n;
        this.emit('breed', stats);
      })
      .finally(() => (this.busy.breed = false));
  }

  dispose() {
    for (const x of [this.units, this.world, this.fields, this.turretState]) x && x.dispose();
    for (const x of [this.deposit, this.damage, this.fitnessSum, this.fitnessMax, this.fitnessReadSum, this.fitnessReadMax]) x && x.dispose();
    for (const x of [this.copyPass, this.editPass, this.worldPass, this.turretPass, this.fieldsPass, this.damagePass, this.unitsPass, this.depositPass, this.fitnessSumPass, this.fitnessMaxPass]) x.dispose();
    for (const x of [this.genomeTex, this.cdfTex, this.infoTex, this.turretDefsTex]) x && x.dispose();
  }
}
