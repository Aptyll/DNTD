// GPU benchmark: time one simulation tick and one debug-view frame at several maze sizes and
// unit counts. Open bench.html on the machine you want to measure (needs a real GPU).
// Budget from the GDD: about 4 ms per sim tick and 2 ms for unit rendering at 60 fps.

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { checkCapabilities } from './sim/gpu.js';
import { generateMaze } from './sim/maze.js';
import { Evolution } from './sim/evolution.js';
import { Simulation } from './sim/simulation.js';
import { DebugView } from './render/debugView.js';
import { CameraControls } from './render/cameraControls.js';

const params = new URLSearchParams(location.search);
const quick = params.has('quick');
const canvas = document.getElementById('view');
const out = document.getElementById('out');
const status = document.getElementById('status');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(1);
renderer.setSize(640, 400, false);
const caps = checkCapabilities(renderer);
const gl = renderer.getContext();
const dbg = gl.getExtension('WEBGL_debug_renderer_info');
const gpuName = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);

const cases = quick
  ? [
      { maze: 1, side: 512, units: 16384 },
      { maze: 11, side: 512, units: 262144 },
    ]
  : [
      { maze: 1, side: 512, units: 16384 },
      { maze: 1, side: 512, units: 262144 },
      { maze: 6, side: 512, units: 262144 },
      { maze: 11, side: 512, units: 262144 },
      { maze: 11, side: 724, units: 524176 },
      { maze: 11, side: 1024, units: 1048576 },
    ];

const sync = (() => {
  const px = new Float32Array(4);
  return (sim) => renderer.readRenderTargetPixels(sim.world.read, 0, 0, 1, 1, px);
})();
const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

async function measure(c) {
  const evolution = new Evolution({ seed: 1 });
  const sim = new Simulation(renderer, { unitSide: c.side, evolution, caps, seed: 1 });
  const maze = generateMaze(c.maze, 1);
  sim.loadMaze(maze);
  sim.setActiveUnits(c.units);
  const view = new DebugView(renderer);
  view.setMaze(sim);
  const controls = new CameraControls(canvas);
  controls.fit(maze.width, maze.height);
  controls.update(0);

  // Warm up past the first respawn wave so units are spread through the maze.
  for (let i = 0; i < 90; i++) {
    sim.step();
    if (i % 10 === 0) { sync(sim); await nextFrame(); }
  }
  sync(sim);

  const K = quick ? 20 : 60;
  let t0 = performance.now();
  for (let i = 0; i < K; i++) sim.step();
  sync(sim);
  const tickMs = (performance.now() - t0) / K;

  t0 = performance.now();
  for (let i = 0; i < K; i++) view.render(sim, controls.camera, controls.pixelsPerCell);
  sync(sim);
  const renderMs = (performance.now() - t0) / K;

  sim.dispose();
  return { ...c, size: maze.width, tickMs, renderMs };
}

async function main() {
  if (!caps.ok) {
    status.textContent = 'Cannot run: ' + caps.problems.join(' ');
    return;
  }
  const rows = [];
  for (const c of cases) {
    status.textContent = `Measuring maze ${c.maze} with ${c.units.toLocaleString()} units...`;
    await nextFrame();
    rows.push(await measure(c));
    render(rows);
  }
  const budget = 1000 / 60;
  const ok = rows.filter((r) => r.size >= 1000 && r.tickMs + r.renderMs <= budget * 0.6);
  const best = ok.length ? ok[ok.length - 1].units : null;
  status.textContent = best
    ? `Done. Largest unit count that fits the 60 fps budget at 1000 x 1000: ${best.toLocaleString()}.`
    : 'Done. No tested unit count fits the 60 fps budget at 1000 x 1000 on this GPU.';
  window.BENCH = { gpuName, caps, rows, best };
}

function render(rows) {
  const cls = (v, lim) => (v <= lim ? 'good' : 'bad');
  out.innerHTML = `
    <p>GPU: ${gpuName}<br/>EXT_float_blend: ${caps.floatBlend ? 'yes' : 'no (half-float fallback)'}</p>
    <table>
      <tr><th>maze</th><th>cells</th><th>units</th><th>sim tick (ms)</th><th>view frame (ms)</th><th>ticks/s possible</th></tr>
      ${rows
        .map(
          (r) => `<tr><td>${r.maze}</td><td>${r.size} x ${r.size}</td><td>${r.units.toLocaleString()}</td>
          <td class="${cls(r.tickMs, 4)}">${r.tickMs.toFixed(2)}</td>
          <td class="${cls(r.renderMs, 3.5)}">${r.renderMs.toFixed(2)}</td>
          <td>${Math.floor(1000 / r.tickMs)}</td></tr>`
        )
        .join('')}
    </table>
    <p>Budget (GDD): sim tick about 4 ms, maze + unit drawing about 3.5 ms. Timings include CPU submission and are measured by forcing a GPU sync, so they slightly overstate cost.</p>`;
}

main().catch((e) => {
  status.textContent = 'Benchmark failed: ' + e.message;
  window.BENCH = { error: e.message };
});
