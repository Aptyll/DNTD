// Touch support shared by the HUD, the run screens and the safe zone.
//
// Desktop shows names and explanations on hover. Touch has no hover, so on touch:
//   - a quick tap acts (build, upgrade, buy), with no tooltip;
//   - press and hold (HOLD_MS without moving) shows the same tooltip the desktop shows on hover,
//     placed above the finger, and the release does NOT act (the click is swallowed);
//   - releasing hides the tooltip.
// Tooltip owners register a resolver: (target, x, y) => true when it showed a tip.
// Owners ignore touch pointers in their own hover handlers (see isTouch).

export const HOLD_MS = 420;
export const TAP_SLOP = 10; // px a finger may wander and still count as a tap or hold

const hoverless = typeof matchMedia === 'function' ? matchMedia('(hover: none)') : { matches: false };

/**
 * True for pointer events that come from a finger or pen, not a mouse. On devices whose primary
 * input cannot hover (phones), every pointer counts as touch: some mobile browsers send
 * compatibility "mouse" pointer events after a tap, which would otherwise pop hover tooltips.
 */
export const isTouch = (e) => !!e && e.pointerType !== undefined && (e.pointerType !== 'mouse' || hoverless.matches);

/** Coarse primary pointer: phones and tablets. */
export const coarsePointer = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

class TouchHold {
  constructor() {
    this.resolvers = [];
    this.hiders = [];
    this.active = null; // { id, x, y, target, timer, held, moved }
    this.pointers = new Set(); // touch pointers currently down (multi-touch = gesture, never a tap)
    this.heldIds = new Set(); // pointer ids whose press became a hold (their tap must not act)
    this.multi = false; // this touch sequence had more than one finger
    if (typeof document === 'undefined') return;

    document.addEventListener('pointerdown', (e) => this.down(e), true);
    document.addEventListener('pointermove', (e) => this.move(e), true);
    document.addEventListener('pointerup', (e) => this.up(e), true);
    document.addEventListener('pointercancel', (e) => this.up(e, true), true);
    // A completed hold must not also click the button under the finger.
    document.addEventListener(
      'click',
      (e) => {
        if (!this.swallowClick) return;
        this.swallowClick = false;
        e.stopImmediatePropagation();
        e.preventDefault();
      },
      true
    );
    // Long-press on Android opens a context menu, on iOS a callout. The hold is ours.
    document.addEventListener('contextmenu', (e) => {
      if (coarsePointer() || this.active) e.preventDefault();
    });
  }

  /** resolver(target, x, y) => boolean: show a tip for this point if you own it. */
  register(resolver, hide) {
    this.resolvers.push(resolver);
    if (hide) this.hiders.push(hide);
  }

  down(e) {
    if (!isTouch(e)) return;
    this.pointers.add(e.pointerId);
    if (this.pointers.size === 1) this.multi = false;
    else {
      this.multi = true;
      this.cancel();
      return;
    }
    this.swallowClick = false;
    const a = { id: e.pointerId, x: e.clientX, y: e.clientY, target: e.target, held: false, moved: false };
    a.timer = setTimeout(() => this.fire(a), HOLD_MS);
    this.active = a;
  }

  move(e) {
    const a = this.active;
    if (!a || e.pointerId !== a.id) return;
    if (!a.held && Math.hypot(e.clientX - a.x, e.clientY - a.y) > TAP_SLOP) {
      a.moved = true;
      clearTimeout(a.timer);
    }
  }

  fire(a) {
    if (this.active !== a || a.moved || this.multi) return;
    for (const r of this.resolvers) {
      if (r(a.target, a.x, a.y)) {
        a.held = true;
        this.heldIds.add(a.id);
        if (navigator.vibrate) navigator.vibrate(8);
        return;
      }
    }
  }

  up(e, cancelled = false) {
    if (!isTouch(e)) return;
    this.pointers.delete(e.pointerId);
    const a = this.active;
    if (a && e.pointerId === a.id) {
      clearTimeout(a.timer);
      if (a.held) {
        this.swallowClick = !cancelled;
        // The flag only needs to outlive this pointerup's own click; clear it soon after.
        setTimeout(() => (this.swallowClick = false), 400);
        this.hideAll();
      }
      this.active = null;
    }
    // Let the same pointerup's other listeners (bubble phase) see wasHold; forget after.
    setTimeout(() => this.heldIds.delete(e.pointerId), 0);
  }

  cancel() {
    if (!this.active) return;
    clearTimeout(this.active.timer);
    if (this.active.held) this.hideAll();
    this.active = null;
  }

  hideAll() {
    for (const h of this.hiders) h();
  }

  /** For tap handlers: should this pointerup be ignored (it ended a hold, or was part of a pinch)? */
  notATap(e) {
    return isTouch(e) && (this.heldIds.has(e.pointerId) || this.multi);
  }
}

export const touchHold = new TouchHold();

/**
 * Where to put a tooltip of size (w, h) for a pointer at (x, y). A finger hides what is under
 * and just below it, so touch tips go well above the finger.
 */
export function placeTip(w, h, x, y, touch) {
  const pad = 8;
  const above = touch ? 56 : 14;
  let px = touch ? x - w / 2 : x + 14;
  px = Math.min(window.innerWidth - w - pad, Math.max(pad, px));
  let py = y - h - above;
  if (py < pad) py = touch ? Math.min(window.innerHeight - h - pad, y + 40) : y + 18;
  return { x: px, y: py };
}
