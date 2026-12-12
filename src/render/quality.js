// Automatic quality for weaker GPUs (phones, tablets).
//
// Two levers:
//   1. Unit capacity, fixed when the game loads (it sizes the GPU unit textures). Touch devices
//      get the 'mobile' tier (CONFIG.unitTiers.mobile) unless ?tier= says otherwise. This caps
//      how many units the player can buy, so it changes the game a little on phones.
//   2. Render resolution, adjusted while playing. The governor watches the frame rate and lowers
//      the pixel ratio in steps when frames are slow, raises it again when there is headroom. If
//      a lower resolution does not make frames faster (the simulation, not drawing, is the
//      bottleneck), it puts the resolution back and stops trying to lower it.
//
// URL: ?quality=auto (default) | mobile | high. 'high' turns both levers off (desktop behaviour).
// Unmeasured: none of the numbers below were tuned on a real phone (only headless emulation).

import { CONFIG } from '../config.js';

export function detectProfile(param) {
  if (param === 'high' || param === 'mobile') return param;
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const uaMobile = (navigator.userAgentData && navigator.userAgentData.mobile) || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  // iPadOS reports a desktop Mac user agent; touch points give it away.
  const ipad = /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
  return coarse && (uaMobile || ipad) ? 'mobile' : 'high';
}

export class Quality {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {'mobile'|'high'} profile
   */
  constructor(renderer, profile) {
    const q = CONFIG.quality[profile] || CONFIG.quality.high;
    this.renderer = renderer;
    this.profile = profile;
    this.tier = q.tier;
    this.maxRatio = Math.min(q.maxPixelRatio, window.devicePixelRatio || 1);
    this.minRatio = Math.min(this.maxRatio, q.minPixelRatio);
    this.adaptive = q.adaptive;
    this.ratio = this.maxRatio;
    this.lowerBlocked = false; // set once lowering resolution was shown not to help
    this.window = { t: 0, frames: 0 };
    this.trial = null; // { from, fpsBefore } while judging a step down
    this.goodWindows = 0;
    this.history = []; // for tests and the console: { at, ratio, fps, why }
    this.apply();
  }

  apply() {
    this.renderer.setPixelRatio(this.ratio);
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
  }

  setRatio(r, fps, why) {
    r = Math.max(this.minRatio, Math.min(this.maxRatio, Math.round(r * 100) / 100));
    if (r === this.ratio) return false;
    this.history.push({ at: Math.round(performance.now()), from: this.ratio, ratio: r, fps: Math.round(fps), why });
    this.ratio = r;
    this.apply();
    return true;
  }

  /**
   * Call once per frame with the real frame time. `busy` = false while nothing animates much
   * (e.g. the lobby screen) so idle frames do not count.
   */
  frame(dt, busy = true) {
    if (!this.adaptive || !busy || dt <= 0 || dt > 0.5 || document.hidden) return;
    const w = this.window;
    w.t += dt;
    w.frames++;
    if (w.t < 2) return;
    const fps = w.frames / w.t;
    w.t = 0;
    w.frames = 0;
    const q = CONFIG.quality;

    if (this.trial) {
      // Did the last step down help? If not, drawing is not the bottleneck: undo and stop.
      const t = this.trial;
      this.trial = null;
      if (fps < t.fpsBefore * 1.08) {
        this.setRatio(t.from, fps, 'no gain, restored');
        this.lowerBlocked = true;
        return;
      }
    }
    if (fps < q.lowFps && !this.lowerBlocked && this.ratio > this.minRatio) {
      const from = this.ratio;
      if (this.setRatio(this.ratio * q.stepDown, fps, 'slow')) this.trial = { from, fpsBefore: fps };
      this.goodWindows = 0;
    } else if (fps > q.highFps && this.ratio < this.maxRatio) {
      if (++this.goodWindows >= 3) {
        this.goodWindows = 0;
        this.setRatio(this.ratio * q.stepUp, fps, 'headroom');
      }
    } else this.goodWindows = 0;
  }
}
