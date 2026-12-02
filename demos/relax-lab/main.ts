/**
 * Relaxation Lab
 *
 * A test bed for `src/relax/`, because on a full garment the pass is impossible
 * to judge: it either finds nothing to do, or moves a hundred thousand points a
 * fraction of a millimetre each. Here you can turn the fabric down to two linked
 * rings, watch the drawn yarn as a ghost so every displacement is visible against
 * it, see the contacts the solver found drawn as red bars, and step the solve.
 *
 * Any model × any knit × any yarn thickness, because the interesting question is
 * never "does relaxation work" but "which of these three regimes am I in":
 *
 *   nothing touching   — no red bars; only regularization moves anything
 *   contact            — bars appear, the fabric settles against itself
 *   too fat to fit     — bars everywhere, overlap that will not come out
 *
 * Yarn thickness is set as a FRACTION OF CELL SIZE, so those regimes sit at the
 * same slider positions whatever the model or the resolution.
 */

import * as THREE from 'three';
import { createScene } from '@/scene/createScene.ts';
import { studioScene } from '@/scene/scenes/studio.ts';
import { ControlPanel, Tab, type ButtonHandle } from '@/scene/panel.ts';
import { addScreenshotControl } from '@/scene/screenshot.ts';
import { attachPermalink } from '@/scene/permalink.ts';
import { makeTriangleGrid } from '@/geometry/triangleGrid.ts';
import { makeParametricMesh, type Domain, type Parametric } from '@/geometry/parametric.ts';
import { gridMap, revolutionMap, profiles, evenProfile } from '@/geometry/maps.ts';
import { analyze } from '@/weave/routing/analyze.ts';
import { generateStrands } from '@/weave/generateStrands.ts';
import { applyWidth } from '@/weave/radius.ts';
import { constantWidth } from '@/weave/width.ts';
import { buildPatternControls, type PatternControls } from '@/weave/patterns/index.ts';
import { makeStrandTubes } from '@/output/tubes.ts';
import { makeStrandLines } from '@/output/lines.ts';
import { removeStrandGroup } from '@/output/cleanup.ts';
import { createRelaxSession, type RelaxSession } from '@/relax/index.ts';
import type { CellType, Geometry, ParsedMesh } from '@/geometry/types.ts';
import type { Analysis, WeaveResult } from '@/weave/types.ts';

/** Wrapping directions need even counts or the 2-colouring picks up a defect. */
const even = (n: number) => Math.max(2, n - (n % 2));

/** A cylinder, which `maps.ts` has no profile for — the simplest curved model. */
const cylinder = evenProfile((t) => ({ r: 0.75, y: t * 1.6 - 0.8 }));

interface Model {
  id: string;
  label: string;
  map: (n: number) => Parametric;
  domain: (n: number) => Domain;
}

/**
 * `n` is the resolution slider. The flat patch GROWS with n so its cells stay one
 * size — at n = 1 with triangle cells and chain mail, that is exactly two linked
 * rings. The closed models keep their size and subdivide instead, which is why
 * yarn is specified relative to a cell rather than in world units.
 */
const MODELS: Model[] = [
  {
    id: 'flat', label: 'Flat patch',
    map: (n) => gridMap(0.9 * n, 0.9 * n),
    domain: (n) => ({ nu: n, nv: n }),
  },
  {
    id: 'cylinder', label: 'Cylinder',
    map: () => revolutionMap(cylinder),
    domain: (n) => ({ nu: even(3 * n), nv: n, wrapU: true }),
  },
  {
    id: 'sphere', label: 'Sphere',
    map: () => revolutionMap(evenProfile(profiles.Sphere.profile)),
    domain: (n) => ({ nu: even(3 * n), nv: n, wrapU: true }),
  },
  {
    id: 'torus', label: 'Torus',
    map: () => revolutionMap(evenProfile(profiles.Torus.profile)),
    domain: (n) => ({ nu: even(3 * n), nv: even(2 * n), wrapU: true, wrapV: true }),
  },
];

const { app } = createScene(studioScene({ floor: { y: -1.6 } }), { antialias: true });
app.camera.position.set(0, 2.4, 3.4);
app.controls.target.set(0, 0, 0);

const yarnMaterial = new THREE.MeshPhysicalMaterial({ color: 0x6aa0ff, roughness: 0.35, metalness: 0.6 });
const yarnLineMaterial = new THREE.LineBasicMaterial({ color: 0x6aa0ff });
const ghostMaterial = new THREE.LineBasicMaterial({ color: 0x555560 });
const contactMaterial = new THREE.LineBasicMaterial({ color: 0xff4d5a });

