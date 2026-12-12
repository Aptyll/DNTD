// DOM screens for the run loop: research lab (lobby), in-run ambient indicators, end-of-run summary,
// settings. Invisible-UI rule: icons, numbers and shapes; words only in hover tooltips.

import { icon } from './icons.js';
import { GENES } from '../sim/genome.js';
import { isTouch, placeTip, touchHold } from '../ui/touch.js';

const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
};
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export class RunUI {
  /**
   * @param {object} o
   * @param {import('./run.js').RunController} o.run
   * @param {import('../meta/meta.js').MetaProgress} o.meta
   * @param {() => object} o.extractBrain  brain of the current population, for saving
   */
  constructor({ run, meta, extractBrain }) {
    this.run = run;
    this.meta = meta;
    this.extractBrain = extractBrain;
    this.root = el('div', 'rl');
    this.root.id = 'run-ui';
    document.body.appendChild(this.root);

    this.tip = el('div', 'rl-tip');
    document.body.appendChild(this.tip);
    this.installTooltips();

    // Ambient in-run layer: run clock bar along the top edge, clear pips, end-run flag.
    this.ambient = el('div', 'rl-ambient');
    this.clock = el('div', 'rl-clock', '<i></i>');
    this.clock.dataset.tip = 'Run clock|Time left in this run. Paused during replays.';
    this.pips = el('div', 'rl-pips');
    this.pips.dataset.tip = 'Mazes cleared|One mark per maze cleared this run.';
    this.flag = el('button', 'rl-btn rl-flag', icon('flag'));
    this.flag.dataset.tip = 'End run|Stop now and collect research for what you cleared.';
    this.flag.onclick = () => this.holdOrConfirm(this.flag, () => this.run.end('quit'));
    this.cleared = el('div', 'rl-cleared', icon('check'));
    this.ambient.append(this.clock, this.pips, this.flag, this.cleared);
    this.root.appendChild(this.ambient);

    this.lab = el('div', 'rl-screen rl-lab');
    this.summary = el('div', 'rl-screen rl-summary');
    this.root.append(this.lab, this.summary);

    run.on('state', () => this.sync());
    run.on('clear', () => this.onClear());
    run.on('start', () => this.renderPips());
    run.on('end', () => this.renderSummary());
    meta.onChange(() => this.run.state === 'lobby' && this.renderLab());

    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.repeat) return;
      if (this.run.state === 'lobby') this.run.start();
      else if (this.run.state === 'ended') this.run.toLobby();
    });

    this.renderLab();
    this.sync();
  }

  sync() {
    const s = this.run.state;
    this.root.dataset.state = s;
    this.lab.classList.toggle('on', s === 'lobby');
    this.summary.classList.toggle('on', s === 'ended');
    this.ambient.classList.toggle('on', this.run.active);
    if (s === 'lobby') this.renderLab();
    this.hideTip();
  }

  /** Called every frame by install.js; cheap. */
  update() {
    if (!this.run.active) return;
    const t = this.run.timeLeft / this.run.runSeconds;
    this.clock.firstChild.style.transform = `scaleX(${t})`;
    this.clock.classList.toggle('low', this.run.timeLeft < 60);
    this.clock.classList.toggle('held', this.run.holdsSim);
  }

  onClear() {
    this.renderPips();
    this.cleared.classList.remove('pop');
    void this.cleared.offsetWidth; // restart the animation
    this.cleared.classList.add('pop');
  }

  renderPips() {
    const n = this.run.mazesCleared;
    this.pips.innerHTML = Array.from({ length: n }, () => '<b></b>').join('') + '<b class="now"></b>';
  }

  // ---------- research lab (lobby) ----------
  renderLab() {
    const m = this.meta;
    const rec = m.progress.records;
    const ups = m.upgrades();
    const tiles = ups
      .map((u) => {
        const maxed = u.cost === null;
        const state = !u.unlocked ? 'locked' : maxed ? 'maxed' : u.affordable ? 'ready' : 'poor';
        const pips = Array.from({ length: u.maxLevel }, (_, i) => `<b class="${i < u.level ? 'full' : ''}"></b>`).join('');
        const next = maxed ? `Fully researched. ${u.describe(u.level)}.` : `${u.describe(u.level + 1)}.`;
        const req = !u.unlocked ? ` Needs ${u.requires.map((r) => ups.find((x) => x.id === r).name).join(', ')} first.` : '';
        const now = u.level && !maxed ? ` Now: ${u.describe(u.level).toLowerCase()}.` : '';
        return `<button class="rl-up ${state}" data-id="${u.id}" data-tip="${u.name}|${next}${now}${req}">
          <span class="rl-up-ic">${icon(u.unlocked ? u.icon : 'lock')}</span>
          <span class="rl-up-pips">${pips}</span>
          ${maxed || !u.unlocked ? '' : `<span class="rl-cost">${icon('flask')}${u.cost}</span>`}
        </button>`;
      })
      .join('');

    const slots = m.genomeSlots;
    const sel = m.selectedGenome;
    let brains = '';
    if (slots > 0) {
      brains += `<button class="rl-brain ${sel === null ? 'sel' : ''}" data-brain="-1" data-tip="Fresh instincts|Start from the four hand-made instincts.">${icon('seed')}</button>`;
      for (let i = 0; i < slots; i++) {
        const g = m.genomes[i];
        if (g)
          brains += `<button class="rl-brain ${sel === i ? 'sel' : ''}" data-brain="${i}" data-tip="Saved brain|Evolved until maze ${g.mazeReached}. Start the next run from it. Hold to delete.">${radar(g.mean)}</button>`;
        else brains += `<div class="rl-brain empty" data-tip="Empty cryo slot|Save a brain from the end-of-run screen."></div>`;
      }
    }

    this.lab.innerHTML = `
      <div class="rl-top">
        <div class="rl-chip" data-tip="Research|Earned at the end of each run. Later mazes are worth more.">${icon('flask')}<span>${m.research}</span></div>
      </div>
      <div class="rl-center">
        <button class="rl-play" data-tip="Start a run|Ten minutes. Clear as many mazes as you can. (Enter)">${icon('play')}</button>
        <div class="rl-best" data-tip="Best run|Most mazes cleared in one run${rec.bestSeconds != null ? `, last clear at ${fmtTime(rec.bestSeconds)}` : ''}. ${rec.runs} run${rec.runs === 1 ? '' : 's'} so far.">${icon('trophy')}<span>${rec.bestCleared}</span></div>
        <div class="rl-ups">${tiles}</div>
        ${brains ? `<div class="rl-brains">${brains}</div>` : ''}
      </div>
      <div class="rl-corner">
        <div class="rl-settings">
          ${toggle('skipReplay', 'skip', 'Skip replays|Speedrun: no winner replay or flip between mazes.', m.settings.skipReplay)}
          ${toggle('fixedSeed', 'dice', 'Fixed seed|Speedrun: every run gets the same mazes, so times compare.', m.settings.fixedSeed)}
          <button class="rl-btn rl-reset" data-tip="Reset progress|Hold to erase research, upgrades, records and saved brains.${m.persistent ? '' : ' (This browser is not saving progress.)'}">${icon('trash')}</button>
        </div>
        <button class="rl-btn rl-gear" data-tip="Settings">${icon('settings')}</button>
      </div>`;

    this.lab.querySelector('.rl-play').onclick = () => this.run.start();
    this.lab.querySelectorAll('.rl-up').forEach((b) => {
      b.onclick = () => {
        if (this.meta.buy(b.dataset.id)) return; // re-render via onChange
        b.classList.remove('nope');
        void b.offsetWidth;
        b.classList.add('nope');
      };
    });
    this.lab.querySelectorAll('.rl-brain[data-brain]').forEach((b) => {
      const i = Number(b.dataset.brain);
      b.onclick = () => this.meta.selectGenome(i < 0 ? null : i);
      if (i >= 0) this.holdToConfirm(b, () => this.meta.deleteGenome(i));
    });
    this.lab.querySelectorAll('.rl-toggle').forEach((b) => {
      b.onclick = () => {
        this.meta.setSetting(b.dataset.key, !this.meta.settings[b.dataset.key]);
        this.renderLab();
      };
    });
    const gear = this.lab.querySelector('.rl-gear');
    const panel = this.lab.querySelector('.rl-settings');
    gear.onclick = () => panel.classList.toggle('open');
    if (this.settingsOpen) panel.classList.add('open');
    gear.addEventListener('click', () => (this.settingsOpen = panel.classList.contains('open')));
    this.holdToConfirm(this.lab.querySelector('.rl-reset'), () => this.meta.resetProgress());
  }

  // ---------- end-of-run summary ----------
  renderSummary() {
    const s = this.run.summary;
    if (!s) return;
    const maxSec = Math.max(30, ...s.clears.map((c) => c.seconds));
    const bars = s.clears
      .map((c) => `<b style="--h:${(c.seconds / maxSec).toFixed(3)}" data-tip="Maze ${c.maze}|Cleared in ${Math.round(c.seconds)} s, at ${fmtTime(c.at)}."></b>`)
      .join('');
    const partial = `<b class="part" style="--h:1;--p:${s.unfinishedProgress.toFixed(3)}" data-tip="Maze ${s.unfinishedMaze}|Best unit got ${Math.round(s.unfinishedProgress * 100)}% of the way when the run ended."></b>`;
    const slots = this.meta.genomeSlots;
    const canSave = slots > 0;
    const full = this.meta.genomes.length >= slots;
    const saveTip = !canSave
      ? 'Save brain|Research Cryo storage to keep evolved brains between runs.'
      : full
        ? 'Save brain|Replaces your oldest saved brain with this population.'
        : 'Save brain|Keep this evolved population to start a future run from it.';

    this.summary.innerHTML = `
      <div class="rl-center">
        <div class="rl-big ${s.newBest ? 'best' : ''}" data-tip="Mazes cleared${s.newBest ? '|New best run.' : `|Best run: ${s.best}.`}">
          ${s.newBest ? icon('trophy', 'crown') : ''}<span>${s.mazesCleared}</span>
        </div>
        <div class="rl-bars">${bars}${partial}</div>
        <div class="rl-gains">
          <div class="rl-chip gain" data-tip="Research earned|Spend it in the lab on upgrades for future runs.">${icon('flask')}<span class="count" data-to="${s.research}">+0</span></div>
          ${s.energyEarned ? `<div class="rl-chip" data-tip="Energy earned this run">${icon('bolt')}<span>${Math.round(s.energyEarned).toLocaleString()}</span></div>` : ''}
          ${s.fixedSeed && s.lastClearAt != null ? `<div class="rl-chip" data-tip="Speedrun time|Time of the last clear, fixed seed.">${icon('dice')}<span>${fmtTime(s.lastClearAt)}</span></div>` : ''}
        </div>
        <div class="rl-actions">
          <button class="rl-btn big rl-save ${canSave ? '' : 'off'}" data-tip="${saveTip}">${icon('cryo')}</button>
          <button class="rl-btn big rl-again" data-tip="Run again|Start a new run right away, skipping the lab.">${icon('again')}</button>
          <button class="rl-btn big primary rl-go" data-tip="Lab|Spend research on upgrades. (Enter)">${icon('arrow')}</button>
        </div>
      </div>`;

    const count = this.summary.querySelector('.count');
    const to = s.research;
    const t0 = performance.now();
    const tick = (now) => {
      const k = Math.min(1, (now - t0) / 900);
      count.textContent = '+' + Math.round(to * (1 - Math.pow(1 - k, 3)));
      if (k < 1 && this.run.state === 'ended') requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    const save = this.summary.querySelector('.rl-save');
    save.onclick = () => {
      if (!canSave || save.classList.contains('done')) return;
      const brain = this.extractBrain(s.unfinishedMaze);
      let index = this.meta.genomes.length;
      if (index >= slots) {
        // Replace the oldest saved brain.
        index = this.meta.genomes.reduce((o, g, i, a) => (g.at < a[o].at ? i : o), 0);
      }
      if (this.meta.saveGenome(brain, index)) {
        save.classList.add('done');
        save.innerHTML = icon('check');
        save.dataset.tip = 'Saved|Pick it in the lab to start a run from it.';
      }
    };
    this.summary.querySelector('.rl-again').onclick = () => {
      this.run.toLobby();
      this.run.start();
    };
    this.summary.querySelector('.rl-go').onclick = () => this.run.toLobby();
  }

  // ---------- helpers ----------
  /** Destructive buttons: press and hold for 1.2 s; a ring fills while holding. */
  holdToConfirm(button, action, ms = 1200) {
    let timer = null;
    const cancel = () => {
      clearTimeout(timer);
      button.classList.remove('holding');
    };
    button.addEventListener('pointerdown', (e) => {
      button.style.setProperty('--hold', ms + 'ms');
      button.classList.add('holding');
      timer = setTimeout(() => {
        button.classList.remove('holding');
        button.dataset.held = '1';
        action();
      }, ms);
      e.preventDefault();
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) button.addEventListener(ev, cancel);
    // Swallow the click that ends a completed hold.
    button.addEventListener('click', (e) => {
      if (button.dataset.held) {
        delete button.dataset.held;
        e.stopImmediatePropagation();
      }
    }, true);
  }
  holdOrConfirm(button, action) {
    // The end-run flag: first click arms it (turns coral), second click within 2.5 s confirms.
    if (button.classList.contains('armed')) {
      button.classList.remove('armed');
      action();
      return;
    }
    button.classList.add('armed');
    clearTimeout(this.armTimer);
    this.armTimer = setTimeout(() => button.classList.remove('armed'), 2500);
  }

  installTooltips() {
    let current = null;
    document.addEventListener('pointerover', (e) => {
      if (isTouch(e)) return; // touch: press and hold instead (src/ui/touch.js)
      const t = e.target.closest && e.target.closest('#run-ui [data-tip]');
      if (t === current) return;
      current = t;
      if (!t) return this.hideTip();
      this.showTip(t);
      this.placeTip(e);
    });
    document.addEventListener('pointermove', (e) => current && !isTouch(e) && this.placeTip(e));
    touchHold.register(
      (target, x, y) => {
        const t = target && target.closest && target.closest('#run-ui [data-tip]');
        if (!t) return false;
        current = null;
        this.showTip(t);
        this.placeTip({ clientX: x, clientY: y }, true);
        return true;
      },
      () => this.hideTip()
    );
  }
  showTip(t) {
    const [title, body] = t.dataset.tip.split('|');
    this.tip.innerHTML = `<b>${title}</b>${body ? `<span>${body}</span>` : ''}`;
    this.tip.classList.add('on');
  }
  placeTip(e, touch = false) {
    const r = this.tip.getBoundingClientRect();
    let x;
    let y;
    if (touch) ({ x, y } = placeTip(r.width, r.height, e.clientX, e.clientY, true));
    else {
      x = Math.max(8, Math.min(window.innerWidth - r.width - 8, e.clientX + 14));
      y = e.clientY + 18 + r.height > window.innerHeight ? e.clientY - r.height - 12 : e.clientY + 18;
    }
    this.tip.style.transform = `translate(${x}px, ${y}px)`;
  }
  hideTip() {
    this.tip.classList.remove('on');
  }
}

function toggle(key, ic, tip, on) {
  return `<button class="rl-btn rl-toggle ${on ? 'on' : ''}" data-key="${key}" data-tip="${tip} ${on ? '(on)' : '(off)'}">${icon(ic)}</button>`;
}

/** Small radar of a genome's 8 weights (normalised to each gene's range): a brain's "fingerprint". */
function radar(mean) {
  const n = GENES.length;
  const pts = GENES.map((g, i) => {
    const t = Math.max(0.08, Math.min(1, ((mean?.[i] ?? 0) - g.min) / (g.max - g.min)));
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    return `${(12 + Math.cos(a) * 9 * t).toFixed(2)},${(12 + Math.sin(a) * 9 * t).toFixed(2)}`;
  }).join(' ');
  const ring = GENES.map((_, i) => {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    return `${(12 + Math.cos(a) * 9).toFixed(2)},${(12 + Math.sin(a) * 9).toFixed(2)}`;
  }).join(' ');
  return `<svg class="ic radar" viewBox="0 0 24 24" aria-hidden="true"><polygon points="${ring}" fill="none" stroke="currentColor" stroke-opacity=".2"/><polygon points="${pts}" fill="currentColor" fill-opacity=".25" stroke="currentColor" stroke-width="1.2"/></svg>`;
}
