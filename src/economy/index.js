// Wires the economy, the safe zone, income harvesting and the HUD into the game.
// main.js calls installEconomy(...) once, then eco.update() after stepping the sim each frame
// and eco.render() after drawing the maze view.
//
// Boundaries with other modules (agreed between threads):
// - The run clock and run flow belong to the run controller (window.DNTD.run, src/run/). The HUD
//   reads run.timeLeft / run.state; without a run controller it shows a fallback countdown.
// - Meta progression (window.DNTD.meta, src/meta/) hands bonuses in through run 'start' and stores
//   the safe zone blueprint via meta.saveLayout / meta.loadLayout.
// - The maze view (src/render/) draws the maze; the safe zone draws itself afterwards with the
//   same camera.

import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { Economy, GENERATOR_TYPES } from './economy.js';
import { Harvester } from './harvest.js';
import { SafeZone } from './safeZone.js';
import { applyTraits } from './traits.js';
import { Hud } from '../ui/hud.js';
import { isTouch, touchHold, TAP_SLOP } from '../ui/touch.js';

/**
 * @param {object} o
 * @param {THREE.WebGLRenderer} o.renderer
 * @param {import('../sim/simulation.js').Simulation} o.sim
 * @param {HTMLCanvasElement} o.canvas
 * @param {() => THREE.Camera} o.getCamera  camera the maze view renders with
 */
