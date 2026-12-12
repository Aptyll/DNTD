// Node checks for CPU maze generation: run with `node tools/test-maze.mjs`.
import { generateMaze, CELL, ZONE } from '../src/sim/maze.js';
import { mazeSize } from '../src/config.js';

let failures = 0;
const check = (cond, msg) => { if (!cond) { failures++; console.error('FAIL', msg); } };

for (const n of [1, 2, 5, 8, 11]) {
  for (const seed of [1, 2, 3]) {
    const t0 = performance.now();
    const m = generateMaze(n, seed);
    const ms = performance.now() - t0;
    const { width: W, height: H, cells, zone } = m;
    check(W === mazeSize(n), `size of maze ${n}`);
    // Border intact
    for (let x = 0; x < W; x++) check(cells[x] === CELL.BORDER && cells[(H - 1) * W + x] === CELL.BORDER, 'border row');
    // Open route: BFS through open cells from spawn reaches exit
    const seen = new Uint8Array(W * H);
    const q = [];
    for (let i = 0; i < W * H; i++) if (zone[i] === ZONE.SPAWN) { seen[i] = 1; q.push(i); }
    let reached = false;
    for (let h = 0; h < q.length; h++) {
      const i = q[h];
      if (zone[i] === ZONE.EXIT) { reached = true; break; }
      for (const j of [i - 1, i + 1, i - W, i + W]) {
        if (!seen[j] && cells[j] === CELL.OPEN) { seen[j] = 1; q.push(j); }
      }
    }
    check(reached, `open route maze ${n} seed ${seed}`);
    check(m.turrets.length === Math.min(64, [0,2,4,6,10,14,18,24,28,34,40,48][Math.min(11, n - 1)]), `turret count maze ${n} got ${m.turrets.length}`);
    let open = 0; for (const c of cells) if (c === CELL.OPEN) open++;
    const spawnProg = m.progress[Math.floor((m.spawn.y0 + m.spawn.y1) / 2) * W + 2];
    const exitProg = m.progress[m.exit.y0 * W + m.exit.x0];
    check(exitProg === 1, 'progress 1 at exit');
    check(spawnProg < 0.15, `progress near 0 at spawn (${spawnProg})`);
    if (seed === 1) console.log(`maze ${n}: ${W}x${H} open ${(100 * open / (W * H)).toFixed(0)}% turrets ${m.turrets.length} route ${m.routeLength} open-route ${m.openRouteLength} gen ${ms.toFixed(0)} ms`);
  }
}
console.log(failures ? `${failures} failures` : 'all maze checks passed');
process.exit(failures ? 1 : 0);
