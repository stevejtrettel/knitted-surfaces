/**
 * House style for gallery demos (stevejtrettel.site): the site's palette and
 * type, a title block, one pill bar for controls, and OKLCH inks.
 *
 * Copied from ~/Code/elliptic-curve-viz/demos/_gallery/house.ts and trimmed to
 * what this repo's renderer needs: the studio presets there are replaced by
 * `stage.ts` here, and the lattice texture is dropped (tubes carry no texture).
 * Site tokens: warm paper #F7F5F0, soft ink, steel-blue accent; EB Garamond for
 * words, IBM Plex Sans for UI.
 */
import * as THREE from 'three';

export type Look = 'paper' | 'dark';

export const lookFromUrl = (): Look => (new URLSearchParams(location.search).get('look') === 'dark' ? 'dark' : 'paper');

const PALETTE = {
  paper: { bg: '#f7f5f0', ink: '#2c2c2c', secondary: '#6b6b6b', accent: '#3d5a80', border: '#ddd9d2', card: 'rgba(247,245,240,0.8)', onAccent: '#fff' },
  dark: { bg: '#1e1d1b', ink: '#d5d3cf', secondary: '#9a9894', accent: '#7a9abb', border: '#383735', card: 'rgba(30,29,27,0.72)', onAccent: '#1e1d1b' },
};

export const palette = (look: Look) => PALETTE[look];

/** Fonts, base CSS, and the shared component classes (.g-title, .g-bar, .g-chip, …). */
export function installHouseStyle(look: Look): void {
  const p = palette(look);
  const fonts = document.createElement('link');
  fonts.rel = 'stylesheet';
  fonts.href = 'https://fonts.googleapis.com/css2?family=EB+Garamond:ital,wght@0,400;0,500;1,400&family=IBM+Plex+Sans:wght@400;500&display=swap';
  document.head.appendChild(fonts);

  const css = document.createElement('style');
  css.textContent = `
    body { margin: 0; overflow: hidden; background: ${p.bg}; }
    canvas { display: block; touch-action: none; }
    .g-title { position: fixed; left: 28px; top: 24px; color: ${p.ink}; pointer-events: none; }
    .g-title h1 { margin: 0; font: 500 22px/1.2 'EB Garamond', Georgia, serif; letter-spacing: 0.01em; }
    .g-title p { margin: 4px 0 0; font: italic 16px/1.35 'EB Garamond', Georgia, serif; color: ${p.secondary}; max-width: 32ch; }
    .g-card { background: ${p.card}; backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); border: 1px solid ${p.border}; }
    .g-bar { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 10px; padding: 8px 14px; border-radius: 999px; white-space: nowrap;
      font: 400 13px/1 'IBM Plex Sans', 'Helvetica Neue', sans-serif; color: ${p.ink}; }
    .g-group { display: flex; align-items: center; gap: 2px; }
    .g-chip { border: 0; background: none; font: inherit; color: ${p.secondary}; padding: 6px 10px; border-radius: 999px; cursor: pointer; }
    .g-chip:hover { color: ${p.ink}; }
    .g-chip.on { color: ${p.onAccent}; background: ${p.accent}; }
    .g-chip:disabled { opacity: 0.35; cursor: default; color: ${p.secondary}; }
    .g-sep { width: 1px; height: 18px; background: ${p.border}; }
    .g-select { -webkit-appearance: none; appearance: none; border: 0; background: none; font: inherit; color: ${p.ink};
      padding: 6px 22px 6px 10px; border-radius: 999px; cursor: pointer;
      background-image: linear-gradient(45deg, transparent 50%, ${p.secondary} 50%), linear-gradient(135deg, ${p.secondary} 50%, transparent 50%);
      background-position: calc(100% - 11px) 52%, calc(100% - 7px) 52%; background-size: 4px 4px; background-repeat: no-repeat; }
    .g-select:focus { outline: none; }
    .g-select option { color: #2c2c2c; }
    .g-label { color: ${p.secondary}; font-size: 12px; }
    .g-status { position: fixed; right: 28px; top: 28px; font: 400 12px/1 'IBM Plex Sans', 'Helvetica Neue', sans-serif;
      color: ${p.secondary}; pointer-events: none; transition: opacity 0.4s; }
    @media (max-width: 640px) {
      .g-bar { flex-wrap: wrap; justify-content: center; border-radius: 16px; width: calc(100% - 32px); box-sizing: border-box; bottom: 16px; white-space: normal; row-gap: 4px; }
      .g-bar .g-sep { display: none; }
      .g-title { left: 16px; top: 16px; right: 16px; }
      .g-status { right: 16px; top: auto; bottom: 150px; } }
  `;
  document.head.appendChild(css);
}

export function addTitle(title: string, caption: string): void {
  const el = document.createElement('div');
  el.className = 'g-title';
  const h = document.createElement('h1');
  h.textContent = title;
  const c = document.createElement('p');
  c.textContent = caption;
  el.append(h, c);
  document.body.appendChild(el);
}

/** The bottom pill bar; append controls to it. */
export function addBar(): HTMLDivElement {
  const bar = document.createElement('div');
  bar.className = 'g-bar g-card';
  document.body.appendChild(bar);
  return bar;
}

export function addSep(bar: HTMLElement): void {
  const s = document.createElement('span');
  s.className = 'g-sep';
  bar.appendChild(s);
}

/**
 * A group of mutually exclusive chips. Returns a handle to read, set, and
 * enable/disable individual options.
 */
export interface ChipGroup<T extends string> {
  value: T;
  set(v: T): void;
  enable(v: T, on: boolean): void;
}

export function chipGroup<T extends string>(
  bar: HTMLElement,
  options: { value: T; label: string }[],
  initial: T,
  onChange: (v: T) => void,
): ChipGroup<T> {
  const wrap = document.createElement('span');
  wrap.className = 'g-group';
  bar.appendChild(wrap);
  const buttons = new Map<T, HTMLButtonElement>();
  const handle: ChipGroup<T> = {
    value: initial,
    set(v) {
      handle.value = v;
      for (const [k, b] of buttons) b.classList.toggle('on', k === v);
    },
    enable(v, on) { const b = buttons.get(v); if (b) b.disabled = !on; },
  };
  for (const o of options) {
    const b = document.createElement('button');
    b.className = 'g-chip';
    b.textContent = o.label;
    b.addEventListener('click', () => { if (handle.value !== o.value) { handle.set(o.value); onChange(o.value); } });
    buttons.set(o.value, b);
    wrap.appendChild(b);
  }
  handle.set(initial);
  return handle;
}

export function selectBox<T extends string>(
  bar: HTMLElement,
  options: { value: T; label: string }[],
  initial: T,
  onChange: (v: T) => void,
): HTMLSelectElement {
  const sel = document.createElement('select');
  sel.className = 'g-select';
  for (const o of options) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    sel.appendChild(opt);
  }
  sel.value = initial;
  sel.addEventListener('change', () => onChange(sel.value as T));
  bar.appendChild(sel);
  return sel;
}

/**
 * An OKLCH ink as a three.js colour (linear working space), for materials —
 * three's CSS parser does not read oklch(). Out-of-gamut channels are clamped.
 */
export function oklchColor(L: number, C: number, h: number): THREE.Color {
  const hr = (h * Math.PI) / 180;
  const a = C * Math.cos(hr), b = C * Math.sin(hr);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return new THREE.Color().setRGB(
    clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    THREE.LinearSRGBColorSpace,
  );
}
