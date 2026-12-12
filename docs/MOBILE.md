# Mobile

The game runs on phones and tablets in the browser, portrait or landscape. No build step, no
separate mobile page: the same `index.html` adapts.

## Touch controls

| Gesture | Does |
|---|---|
| Tap a button or plot | Same as a desktop click: buy units or a trait, build or upgrade a generator |
| Press and hold (0.42 s) | Shows the tooltip desktop shows on hover, above the finger. Releasing does not act. |
| One finger drag | Pan |
| Two finger pinch | Zoom around the fingers (also pans with the midpoint) |
| Double tap the maze | Refit the view (keyboard F) |

Code: `src/ui/touch.js` (hold detection, click swallowing after a hold, tooltip placement),
`src/render/cameraControls.js` (pan, pinch, double tap), `src/economy/index.js` (plot taps: a
touch also takes the nearest plot within 24 px, since plots can be ~20 px on a phone).
Hover tooltips ignore touch pointers, and on devices that cannot hover (`(hover: none)`) they
ignore every pointer, because some mobile browsers send compatibility mouse events after a tap.

## Layout

- Viewport: no page zoom or scroll (`user-scalable=no`, `touch-action: none` on the page,
  `overscroll-behavior: none`, iOS `gesturestart` blocked), `viewport-fit=cover` with
  `env(safe-area-inset-*)` on every edge-anchored element (notch, home bar).
- Portrait (width <= 520 px): action bar stays at the bottom with 46 px discs (44 px at <= 360 px);
  the end-run flag moves to the top right.
- Short landscape (height <= 520 px): the action bar becomes a column down the right edge (cost and
  level pips left of each disc), the flag moves to the bottom left, lab and summary shrink to fit.
- The camera frames the maze in the space the HUD leaves free (`controls.insets`, measured from the
  HUD by `hud.insets()`), and reframes on resize or rotation.
- All action buttons are >= 44 px touch targets (checked by `tools/test-mobile.mjs`).

## Quality scaling (`src/render/quality.js`, `CONFIG.quality`)

- Profile `mobile` is picked for coarse-pointer devices with a mobile user agent (or an iPad).
  Override with `?quality=high` or `?quality=mobile`.
- Unit capacity: `mobile` tier, 362 x 362 = 131K units (desktop default 262K). Fixed at load,
  so on phones the swarm can be bought up to half the desktop size.
- Resolution: starts at 1.5x device pixels (desktop 2x). Every 2 s the governor checks the frame
  rate: below 40 fps it lowers the pixel ratio by 20% (down to 0.6x); if that did not speed
  frames up by 8%, drawing was not the bottleneck, so it restores the ratio and stops lowering.
  Above 57 fps for 6 s it raises it 15%. `DNTD.quality.history` logs every change.

## What is not verified

Everything was tested with Chromium phone emulation (iPhone 13, Pixel 7 sizes, touch events
through the DevTools protocol) rendering on SwiftShader. Not tested on a real phone: frame rate,
GPU feature support (the sim needs WebGL2 float render targets, which most phones from the last
few years have, but some older or low-end Android GPUs may not), Safari specifics (the iOS
toolbar resizing the viewport, `gesturestart`), and how the hold delay feels. The quality numbers
are first guesses.
