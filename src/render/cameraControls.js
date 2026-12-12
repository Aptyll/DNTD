// Top-down orthographic camera with pan (drag, WASD / arrows) and zoom (wheel, around the cursor).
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
    this.dragging = false;
    this.last = { x: 0, y: 0 };

    canvas.addEventListener('pointerdown', (e) => {
      this.glide = null;
      this.dragging = true;
      this.last = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      this.center.x -= (e.clientX - this.last.x) * this.cellsPerPixel;
      this.center.y += (e.clientY - this.last.y) * this.cellsPerPixel;
      this.last = { x: e.clientX, y: e.clientY };
    });
    canvas.addEventListener('pointerup', () => (this.dragging = false));
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.glide = null;
        const before = this.screenToWorld(e.clientX, e.clientY);
        this.cellsPerPixel *= Math.exp(e.deltaY * 0.0015);
        this.cellsPerPixel = Math.min(8, Math.max(1 / 64, this.cellsPerPixel));
        const after = this.screenToWorld(e.clientX, e.clientY);
        this.center.x += before.x - after.x;
        this.center.y += before.y - after.y;
      },
      { passive: false }
    );
    window.addEventListener('keydown', (e) => this.keys.add(e.key.toLowerCase()));
    window.addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase()));
  }

  screenToWorld(clientX, clientY) {
    const r = this.canvas.getBoundingClientRect();
    return {
      x: this.center.x + (clientX - r.left - r.width / 2) * this.cellsPerPixel,
      y: this.center.y - (clientY - r.top - r.height / 2) * this.cellsPerPixel,
    };
  }

  fit(width, height, margin = 1.08) {
    const r = this.canvas.getBoundingClientRect();
    this.center.set(width / 2, height / 2);
    this.cellsPerPixel = Math.max((width * margin) / r.width, (height * margin) / r.height);
  }

  /**
   * Fit a box of cells (x0, y0)-(x1, y1) on screen. With seconds > 0 the camera glides there
   * (used by the tile flip when the next maze is bigger).
   */
  fitBounds(x0, y0, x1, y1, seconds = 0, margin = 1.08) {
    const r = this.canvas.getBoundingClientRect();
    const w = Math.max(1e-3, x1 - x0);
    const h = Math.max(1e-3, y1 - y0);
    const to = {
      x: (x0 + x1) / 2,
      y: (y0 + y1) / 2,
      cpp: Math.max((w * margin) / Math.max(1, r.width), (h * margin) / Math.max(1, r.height)),
    };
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
