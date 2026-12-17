/**
 * The gallery stage: renderer, camera, lighting and the paper backdrop that both
 * gallery demos share. Replaces the repo's `weaveStudio` (whose lil-panel and
 * studio floor are dev tools) with the site's look:
 *
 *  - paper background, no floor edge — a transparent shadow catcher puts a soft
 *    contact shadow under the piece instead;
 *  - one studio environment, drawn as an equirect (gradient sky + three soft
 *    boxes), used by the raster preview (via PMREM) *and* by the optional path
 *    tracer, so the two agree on where the highlights are;
 *  - ACES tone mapping, slow auto-rotate drift that stops when grabbed;
 *  - render on demand: after the drift stops, frames are only drawn when
 *    something moved.
 *
 * The path tracer is loaded lazily (dynamic import) the first time someone asks
 * for a render, so the page does not pay for it otherwise.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Look } from './house.ts';
import { oklchColor, palette } from './house.ts';

export type Finish = 'enamel' | 'metal' | 'yarn';

/** An ink as OKLCH [L, C, h]. */
export type Ink = [number, number, number];

/** The house inks for strands: indigo, copper, verdigris (a metal and its patina). */
export const INKS: Ink[] = [
  [0.40, 0.09, 250],   // indigo
  [0.56, 0.12, 45],    // copper
  [0.62, 0.08, 175],   // verdigris
];

/**
 * A strand material in one ink. Enamel is a coloured glaze under a hard clear
 * coat; metal is the ink as an anodized tint on polished metal (lifted, since a
 * dark metal reads black); yarn is matte with sheen, and is plied by the caller.
 */
export function inkMaterial(finish: Finish, ink: Ink, look: Look): THREE.MeshPhysicalMaterial {
  const [L, C, h] = ink;
  const lift = look === 'dark' ? 0.04 : 0;
  if (finish === 'metal') {
    return new THREE.MeshPhysicalMaterial({
      color: oklchColor(Math.min(0.86, L + 0.16 + lift), C * 0.85, h),
      metalness: 1, roughness: 0.26, clearcoat: 0.35, clearcoatRoughness: 0.12,
    });
  }
  if (finish === 'yarn') {
    return new THREE.MeshPhysicalMaterial({
      color: oklchColor(L + lift, C, h),
      metalness: 0, roughness: 0.82,
      sheen: 1, sheenRoughness: 0.45, sheenColor: oklchColor(Math.min(0.95, L + 0.25), C * 0.6, h),
    });
  }
  return new THREE.MeshPhysicalMaterial({
    color: oklchColor(L + lift, C, h),
    metalness: 0, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.05,
  });
}