let modelId = MODELS[0].id;
let cellType: CellType = 'tri';
let resolution = 2;
// Just into the regime where things touch: below ~0.06 of a cell nothing does,
// and much above ~0.15 the yarn is thicker than the pattern can hold.
let yarnFraction = 0.1;
let regularize = 0.7;
let surfacePull = 0.5;
let slack = 1;
let substeps = 4;
let iterations = 3;
let showGhost = true;
let showContacts = true;
let showTubes = true;

let drawn: WeaveResult | null = null;
let analysis: Analysis | null = null;
let session: RelaxSession | null = null;
/** Animation-frame handle while a long run is in progress; 0 when idle. */
let running = 0;
// Declared here, assigned with the other controls below: `stopRun` runs during
// the first rebuild, and a `const` declared further down would still be in its
// temporal dead zone — which `?.` does not protect against.
let runButton: ButtonHandle | null = null;
let radius = 0.05;
let steps = 0;
let lastMs = 0;
let yarnGroup: THREE.Group | null = null;
let ghostGroup: THREE.Group | null = null;
let contactGroup: THREE.Group | null = null;

const panel = new ControlPanel({ title: 'Relax Lab' });
const fabricTab = panel.tab('Fabric');
const solveTab = panel.tab('Solve');

/** Mean edge length — the scale everything about the yarn is expressed in. */
function meanEdge(mesh: ParsedMesh): number {
  let total = 0, count = 0;
  for (const f of mesh.faces) {
    for (let i = 0; i < f.length; i++) {
      total += mesh.vertices[f[i]].distanceTo(mesh.vertices[f[(i + 1) % f.length]]);
      count++;
    }
  }
  return count > 0 ? total / count : 1;
}

function buildGeometry(): Geometry {
  const model = MODELS.find((m) => m.id === modelId) ?? MODELS[0];
  const domain = model.domain(resolution);
  const map = model.map(resolution);
  return {
    cellType,
    mesh: cellType === 'tri' ? makeTriangleGrid(map, domain) : makeParametricMesh(map, domain),
  };
}

/** Knit the fabric, then start a fresh relaxation session over it. */
function rebuild(): void {
  const geometry = buildGeometry();
  const pattern = patternControls.pattern;
  radius = yarnFraction * meanEdge(geometry.mesh);
  const width = constantWidth(radius);
  analysis = analyze(geometry, pattern, { width, clearance: 0.15 });
  drawn = applyWidth(generateStrands(analysis, pattern, patternControls.options), width);
  session = createRelaxSession(drawn, analysis, {
    substeps, iterations, regularize, surfacePull, slack,
  });
  stopRun();
  steps = 0;
  lastMs = 0;
  redraw();
}

function step(times = 1): void {
  if (!session) return;
  let ms = 0;
  for (let i = 0; i < times; i++) {
    ms += session.step().ms;
    steps += substeps;
  }
  lastMs = ms;
  redraw();
}

/**
 * A long solve, one chunk per animation frame.
 *
 * This is literally the Step button pressed repeatedly, with the browser given a
 * frame between presses: the view keeps rendering, the readout keeps updating,
 * and Stop takes effect on the next frame. A worker would take the solve off the
 * main thread entirely, but a chunk here costs a handful of milliseconds, and
 * yielding between them buys the same responsiveness with none of the
 * serialization, message protocol, or ways to get it subtly wrong.
 */
function startRun(total: number): void {
  if (!session || running) return;
  let done = 0;
  runButton?.setLabel(`Stop (0/${total})`);

  const tick = (): void => {
    if (!session || done >= total) { stopRun(); return; }
    lastMs = session.step(substeps).ms;
    done += substeps;
    steps += substeps;
    redraw();
    runButton?.setLabel(`Stop (${done}/${total})`);
    running = requestAnimationFrame(tick);
  };
  running = requestAnimationFrame(tick);
}

function stopRun(): void {
  if (running) cancelAnimationFrame(running);
  running = 0;
  runButton?.setLabel('Run ×200');
}

function clear(group: THREE.Group | null): null {
  if (group) removeStrandGroup(group);
  return null;
}

