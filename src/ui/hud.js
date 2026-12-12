// The economy HUD: energy with an income-rate tick at the top left, and an action bar at the bottom (send units, five traits). Icons and numbers only: names and
// explanations appear in a tooltip on hover. Unaffordable actions are faded.
// Also owns a small 2D effects layer (energy flying to the counter, turret bounty rings).

import { CONFIG } from '../config.js';
import { TRAITS } from '../economy/economy.js';
import { ICONS } from './icons.js';
import { isTouch, placeTip, touchHold } from './touch.js';

const fmt = (n) => (n >= 100000 ? Math.round(n / 1000) + 'k' : Math.floor(n).toLocaleString('en-US'));

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}

export function loadHudStyles() {
  if (document.querySelector('link[data-dn-hud]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('./hud.css', import.meta.url).href;
  link.dataset.dnHud = '1';
  document.head.appendChild(link);
}

export class Tooltip {
  constructor() {
    this.el = el('div', 'dn-tip');
    document.body.appendChild(this.el);
    this.owner = null;
  }
  show(html, x, y, owner = null, touch = this.touch) {
    if (!html) return this.hide(owner);
    this.owner = owner;
    this.touch = touch;
    if (this.el.innerHTML !== html) this.el.innerHTML = html;
    this.el.classList.add('show');
    const r = this.el.getBoundingClientRect();
    const p = placeTip(r.width, r.height, x, y, touch);
    this.el.style.left = p.x + 'px';
    this.el.style.top = p.y + 'px';
  }
  hide(owner = null) {
    if (owner && this.owner !== owner) return;
    this.owner = null;
    this.touch = false;
    this.el.classList.remove('show');
  }
}

/** Short-lived 2D effects drawn over the world. */
export class Fx {
  constructor() {
    this.canvas = el('canvas', 'dn-fx');
    document.body.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.items = [];
  }
  fly(from, to, color = '#eef0f3', onArrive) {
    this.items.push({ kind: 'fly', from, to, color, t0: performance.now(), dur: 650 + Math.random() * 150, onArrive, arc: (Math.random() - 0.5) * 120 });
  }
  ring(at, color = '#ff6d60') {
    this.items.push({ kind: 'ring', at, color, t0: performance.now(), dur: 700 });
  }
  render(now) {
    const c = this.canvas;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(window.innerWidth * dpr);
    const h = Math.round(window.innerHeight * dpr);
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const g = this.ctx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, w, h);
    if (!this.items.length) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.items = this.items.filter((it) => {
      const t = (now - it.t0) / it.dur;
      if (t >= 1) {
        if (it.onArrive) it.onArrive();
        return false;
      }
      if (it.kind === 'fly') {
        const e = t * t * (3 - 2 * t);
        const mx = (it.from.x + it.to.x) / 2 + it.arc;
        const my = Math.min(it.from.y, it.to.y) - 40;
        const x = (1 - e) * (1 - e) * it.from.x + 2 * (1 - e) * e * mx + e * e * it.to.x;
        const y = (1 - e) * (1 - e) * it.from.y + 2 * (1 - e) * e * my + e * e * it.to.y;
        g.globalAlpha = Math.min(1, (1 - t) * 3);
        g.fillStyle = it.color;
        g.beginPath();
        g.arc(x, y, 3.2, 0, Math.PI * 2);
        g.fill();
      } else {
        g.globalAlpha = 1 - t;
        g.strokeStyle = it.color;
        g.lineWidth = 2;
        g.beginPath();
        g.arc(it.at.x, it.at.y, 6 + t * 26, 0, Math.PI * 2);
        g.stroke();
      }
      return true;
    });
    g.globalAlpha = 1;
  }
}

export class Hud {
  /**
   * @param {object} o
   * @param {import('../economy/economy.js').Economy} o.economy
   * @param {() => any} o.getRun          the run controller (window.DNTD.run) or null
   * @param {() => number} o.getMaze      current maze number
   * @param {() => number} o.unitRoom     how many more units the sim can hold
   * @param {() => number} o.unitCount    live units now
   * @param {() => void} o.onSendUnits
   * @param {(key: string) => void} o.onTrait
   */
  constructor(o) {
    loadHudStyles();
    this.o = o;
    this.eco = o.economy;
    this.tip = new Tooltip();
    this.fx = new Fx();
    this.root = el('div', 'dn-hud');
    document.body.appendChild(this.root);
    this.rateEma = 0;
    this.lastEnergy = this.eco.energy;
    this.everSent = false;

    // Top left: energy with an income-rate tick. The run clock and clear pips belong to the run
    // loop's own layer (src/run/), so they are not repeated here.
    const top = el('div', 'dn-top');
    this.energyEl = el('div', 'dn-stat dn-energy', `${ICONS.energy}<b>0</b><div class="dn-rate"><i></i></div>`);
    this.energyNum = this.energyEl.querySelector('b');
    this.rateBar = this.energyEl.querySelector('.dn-rate i');
    top.append(this.energyEl);
    this.root.appendChild(top);
    this.hover(this.energyEl, () => {
      const s = this.eco.stats.earned;
      return `<b>Energy</b><br>Generators <span class="num">+${this.eco.incomeRate().toFixed(0)}/s</span><br>` +
        `Earned: generators <span class="num">${fmt(s.generators)}</span>, digging <span class="num">${fmt(s.digging)}</span>, ` +
        `turrets <span class="num">${fmt(s.turrets)}</span>, clears <span class="num">${fmt(s.clears)}</span>`;
    });

    // Bottom: send units | traits.
    const bar = el('div', 'dn-bar');
    this.sendBtn = this.button(ICONS.units, true);
    this.sendBtn.addEventListener('click', () => {
      this.everSent = true;
      this.o.onSendUnits();
    });
    this.hover(this.sendBtn, () => {
      const room = this.o.unitRoom();
      const n = Math.min(CONFIG.economy.sendUnits.batch, room);
      return `<b>Send units</b><br>${room > 0 ? `+<span class="num">${fmt(n)}</span> units into the maze.` : 'Swarm is at capacity.'}<br>Now <span class="num">${fmt(this.o.unitCount())}</span>`;
    });
    bar.appendChild(this.sendBtn);
    bar.appendChild(el('div', 'dn-sep'));
    this.traitBtns = {};
    for (const t of TRAITS) {
      const b = this.button(ICONS[t.key], false, true);
      b.addEventListener('click', () => this.o.onTrait(t.key));
      this.hover(b, () => this.traitTip(t));
      bar.appendChild(b);
      this.traitBtns[t.key] = b;
    }
    this.root.appendChild(bar);

    this.eco.on('spend', () => this.refresh(true));

    // Touch: press and hold a button to see what desktop shows on hover (src/ui/touch.js).
    touchHold.register(
      (target, x, y) => {
        if (!target || !target.closest || !target.closest('.dn-hud, .dn-picker')) return false;
        let n = target;
        while (n && !n._tip) n = n.parentElement;
        if (!n || !n._tip) return false;
        this.tipX = x;
        this.tipY = y;
        this.tip.show(n._tip(), x, y, n, true);
        return true;
      },
      () => this.tip.hide()
    );
  }

  button(icon, big = false, pips = false) {
    const b = el('button', `dn-btn${big ? ' big' : ''}`);
    b.innerHTML = `<div class="disc">${icon}</div>${pips ? `<div class="dn-pips">${'<i></i>'.repeat(CONFIG.economy.traits.maxLevel)}</div>` : ''}<div class="cost">${ICONS.energy}<span></span></div>`;
    return b;
  }

  hover(node, html) {
    node._tip = html;
    node.addEventListener('pointermove', (e) => {
      if (isTouch(e)) return; // touch: press and hold instead
      this.tipX = e.clientX;
      this.tipY = e.clientY;
      this.tip.show(html(), e.clientX, e.clientY, node);
    });
    node.addEventListener('pointerleave', () => this.tip.hide(node));
  }

  traitTip(t) {
    const lvl = this.eco.traits[t.key];
    const c = CONFIG.economy.traits;
    const per = {
      speed: (l) => `+${Math.round(c.speedPerLevel * l * 100)}% speed`,
      armor: (l) => `${CONFIG.units.maxHp + c.armorPerLevel * l} HP`,
      jaws: (l) => `+${Math.round(c.jawsDigPerLevel * l * 100)}% dig`,
      stamina: (l) => `+${Math.round(c.staminaPerLevel * l * 100)}% energy`,
      voice: (l) => `+${Math.round(c.voicePerLevel * l * 100)}% trail`,
    }[t.key];
    const next = lvl < c.maxLevel ? ` <span class="num">&rarr; ${per(lvl + 1)}</span>` : '';
    return `<b>${t.name}</b> ${lvl}/${c.maxLevel}<br>${t.line}<br>${per(lvl)}${next}`;
  }

  /**
   * Screen space (CSS px) the HUD covers at each edge, for camera fitting. The action bar sits at
   * the bottom, or down the right side on short landscape screens (hud.css). Measured even while
   * the HUD is hidden (between runs) by showing it for one synchronous layout.
   */
  insets() {
    const wasHidden = this.root.hidden;
    if (wasHidden) this.root.hidden = false;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const bar = this.root.querySelector('.dn-bar').getBoundingClientRect();
    const top = this.root.querySelector('.dn-top').getBoundingClientRect();
    if (wasHidden) this.root.hidden = true;
    const out = { top: 0, right: 0, bottom: 0, left: 0 };
    if (top.height) out.top = top.bottom + 6;
    if (bar.width && bar.height) {
      if (bar.width >= bar.height) out.bottom = H - bar.top + 6;
      else out.right = W - bar.left + 6;
    }
    return out;
  }

  /** Screen position of the energy counter (where income flies to). */
  energyTarget() {
    const r = this.energyEl.getBoundingClientRect();
    return { x: r.left + 12, y: r.top + r.height / 2 };
  }

  bumpEnergy() {
    this.energyEl.classList.add('bump');
    clearTimeout(this.bumpTimer);
    this.bumpTimer = setTimeout(() => this.energyEl.classList.remove('bump'), 120);
  }

  setCost(btn, cost, state) {
    const span = btn.querySelector('.cost span');
    const txt = cost == null ? '' : fmt(cost);
    if (span.textContent !== txt) span.textContent = txt;
    btn.classList.toggle('poor', state === 'poor');
    btn.classList.toggle('ready', state === 'ready');
    btn.classList.toggle('maxed', state === 'maxed');
  }

  /** Update numbers and states. Cheap; call every frame or a few times a second. */
  refresh(force = false, dt = 0) {
    const eco = this.eco;
    const run = this.o.getRun();

    // Only shown while a run is on (or always, when there is no run loop).
    const hidden = !!(run && run.state && !['running', 'replay', 'flip'].includes(run.state));
    if (this.root.hidden !== hidden) this.root.hidden = hidden;
    if (hidden) this.tip.hide();

    // Energy and its income rate (EMA of all sources, per sim second).
    const e = Math.floor(eco.energy);
    if (this.energyNum.textContent !== fmt(e)) this.energyNum.textContent = fmt(e);
    if (dt > 0) {
      const gained = Math.max(0, eco.totalEarned - (this.lastEarned ?? eco.totalEarned));
      this.lastEarned = eco.totalEarned;
      const inst = gained / dt;
      this.rateEma += (inst - this.rateEma) * Math.min(1, dt / 3);
    }
    const rate = Math.max(this.rateEma, eco.incomeRate());
    this.rateBar.style.height = `${Math.min(100, (Math.log10(1 + rate) / Math.log10(1 + 400)) * 100)}%`;

    // Action bar.
    const room = this.o.unitRoom();
    const uc = eco.unitsCost();
    this.setCost(this.sendBtn, uc, room <= 0 ? 'maxed' : eco.canAfford(uc) ? 'ready' : 'poor');
    this.sendBtn.classList.toggle('hint', !this.everSent && eco.canAfford(uc) && room > 0 && eco.unitPurchases === 0);
    for (const t of TRAITS) {
      const b = this.traitBtns[t.key];
      const cost = eco.traitCost(t.key);
      this.setCost(b, cost, cost == null ? 'maxed' : eco.canAfford(cost) ? 'ready' : 'poor');
      const lvl = eco.traits[t.key];
      b.querySelectorAll('.dn-pips i').forEach((p, i) => p.classList.toggle('on', i < lvl));
    }
    // Keep an open tooltip current (costs and levels change under the cursor after a purchase).
    const owner = this.tip.owner;
    if (owner && owner._tip && (force || dt > 0)) this.tip.show(owner._tip(), this.tipX, this.tipY, owner, this.tip.touch);
  }
}
