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

  get pixelsPerCell() {
    return 1 / this.cellsPerPixel;
  }

  update(dt) {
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
