// Minimal line icons (24 x 24 viewBox, stroke = currentColor). No text in the HUD; these carry it.

const svg = (body) =>
  `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  energy: svg('<path d="M13 2.5 5.5 13.5h5.5L10 21.5l8-11.5h-5.5z" fill="currentColor" stroke="none"/>'),
  maze: svg('<rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M8 8v8M12 3.5V12M16 8v12.5M12 16h4"/>'),
  units: svg('<circle cx="5.5" cy="8" r="1.6" fill="currentColor" stroke="none"/><circle cx="5.5" cy="16" r="1.6" fill="currentColor" stroke="none"/><circle cx="10" cy="12" r="1.6" fill="currentColor" stroke="none"/><path d="M14 7l5 5-5 5"/>'),
  speed: svg('<path d="M5 6l6 6-6 6M12 6l6 6-6 6"/>'),
  armor: svg('<path d="M12 3l7 3v5.5c0 4.5-3 7.6-7 9.5-4-1.9-7-5-7-9.5V6z"/>'),
  jaws: svg('<path d="M4 7h16l-3 5-2-3-3 5-3-5-2 3z"/><path d="M4 17h16"/>'),
  stamina: svg('<rect x="3" y="7.5" width="16" height="9" rx="2"/><path d="M21 11v2"/><rect x="5.5" y="10" width="7" height="4" rx="0.5" fill="currentColor" stroke="none"/>'),
  voice: svg('<circle cx="6" cy="12" r="1.8" fill="currentColor" stroke="none"/><path d="M10 8.5a5 5 0 0 1 0 7M13.5 5.5a9.5 9.5 0 0 1 0 13"/>'),
};