/** Gradient sky + soft boxes, as a float equirect. */
function studioEquirect(look: Look): THREE.DataTexture {
  const W = 512, H = 256;
  const data = new Float32Array(W * H * 4);
  const top = look === 'dark' ? [0.22, 0.22, 0.24] : [0.62, 0.62, 0.63];
  const bottom = look === 'dark' ? [0.03, 0.03, 0.035] : [0.2, 0.19, 0.18];
  // soft boxes: [azimuth, elevation, half-width, half-height, intensity] (radians)
  const boxes: [number, number, number, number, number][] = [
    [0.7, 0.7, 0.42, 0.24, 14],
    [-2.2, 0.4, 0.3, 0.3, 6],
    [2.5, 0.15, 0.7, 0.06, 5],
    [-0.6, 1.35, 0.9, 0.12, 4],
  ];
  for (let j = 0; j < H; j++) {
    const elev = Math.PI / 2 - (j + 0.5) / H * Math.PI; // +π/2 at the top row
    const t = Math.pow(Math.max(0, Math.min(1, (elev / (Math.PI / 2) + 1) / 2)), 1.6);
    for (let i = 0; i < W; i++) {
      const az = ((i + 0.5) / W) * 2 * Math.PI - Math.PI;
      let r = bottom[0] + (top[0] - bottom[0]) * t;
      let g = bottom[1] + (top[1] - bottom[1]) * t;
      let b = bottom[2] + (top[2] - bottom[2]) * t;
      for (const [a0, e0, hw, hh, k] of boxes) {
        let da = Math.abs(az - a0);
        if (da > Math.PI) da = 2 * Math.PI - da;
        const fx = Math.max(0, 1 - Math.pow(da / hw, 6));
        const fy = Math.max(0, 1 - Math.pow(Math.abs(elev - e0) / hh, 6));
        const f = fx * fy * k;
        r += f; g += f; b += f * 0.97;
      }
      const o = (j * W + i) * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 1;
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.FloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.flipY = true;
  tex.needsUpdate = true;
  return tex;
}

export interface Stage {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  /** The piece lives here; replace its children on rebuild. */
  root: THREE.Group;
  /** Ask for a redraw (and shadow refresh) after the scene changed. */
  invalidate(shadows?: boolean): void;
  /** Place the shadow catcher just under the current piece. */
  groundAt(y: number, size: number): void;
  /** Frame a bounding sphere from a direction (unit vector), filling `fill` of the short side. */
  frame(center: THREE.Vector3, radius: number, dir: THREE.Vector3, fill?: number): void;
  /** Toggle the path tracer; resolves to the new state. */
  setRendering(on: boolean): Promise<boolean>;
  readonly rendering: boolean;
  onRenderingChange?: (on: boolean) => void;
  start(): void;
}

export function createStage(look: Look, opts: { status?: HTMLElement } = {}): Stage {
  const P = palette(look);
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = look === 'dark' ? 1.0 : 0.95;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(P.bg);

  const equirect = studioEquirect(look);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envMap = pmrem.fromEquirectangular(equirect).texture;
  pmrem.dispose();
  scene.environment = envMap;
  scene.environmentIntensity = look === 'dark' ? 0.9 : 0.85;
  // Diffuse fill from the paper itself: warm from below, cool-white above.
  const hemi = new THREE.HemisphereLight(0xffffff, look === 'dark' ? 0x2a2826 : 0xe6dfd2, look === 'dark' ? 0.5 : 0.9);
  scene.add(hemi);

  const key = new THREE.DirectionalLight(0xffffff, look === 'dark' ? 1.6 : 1.3);
  key.position.set(3, 8, 4);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 6;
  key.shadow.blurSamples = 16;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.02;
  const sc = key.shadow.camera as THREE.OrthographicCamera;
  sc.left = sc.bottom = -6; sc.right = sc.top = 6; sc.near = 0.5; sc.far = 30;
  scene.add(key, key.target);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.ShadowMaterial({ opacity: look === 'dark' ? 0.35 : 0.13 }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const root = new THREE.Group();
  scene.add(root);

  const camera = new THREE.PerspectiveCamera(32, window.innerWidth / window.innerHeight, 0.05, 200);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.45;
  controls.addEventListener('start', () => { controls.autoRotate = false; });

  let dirty = true;
  let shadowsDirty = true;
  let pt: any = null; // WebGLPathTracer, loaded on demand
  let rendering = false;
  let preparing = false;
  let renderTicket = 0;
  const stashed: { m: THREE.MeshPhysicalMaterial; clearcoat: number; roughness: number }[] = [];
  const restore = () => {
    for (const { m, clearcoat, roughness } of stashed) { m.clearcoat = clearcoat; m.roughness = roughness; }
    stashed.length = 0;
    ground.visible = true;
    hemi.visible = true;
    scene.background = new THREE.Color(P.bg);
    scene.environment = envMap;
  };

  const status = opts.status;
  const say = (s: string) => { if (status) { status.textContent = s; status.style.opacity = s ? '1' : '0'; } };

  controls.addEventListener('change', () => {
    dirty = true;
    if (rendering && pt) pt.updateCamera();
  });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    if (rendering && pt) { pt.updateCamera(); }
    dirty = true;
  });

  const stage: Stage = {
    renderer, scene, camera, controls, root,
    invalidate(shadows = true) {
      dirty = true;
      if (shadows) shadowsDirty = true;
      if (rendering || preparing) void stage.setRendering(false);
    },
    groundAt(y, size) {
      ground.position.y = y;
      ground.scale.set(size, size, 1);
      // fit the shadow camera to the piece
      sc.left = sc.bottom = -size * 0.35; sc.right = sc.top = size * 0.35;
      sc.updateProjectionMatrix();
      key.position.set(0.35 * size, 0.9 * size + y, 0.45 * size);
      key.target.position.set(0, y, 0);
      sc.far = 3 * size;
      shadowsDirty = true;
    },
    frame(center, radius, dir, fill = 0.78) {
      const vfov = (camera.fov * Math.PI) / 180;
      const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
      const fov = Math.min(vfov, hfov);
      const dist = radius / Math.sin((fov * fill) / 2);
      camera.position.copy(center).addScaledVector(dir.clone().normalize(), dist);
      camera.near = dist / 50;
      camera.far = dist * 10;
      camera.updateProjectionMatrix();
      controls.target.copy(center);
      controls.minDistance = dist * 0.3;
      controls.maxDistance = dist * 2.5;
      controls.update();
      dirty = true;
    },
    get rendering() { return rendering; },
    async setRendering(on) {
      if (on === rendering && !preparing) return rendering;
      const ticket = ++renderTicket;
      if (!on) {
        rendering = false;
        preparing = false;
        restore();
        stage.onRenderingChange?.(false);
        say('');
        dirty = true;
        return false;
      }
      controls.autoRotate = false;
      preparing = true;
      say('Preparing render…');
      if (!pt) {
        const [{ WebGLPathTracer }, { GenerateMeshBVHWorker }] = await Promise.all([
          import('three-gpu-pathtracer'),
          import('three-mesh-bvh/worker'),
        ]);
        pt = new WebGLPathTracer(renderer);
        // BVH built off the main thread, so pressing Render never freezes the page.
        pt.setBVHWorker(new GenerateMeshBVHWorker());
        pt.bounces = 6;
        pt.tiles.set(2, 2);
        pt.minSamples = 3;
        pt.renderDelay = 0;
        pt.fadeDuration = 400;
        // Composite over the paper. The tracer's own colour background would be
        // tone-mapped (paper turns grey), so it renders a transparent background
        // and the paper is the clear colour underneath.
        pt.renderToCanvasCallback = (_t: unknown, r: THREE.WebGLRenderer, quad: any) => {
          const auto = r.autoClear;
          r.autoClear = false;
          r.setClearColor(P.bg, 1);
          r.clear();
          const blending = quad.material.blending;
          quad.material.blending = THREE.NormalBlending;
          quad.render(r);
          quad.material.blending = blending;
          r.autoClear = auto;
        };
      }
      if (ticket !== renderTicket) return rendering;
      // Raster-only tricks off: the shadow catcher (the tracer makes real
      // shadows but has no catcher, so the piece floats on paper), the hemisphere
      // fill (the environment does that job), the colour background (see above).
      // The tracer here renders clear-coated materials black, so the coat is
      // folded into the base layer while it runs.
      ground.visible = false;
      hemi.visible = false;
      scene.background = null;
      renderer.setClearColor(P.bg, 1);
      scene.environment = equirect;
      stashed.length = 0;
      root.traverse((o) => {
        const m = (o as THREE.Mesh).material as THREE.MeshPhysicalMaterial | undefined;
        if (!m || !(m as any).isMeshPhysicalMaterial || stashed.some((s) => s.m === m)) return;
        stashed.push({ m, clearcoat: m.clearcoat, roughness: m.roughness });
        if (m.clearcoat > 0) {
          m.roughness = m.metalness > 0.5 ? m.roughness : Math.min(m.roughness, 0.14);
          m.clearcoat = 0;
        }
      });
      await pt.setSceneAsync(scene, camera);
      if (ticket !== renderTicket) return rendering;
      preparing = false;
      rendering = true;
      return true;
    },
    start() {
      const loop = () => {
        requestAnimationFrame(loop);
        const moved = controls.update();
        if (rendering && pt) {
          pt.renderSample();
          const n = Math.floor(pt.samples);
          say(n < 400 ? `Rendering · ${n} samples` : `Rendered · ${n} samples`);
          if (n >= 400) pt.pausePathTracing = true; else pt.pausePathTracing = false;
          return;
        }
        if (!(moved || dirty)) return;
        if (shadowsDirty) { renderer.shadowMap.needsUpdate = true; shadowsDirty = false; }
        renderer.render(scene, camera);
        dirty = false;
      };
      requestAnimationFrame(loop);
    },
  };
  return stage;
}

/** The optional path-trace toggle, as one chip on the bar. */
export function addRenderChip(bar: HTMLElement, stage: Stage): void {
  const btn = document.createElement('button');
  btn.className = 'g-chip';
  btn.textContent = 'Render';
  btn.title = 'Path trace this view; click again for the live view';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const on = await stage.setRendering(!stage.rendering);
    btn.disabled = false;
    btn.classList.toggle('on', on);
  });
  stage.onRenderingChange = (on) => btn.classList.toggle('on', on);
  bar.appendChild(btn);
}