export function installEconomy({ renderer, sim, canvas, getCamera }) {
  const economy = new Economy();
  const safeZone = new SafeZone(economy);
  const getRun = () => (window.DNTD && window.DNTD.run) || null;
  const getMeta = () => (window.DNTD && window.DNTD.meta) || null;
  const incomeOn = () => {
    const run = getRun();
    return !run || !run.state || run.state === 'running';
  };

  const hud = new Hud({
    economy,
    getRun,
    getMaze: () => (sim.maze ? sim.maze.n : 1),
    unitRoom: () => sim.capacity - sim.activeUnits,
    unitCount: () => sim.activeUnits,
    onSendUnits: () => {
      const n = economy.buyUnits(sim.capacity - sim.activeUnits);
      if (n) sim.setActiveUnits(sim.activeUnits + n);
    },
    onTrait: (key) => {
      if (economy.buyTrait(key)) applyTraits(sim, economy.traits);
    },
  });

  // ---- world <-> screen ------------------------------------------------------------------------
  const v = new THREE.Vector3();
  function worldToScreen(x, y) {
    const r = canvas.getBoundingClientRect();
    v.set(x, y, 0).project(getCamera());
    return { x: r.left + (v.x * 0.5 + 0.5) * r.width, y: r.top + (1 - (v.y * 0.5 + 0.5)) * r.height };
  }
  function screenToWorld(cx, cy) {
    const r = canvas.getBoundingClientRect();
    v.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1, 0).unproject(getCamera());
    return { x: v.x, y: v.y };
  }

  // ---- income ----------------------------------------------------------------------------------
  const harvester = new Harvester(renderer, sim, (e) => {
    if (e.source === 'digging') economy.stats.wallsDug += e.cells || 0;
    if (!incomeOn()) return;
    if (e.source === 'turret') economy.stats.turretsKilled++;
    economy.earn(e.source, e.amount, e);
  });

  economy.on('earn', (e) => {
    const run = getRun();
    if (run) (run.stats ||= {}).energyEarned = economy.totalEarned;
    const to = hud.energyTarget();
    if (e.source === 'generator') {
      const p = safeZone.plotCenter(e.cell);
      if (p) hud.fx.fly(worldToScreen(p.x, p.y), to, '#eef0f3', () => hud.bumpEnergy());
    } else if (e.source === 'turret') {
      const at = worldToScreen(e.x, e.y);
      hud.fx.ring(at, '#ff6d60');
      for (let i = 0; i < 5; i++) hud.fx.fly(at, to, i ? '#eef0f3' : '#ff6d60', () => hud.bumpEnergy());
    } else if (e.source === 'clear' && sim.maze) {
      const ex = sim.maze.exit;
      const at = worldToScreen((ex.x0 + ex.x1) / 2, (ex.y0 + ex.y1) / 2);
      for (let i = 0; i < 8; i++) hud.fx.fly(at, to, i % 2 ? '#7ea6ff' : '#eef0f3', () => hud.bumpEnergy());
    } else {
      hud.bumpEnergy();
    }
  });

  let mazeStartTick = sim.tick;
  let epoch = sim.mazeEpoch;
  sim.on('win', (e) => {
    if (!incomeOn()) return;
    const seconds = (e.tick - mazeStartTick) / CONFIG.ticksPerSecond;
    economy.earn('clear', economy.clearReward(e.maze, seconds), { maze: e.maze, seconds });
  });

  // ---- run controller and meta hooks (attached lazily: they may install after us) -------------
  let runHooked = null;
  let metaLoaded = false;
  // The run loop has already reset the population and set the starting unit count
  // (with the meta startingUnitsMult) before it emits 'start'.
  function startRun(bonuses = {}) {
    economy.resetRun(bonuses);
    applyTraits(sim, economy.traits);
    closePicker();
  }
  function hookExternals() {
    const run = getRun();
    if (run && run !== runHooked && typeof run.on === 'function') {
      runHooked = run;
      run.on('start', (e) => {
        const meta = getMeta();
        startRun((e && e.bonuses) || (meta && meta.bonuses ? meta.bonuses() : {}));
      });
    }
    const meta = getMeta();
    if (meta && !metaLoaded) {
      metaLoaded = true;
      if (typeof meta.loadLayout === 'function') economy.setLayout(meta.loadLayout());
    }
  }
  economy.on('layout', (layout) => {
    const meta = getMeta();
    if (meta && typeof meta.saveLayout === 'function') meta.saveLayout(layout);
  });

  // ---- safe zone input -------------------------------------------------------------------------
  let down = null;
  let picker = null;
  function closePicker() {
    if (picker) picker.remove();
    picker = null;
  }
  function plotTip(cell) {
    const g = economy.cells[cell];
    if (g) {
      const d = economy.generatorDef(g.type);
      const cost = economy.upgradeCost(cell);
      const now = d.incomePerLevel * g.level * economy.incomeMult;
      const next = cost == null ? '' : ` <span class="num">&rarr; +${(now + d.incomePerLevel * economy.incomeMult).toFixed(0)}/s</span>`;
      return `<b>${d.name}</b> ${g.level}/${d.maxLevel}<br>+${now.toFixed(0)} energy/s${next}<br>${cost == null ? 'Fully upgraded.' : `Upgrade: <span class="num">${cost}</span>`}`;
    }
    const a = economy.cellAction(cell);
    if (a.action === 'full') return `<b>Empty plot</b><br>All ${economy.plotLimit} generator slots are in use.`;
    const d = economy.generatorDef('basic');
    return `<b>${d.name}</b><br>+${(d.incomePerLevel * economy.incomeMult).toFixed(0)} energy/s<br>Build: <span class="num">${a.cost}</span>`;
  }
  function act(cell, cx, cy) {
    if (economy.cells[cell]) {
      economy.upgrade(cell);
      return;
    }
    const types = GENERATOR_TYPES.filter((t) => economy.unlocked.has(t));
    if (types.length <= 1) {
      economy.build(cell, 'basic');
      return;
    }
    // More than one type unlocked: a tiny picker of type icons above the plot.
    closePicker();
    picker = document.createElement('div');
    picker.className = 'dn-picker';
    const p = safeZone.plotCenter(cell);
    const s = worldToScreen(p.x, p.y);
    picker.style.left = s.x + 'px';
    picker.style.top = s.y - 24 + 'px';
    for (const t of types) {
      const d = economy.generatorDef(t);
      const cost = economy.buildCost(t);
      const b = document.createElement('button');
      b.className = 'dn-btn' + (economy.canAfford(cost) ? ' ready' : ' poor');
      const shape = t === 'tier2' ? '<circle cx="12" cy="12" r="7" fill="currentColor" stroke="none"/>' : t === 'tier3' ? '<path d="M12 4l8 8-8 8-8-8z" fill="currentColor" stroke="none"/>' : '<rect x="5" y="5" width="14" height="14" rx="3.5" fill="currentColor" stroke="none"/>';
      b.innerHTML = `<div class="disc"><svg viewBox="0 0 24 24" width="22" height="22">${shape}</svg></div><div class="cost"><span>${cost}</span></div>`;
      b._tip = () => `<b>${d.name}</b><br>+${(d.incomePerLevel * economy.incomeMult).toFixed(0)} energy/s per level<br>Build: <span class="num">${cost}</span>`;
      b.addEventListener('pointermove', (e) => !isTouch(e) && hud.tip.show(b._tip(), e.clientX, e.clientY, b));
      b.addEventListener('pointerleave', () => hud.tip.hide(b));
      b.addEventListener('click', () => {
        if (economy.build(cell, t)) {
          hud.tip.hide();
          closePicker();
        }
      });
      picker.appendChild(b);
    }
    document.body.appendChild(picker);
  }
  /**
   * Plot under a screen point. Fingers are blunt and plots can be only ~20 px on a phone, so a
   * touch also takes the nearest plot within about a fingertip (24 px).
   */
  function pickAt(cx, cy, touch) {
    const w = screenToWorld(cx, cy);
    const cell = safeZone.pick(w.x, w.y);
    if (cell >= 0 || !touch || !safeZone.geo) return cell;
    const cam = getCamera();
    const r = canvas.getBoundingClientRect();
    const cpp = cam.right !== undefined ? (cam.right - cam.left) / Math.max(1, r.width) : 1;
    let best = -1;
    let bestD = 24 * cpp;
    safeZone.geo.plots.forEach((p, i) => {
      const d = Math.hypot(w.x - p.x, w.y - p.y) - p.size * 0.5;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }
  canvas.addEventListener('pointerdown', (e) => {
    down = { x: e.clientX, y: e.clientY, id: e.pointerId };
    closePicker();
  });
  canvas.addEventListener('pointerup', (e) => {
    const touch = isTouch(e);
    if (!down || down.id !== e.pointerId || Math.hypot(e.clientX - down.x, e.clientY - down.y) > (touch ? TAP_SLOP : 5)) return;
    down = null;
    if (touchHold.notATap(e)) return; // ended a press-and-hold (tooltip) or a pinch
    const cell = pickAt(e.clientX, e.clientY, touch);
    if (cell >= 0) {
      act(cell, e.clientX, e.clientY);
      // Desktop keeps the hover tip current after a click; touch shows tips only while holding.
      if (economy.cells[cell] && !touch) hud.tip.show(plotTip(cell), e.clientX, e.clientY, canvas);
      if (touch) flashPlot(cell);
    }
  });
  // A tapped plot lights up briefly, the touch stand-in for the hover highlight.
  let flashTimer = null;
  function flashPlot(cell) {
    safeZone.setHover(cell);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => safeZone.hoverCell === cell && safeZone.setHover(-1), 220);
  }
  canvas._tip = () => (safeZone.hoverCell >= 0 ? plotTip(safeZone.hoverCell) : '');
  canvas.addEventListener('pointermove', (e) => {
    if (isTouch(e)) return; // no hover on touch: press and hold a plot instead
    hud.tipX = e.clientX;
    hud.tipY = e.clientY;
    const cell = pickAt(e.clientX, e.clientY, false);
    safeZone.setHover(cell);
    canvas.style.cursor = cell >= 0 ? 'pointer' : '';
    if (cell >= 0) hud.tip.show(plotTip(cell), e.clientX, e.clientY, canvas);
    else hud.tip.hide(canvas);
  });
  canvas.addEventListener('pointerleave', (e) => {
    if (isTouch(e)) return;
    safeZone.setHover(-1);
    hud.tip.hide(canvas);
  });
  let heldPlot = false;
  // Press and hold a plot: highlight it and show its tip until the finger lifts.
  touchHold.register(
    (target, x, y) => {
      if (target !== canvas) return false;
      const cell = pickAt(x, y, true);
      if (cell < 0) return false;
      safeZone.setHover(cell);
      heldPlot = true;
      hud.tipX = x;
      hud.tipY = y;
      hud.tip.show(plotTip(cell), x, y, canvas, true);
      return true;
    },
    () => {
      if (heldPlot) safeZone.setHover(-1);
      heldPlot = false;
    }
  );

  // ---- per frame -------------------------------------------------------------------------------
  let lastTick = sim.tick;
  let lastNow = performance.now();
  let hudTimer = 0;
  applyTraits(sim, economy.traits);

  function update(now = performance.now()) {
    hookExternals();
    if (sim.mazeEpoch !== epoch) {
      epoch = sim.mazeEpoch;
      mazeStartTick = sim.tick;
    }
    if (sim.maze) economy.mazeNumber = sim.maze.n;
    const ticks = sim.tick - lastTick;
    lastTick = sim.tick;
    const simDt = ticks / CONFIG.ticksPerSecond;
    economy.advance(simDt, { income: incomeOn() });
    harvester.update();
    if (sim.maze) safeZone.update(sim.maze, now);
    hudTimer += simDt;
    const realDt = (now - lastNow) / 1000;
    lastNow = now;
    if (hudTimer >= 0.1 || realDt > 0.1) {
      hud.refresh(false, hudTimer);
      hudTimer = 0;
    }
  }

  function render(now = performance.now()) {
    if (sim.maze) safeZone.render(renderer, getCamera());
    hud.fx.render(now);
  }

  /** World bounds of maze + safe zone, for camera fitting. */
  function bounds(maze = sim.maze) {
    const z = safeZone.layout(maze).zone;
    return { x0: Math.min(0, z.x0), y0: Math.min(0, z.y0), x1: maze.width, y1: Math.max(maze.height, z.y1) };
  }

  /** Screen position of a plot (used by tools/economy-check.mjs). */
  function debugPlotScreen(cell) {
    const p = safeZone.plotCenter(cell);
    return p && worldToScreen(p.x, p.y);
  }

  return { economy, safeZone, harvester, hud, update, render, bounds, startRun, debugPlotScreen, applyTraits: () => applyTraits(sim, economy.traits) };
}

/** Fit a CameraControls-like object to bounds; uses controls.fitBounds when it exists. */
export function fitControls(controls, b, canvas, margin = 1.08) {
  if (typeof controls.fitBounds === 'function') return controls.fitBounds(b.x0, b.y0, b.x1, b.y1);
  const r = canvas.getBoundingClientRect();
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  controls.center.set((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
  controls.cellsPerPixel = Math.max((w * margin) / r.width, (h * margin) / (r.height * 0.8));
}