function redraw(): void {
  yarnGroup = clear(yarnGroup);
  ghostGroup = clear(ghostGroup);
  contactGroup = clear(contactGroup);
  if (!session || !drawn) return;

  const current = session.result();
  yarnGroup = showTubes
    ? makeStrandTubes(current, { materials: yarnMaterial, tubeRadius: radius })
    : makeStrandLines(current, { materials: yarnLineMaterial });
  app.scene.add(yarnGroup);

  // The drawn fabric, left in place as the thing to compare against.
  if (showGhost) {
    ghostGroup = makeStrandLines(drawn, { materials: ghostMaterial });
    app.scene.add(ghostGroup);
  }

  // Every contact the solver is currently acting on, as a bar between the two
  // samples. No bars means it found nothing to do — which is the single most
  // useful thing to be able to see.
  const contacts = showContacts ? session.contacts() : [];
  if (contacts.length > 0) {
    const points: THREE.Vector3[] = [];
    for (const c of contacts) points.push(c.a, c.b);
    const bars = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(points), contactMaterial);
    bars.frustumCulled = false;
    contactGroup = new THREE.Group();
    contactGroup.add(bars);
    app.scene.add(contactGroup);
  }

  const deepest = contacts.reduce((worst: number, c) => Math.max(worst, c.overlap), 0);
  readout.setLabel(
    `${contacts.length} contacts · overlap ${(1000 * deepest).toFixed(2)}mm · ${steps} substeps · ${lastMs}ms`,
  );
  app.notifyMaterialsChanged();
}

// --- Fabric controls --------------------------------------------------------

fabricTab.dropdown('Model',
  { options: MODELS.map((m) => ({ label: m.label, value: m.id })), value: modelId },
  (v) => { modelId = v; rebuild(); });
fabricTab.dropdown('Cells',
  { options: [{ label: 'Triangle', value: 'tri' }, { label: 'Quad', value: 'quad' }], value: cellType },
  (v) => { cellType = v as CellType; refreshPattern(); rebuild(); });
fabricTab.slider('Resolution', { min: 1, max: 14, step: 1, value: resolution },
  (v) => { resolution = v; rebuild(); });
fabricTab.slider('Yarn / cell', { min: 0.02, max: 0.45, step: 0.005, value: yarnFraction },
  (v) => { yarnFraction = v; rebuild(); });

// The knit picker is rebuilt whenever the cell type changes, exactly as the
// surface demos do — quad and triangle patterns are separate registries.
const patternBox = document.createElement('div');
patternBox.style.cssText = 'display:flex;flex-direction:column;gap:9px;';
fabricTab.page.appendChild(patternBox);
const patternTab = new Tab(patternBox);
let patternControls: PatternControls;
function refreshPattern(): void {
  patternBox.innerHTML = '';
  patternControls = buildPatternControls(patternTab, cellType, {
    value: cellType === 'tri' ? 'chainmail' : 'weave',
    onChange: rebuild,
  });
}
refreshPattern();

fabricTab.toggle('Ghost (drawn)', showGhost, (v) => { showGhost = v; redraw(); });
fabricTab.toggle('Contacts', showContacts, (v) => { showContacts = v; redraw(); });
const tubeToggle = fabricTab.toggle('Tubes', showTubes, (v) => {
  showTubes = v; tubeToggle.setLabel(v ? 'Tubes' : 'Curves'); redraw();
});
addScreenshotControl(app, fabricTab, { filename: 'relax.png' });

// --- Solve controls ---------------------------------------------------------

solveTab.slider('Regularize', { min: 0, max: 1, step: 0.01, value: regularize },
  (v) => { regularize = v; rebuild(); });
solveTab.slider('Surface Pull', { min: 0, max: 1, step: 0.01, value: surfacePull },
  (v) => { surfacePull = v; rebuild(); });
solveTab.slider('Slack', { min: 0.85, max: 1.25, step: 0.01, value: slack },
  (v) => { slack = v; rebuild(); });
solveTab.slider('Substeps/step', { min: 1, max: 16, step: 1, value: substeps },
  (v) => { substeps = v; rebuild(); });
solveTab.slider('Iterations', { min: 1, max: 8, step: 1, value: iterations },
  (v) => { iterations = v; rebuild(); });
solveTab.button('Step', () => step(1));
solveTab.button('Run ×10', () => step(10));
solveTab.button('Run ×50', () => step(50));
solveTab.button('Reset', () => { stopRun(); session?.reset(); steps = 0; redraw(); });
runButton = solveTab.button('Run ×200', () => {
  if (running) stopRun(); else startRun(200);
});
const readout = solveTab.button('—', () => { /* readout only */ });
readout.el.disabled = true;

panel.mount(document.body);
attachPermalink(panel);
rebuild();
app.start();
