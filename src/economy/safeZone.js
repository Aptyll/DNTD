// The safe zone: a square lab beside the maze's left edge, joined to the spawn gate by a short
// bridge, holding a grid of generator plots. Drawn as its own three.js scene in world (cell)
// coordinates, after the maze view, with the same camera.
//
// Look (Night palette, GDD art section): flat rounded shapes, near-white buildings that stack a
// visible layer per level, a soft offset shadow, no text. Empty plots are outlines that breathe
// when you can afford to build; a remembered blueprint (last run's layout) shows as a lighter
// outline.

import * as THREE from 'three';
import { CONFIG } from '../config.js';

const COLORS = {
  zone: 0x1c1f24,
  zoneEdge: 0x30353d,
  plot: 0x30353d,
  blueprint: 0x59606b,
  glow: 0xeef0f3,
  top: 0xeef0f3,
  side: 0x737a84,
  shadow: 0x08090b,
  pip: 0x101215,
};

function roundedRectShape(w, h, r) {
  const s = new THREE.Shape();
  const x = -w / 2;
  const y = -h / 2;
  r = Math.min(r, w / 2, h / 2);
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r);
  s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h);
  s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

/** Unit-size (1 x 1) silhouettes per generator type. */
function typeShape(type) {
  if (type === 'tier2') return roundedRectShape(1, 1, 0.5); // disc
  if (type === 'tier3') {
    const s = new THREE.Shape(); // rounded diamond
    s.moveTo(0, -0.56);
    s.lineTo(0.56, 0);
    s.lineTo(0, 0.56);
    s.lineTo(-0.56, 0);
    s.closePath();
    return s;
  }
  return roundedRectShape(1, 1, 0.22); // basic: rounded square
}

function ringGeometry(w, h, r, t) {
  const outer = roundedRectShape(w, h, r);
  const inner = roundedRectShape(w - 2 * t, h - 2 * t, Math.max(0, r - t));
  outer.holes.push(new THREE.Path(inner.getPoints(8).reverse()));
  return new THREE.ShapeGeometry(outer, 8);
}

const mat = (color, opacity = 1) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest: false, depthWrite: false });

export class SafeZone {
  constructor(economy) {
    this.economy = economy;
    this.scene = new THREE.Scene();
    this.group = new THREE.Group();
    this.scene.add(this.group);
    this.geoms = {
      unit: new THREE.ShapeGeometry(roundedRectShape(1, 1, 0.22), 8),
      types: Object.fromEntries(Object.keys(CONFIG.economy.generators).map((t) => [t, new THREE.ShapeGeometry(typeShape(t), 8)])),
    };
    this.hoverCell = -1;
    this.pulses = new Map(); // cell -> time of last payout
    this.dirty = true;
    this.layoutKey = '';
    economy.on('change', () => (this.dirty = true));
    economy.on('earn', (e) => {
      if (e.source === 'generator') this.pulses.set(e.cell, performance.now());
    });
  }

  /** Compute the zone rectangle and plot centres for the current maze. */
  layout(maze) {
    const c = CONFIG.economy;
    const H = maze.height;
    const S = Math.max(24, c.safeZoneFrac * H);
    const gap = Math.max(2, 0.035 * H);
    const yc = (maze.spawn.y0 + maze.spawn.y1) / 2;
    const zone = { x0: -gap - S, x1: -gap, y0: yc - S / 2, y1: yc + S / 2, size: S, gap };
    const n = c.grid;
    const pad = S * 0.12;
    const step = (S - 2 * pad) / n;
    const plotSize = step * 0.66;
    const plots = [];
    for (let row = 0; row < n; row++)
      for (let col = 0; col < n; col++) {
        // Cell 0 is top-left, reading order.
        plots.push({ x: zone.x0 + pad + step * (col + 0.5), y: zone.y1 - pad - step * (row + 0.5), size: plotSize });
      }
    const bridge = { x0: -gap - 0.5, x1: maze.spawn.x0, y0: maze.spawn.y0, y1: maze.spawn.y1 };
    this.geo = { zone, plots, bridge, mazeKey: `${maze.width}x${maze.height}:${yc}` };
    this.dirty = true;
    return this.geo;
  }

  /** World-space bounds of the zone (for camera fitting). */
  bounds() {
    return this.geo ? this.geo.zone : null;
  }

  plotCenter(cell) {
    const p = this.geo && this.geo.plots[cell];
    return p ? { x: p.x, y: p.y } : null;
  }

  /** Plot index under a world point, or -1. */
  pick(x, y) {
    if (!this.geo) return -1;
    const { plots } = this.geo;
    for (let i = 0; i < plots.length; i++) {
      const p = plots[i];
      const h = p.size * 0.62; // slightly generous hit box
      if (Math.abs(x - p.x) <= h && Math.abs(y - (p.y + p.size * 0.1)) <= h) return i;
    }
    return -1;
  }

  inside(x, y) {
    const z = this.geo && this.geo.zone;
    return !!z && x >= z.x0 && x <= z.x1 && y >= z.y0 && y <= z.y1;
  }

  setHover(cell) {
    if (cell !== this.hoverCell) {
      this.hoverCell = cell;
      this.dirty = true;
    }
  }

