// Top-down orthographic camera with pan (drag, WASD / arrows; one finger) and zoom (wheel around
// the cursor; two-finger pinch around the fingers). Double tap refits on touch screens.
// World units are maze cells. The styled view can keep this or bring its own tilted camera.

import * as THREE from 'three';

export class CameraControls {
  constructor(canvas) {
    this.canvas = canvas;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -100, 100);
    this.camera.position.set(0, 0, 10);
    this.center = new THREE.Vector2(0, 0);
    this.cellsPerPixel = 0.5;
    this.keys = new Set();
    this.pointers = new Map(); // pointerId -> { x, y } for every finger / mouse button down
    this.pinch = null; // { dist, mid } of the last two-finger frame
    // Screen space (CSS px) covered by HUD at each edge; fitBounds frames the free area.
    // A function so the HUD can be measured when needed (it moves with orientation).
    this.insets = () => ({ top: 0, right: 0, bottom: 0, left: 0 });
    this.onDoubleTap = null; // set by main.js: double tap on the canvas refits the view
    this.lastTap = null;

    canvas.addEventListener('pointerdown', (e) => {
      this.glide = null;
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t0: performance.now() });
      this.pinch = null;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      if (this.pointers.size === 1) {
        this.center.x -= (e.clientX - p.x) * this.cellsPerPixel;
        this.center.y += (e.clientY - p.y) * this.cellsPerPixel;
        p.x = e.clientX;
        p.y = e.clientY;
        return;
      }
      p.x = e.clientX;
      p.y = e.clientY;
      // Two fingers: pan with their midpoint, zoom with their spread, around the midpoint.
      const [a, b] = [...this.pointers.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const dist = Math.max(8, Math.hypot(a.x - b.x, a.y - b.y));
      if (this.pinch) {
        const before = this.screenToWorld(this.pinch.mid.x, this.pinch.mid.y);
        this.setZoom(this.cellsPerPixel * (this.pinch.dist / dist));
        const after = this.screenToWorld(mid.x, mid.y);
        this.center.x += before.x - after.x;
        this.center.y += before.y - after.y;
      }
      this.pinch = { dist, mid };
    });
    const up = (e) => {
      const p = this.pointers.get(e.pointerId);
      this.pointers.delete(e.pointerId);
      this.pinch = null;
      if (!p || e.type === 'pointercancel') return;
      // Double tap (touch) refits, like F on a keyboard.
      if (e.pointerType !== 'mouse' && this.pointers.size === 0) {
        const now = performance.now();
        const still = Math.hypot(e.clientX - p.x0, e.clientY - p.y0) < 12 && now - p.t0 < 300;
        if (still && this.lastTap && p.t0 - this.lastTap.t < 300 && Math.hypot(e.clientX - this.lastTap.x, e.clientY - this.lastTap.y) < 40) {
          this.lastTap = null;
          if (this.onDoubleTap) this.onDoubleTap();
        } else this.lastTap = still ? { t: now, x: e.clientX, y: e.clientY } : null;
      }
    };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.glide = null;
        const before = this.screenToWorld(e.clientX, e.clientY);
        this.setZoom(this.cellsPerPixel * Math.exp(e.deltaY * 0.0015));
        const after = this.screenToWorld(e.clientX, e.clientY);
        this.center.x += before.x - after.x;
        this.center.y += before.y - after.y;
      },
      { passive: false }
    );
    window.addEventListener('keydown', (e) => this.keys.add(e.key.toLowerCase()));
    window.addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase()));
  }

  setZoom(cpp) {
    this.cellsPerPixel = Math.min(8, Math.max(1 / 64, cpp));
  }

  get dragging() {
    return this.pointers.size > 0;
  }

  screenToWorld(clientX, clientY) {
    const r = this.canvas.getBoundingClientRect();
    return {
      x: this.center.x + (clientX - r.left - r.width / 2) * this.cellsPerPixel,
      y: this.center.y - (clientY - r.top - r.height / 2) * this.cellsPerPixel,
    };
  }

  fit(width, height, margin = 1.08) {
    this.fitBounds(0, 0, width, height, 0, margin);
  }

  /**
   * Fit a box of cells (x0, y0)-(x1, y1) into the part of the screen the HUD leaves free
   * (this.insets). With seconds > 0 the camera glides there (used by the tile flip when the next
   * maze is bigger).
   */
  fitBounds(x0, y0, x1, y1, seconds = 0, margin = 1.08) {
    const r = this.canvas.getBoundingClientRect();
    const ins = this.insets() || {};
    const L = ins.left || 0;
    const R = ins.right || 0;
    const T = ins.top || 0;
    const B = ins.bottom || 0;
    // Never let the HUD squeeze the free area below half the screen.
    const fw = Math.max(r.width * 0.5, r.width - L - R);
    const fh = Math.max(r.height * 0.5, r.height - T - B);
    const w = Math.max(1e-3, x1 - x0);
    const h = Math.max(1e-3, y1 - y0);
    const cpp = Math.max((w * margin) / Math.max(1, fw), (h * margin) / Math.max(1, fh));
    // Shift so the box sits in the middle of the free area, not of the whole screen.
    const offX = fw < r.width - L - R + 1 ? (L - R) / 2 : 0;
    const offY = fh < r.height - T - B + 1 ? (T - B) / 2 : 0;
    const to = { x: (x0 + x1) / 2 - offX * cpp, y: (y0 + y1) / 2 + offY * cpp, cpp };
    if (seconds > 0) {
      this.glide = { from: { x: this.center.x, y: this.center.y, cpp: this.cellsPerPixel }, to, t: 0, seconds };
    } else {
      this.glide = null;
      this.center.set(to.x, to.y);
      this.cellsPerPixel = to.cpp;
    }
  }

  get pixelsPerCell() {
    return 1 / this.cellsPerPixel;
  }

  update(dt) {
    if (this.glide) {
      const g = this.glide;
      g.t += dt;
      const k = Math.min(1, g.t / g.seconds);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      this.center.set(g.from.x + (g.to.x - g.from.x) * e, g.from.y + (g.to.y - g.from.y) * e);
      // Zoom in log space so the glide feels even.
      this.cellsPerPixel = Math.exp(Math.log(g.from.cpp) + (Math.log(g.to.cpp) - Math.log(g.from.cpp)) * e);
      if (k >= 1) this.glide = null;
    }
    const speed = 600 * this.cellsPerPixel * dt;
    if (this.keys.has('w') || this.keys.has('arrowup')) this.center.y += speed;
    if (this.keys.has('s') || this.keys.has('arrowdown')) this.center.y -= speed;
    if (this.keys.has('a') || this.keys.has('arrowleft')) this.center.x -= speed;
    if (this.keys.has('d') || this.keys.has('arrowright')) this.center.x += speed;
    const r = this.canvas.getBoundingClientRect();
    const hw = (r.width / 2) * this.cellsPerPixel;
    const hh = (r.height / 2) * this.cellsPerPixel;
    const cam = this.camera;
    cam.left = this.center.x - hw;
    cam.right = this.center.x + hw;
    cam.top = this.center.y + hh;
    cam.bottom = this.center.y - hh;
    cam.position.set(0, 0, 10);
    cam.updateProjectionMatrix();
  }
}