  rebuild() {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      child.traverse((o) => {
        if (o.material) o.material.dispose();
        if (o.geometry && !Object.values(this.geoms.types).includes(o.geometry) && o.geometry !== this.geoms.unit) o.geometry.dispose();
      });
    }
    const { zone, plots, bridge } = this.geo;
    const S = zone.size;
    const eco = this.economy;
    const add = (mesh, z = 0) => {
      mesh.renderOrder = z;
      this.group.add(mesh);
      return mesh;
    };

    // Zone floor, its edge, and the bridge into the spawn gate.
    const floor = add(new THREE.Mesh(new THREE.ShapeGeometry(roundedRectShape(S, S, S * 0.06), 8), mat(COLORS.zone)), 1);
    floor.position.set((zone.x0 + zone.x1) / 2, (zone.y0 + zone.y1) / 2, 0);
    const edge = add(new THREE.Mesh(ringGeometry(S, S, S * 0.06, Math.max(0.35, S * 0.008)), mat(COLORS.zoneEdge)), 2);
    edge.position.copy(floor.position);
    const bw = bridge.x1 - bridge.x0;
    const bh = bridge.y1 - bridge.y0;
    const br = add(new THREE.Mesh(new THREE.PlaneGeometry(bw, bh), mat(COLORS.zone)), 1);
    br.position.set((bridge.x0 + bridge.x1) / 2, (bridge.y0 + bridge.y1) / 2, 0);

    const blueprint = new Map(eco.blueprint.map((b) => [b.cell, b.type]));
    this.plotMeshes = [];
    plots.forEach((p, cell) => {
      const g = eco.cells[cell];
      const holder = new THREE.Group();
      holder.position.set(p.x, p.y, 0);
      add(holder, 3);
      const entry = { holder, outline: null, layers: null, ghost: null };
      this.plotMeshes[cell] = entry;
      if (!g) {
        const color = blueprint.has(cell) ? COLORS.blueprint : COLORS.plot;
        const o = new THREE.Mesh(ringGeometry(p.size, p.size, p.size * 0.22, Math.max(0.3, p.size * 0.05)), mat(color));
        o.renderOrder = 3;
        holder.add(o);
        entry.outline = o;
        if (cell === this.hoverCell) {
          const type = blueprint.get(cell) || 'basic';
          const a = eco.cellAction(cell, eco.unlocked.has(type) ? type : 'basic');
          if (a.action === 'build') entry.ghost = this.addStack(holder, p.size, a.type, 1, 0.22, 0);
        }
        return;
      }
      entry.layers = this.addStack(holder, p.size, g.type, g.level, 1, 0);
      if (cell === this.hoverCell && eco.upgradeCost(cell) !== null) {
        entry.ghost = this.addStack(holder, p.size, g.type, 1, 0.3, g.level);
      }
    });
    this.dirty = false;
  }

  /** A stack of `count` layers starting at layer index `from`. Returns the group. */
  addStack(holder, size, type, count, opacity, from) {
    const grp = new THREE.Group();
    holder.add(grp);
    const geo = this.geoms.types[type] || this.geoms.unit;
    const lift = size * 0.15;
    if (from === 0 && opacity === 1) {
      const sh = new THREE.Mesh(geo, mat(COLORS.shadow, 0.55));
      sh.scale.set(size, size, 1);
      sh.position.set(size * 0.1, -size * 0.12, 0);
      sh.renderOrder = 4;
      grp.add(sh);
    }
    for (let k = from; k < from + count; k++) {
      const s = size * Math.pow(0.9, k);
      const y = k * lift;
      const side = new THREE.Mesh(geo, mat(COLORS.side, opacity));
      side.scale.set(s, s, 1);
      side.position.set(0, y - lift * 0.55, 0);
      side.renderOrder = 5 + k * 2;
      grp.add(side);
      const top = new THREE.Mesh(geo, mat(COLORS.top, opacity));
      top.scale.set(s, s, 1);
      top.position.set(0, y, 0);
      top.renderOrder = 6 + k * 2;
      grp.add(top);
    }
    return grp;
  }

  /** Per-frame: rebuild if needed, animate outlines and payout bumps. */
  update(maze, now) {
    const key = `${maze.width}x${maze.height}:${(maze.spawn.y0 + maze.spawn.y1) / 2}`;
    if (!this.geo || this.geo.mazeKey !== key) this.layout(maze);
    if (this.dirty) this.rebuild();
    const eco = this.economy;
    const t = now / 1000;
    this.plotMeshes.forEach((m, cell) => {
      if (m.outline) {
        const a = eco.cellAction(cell);
        let op = 0.25; // full or locked: barely there
        if (a.action === 'build') op = eco.canAfford(a.cost) ? 0.55 + 0.4 * (0.5 + 0.5 * Math.sin(t * 3)) : 0.5;
        m.outline.material.opacity = op;
        m.outline.material.color.setHex(a.action === 'build' && eco.canAfford(a.cost) ? COLORS.glow : eco.blueprint.some((b) => b.cell === cell) ? COLORS.blueprint : COLORS.plot);
      }
      if (m.ghost) m.ghost.children.forEach((c) => (c.material.opacity = 0.18 + 0.12 * Math.sin(t * 5)));
      if (m.layers) {
        const since = (now - (this.pulses.get(cell) || -1e9)) / 1000;
        const bump = since < 0.35 ? 1 + 0.08 * Math.sin((since / 0.35) * Math.PI) : 1;
        m.holder.scale.set(bump, bump, 1);
      }
    });
  }

  render(renderer, camera) {
    const prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(null);
    renderer.render(this.scene, camera);
    renderer.autoClear = prevAuto;
  }
}
