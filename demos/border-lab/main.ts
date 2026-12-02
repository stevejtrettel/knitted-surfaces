/**
 * Border Lab
 *
 * The instrument for everything that finishes an edge, with each feature as its
 * own control so it is always clear which one you are looking at:
 *
 *   Selvedge   — closing loose ends: strand ends pair into hairpin arches.
 *                A slider, because the bulge is its one parameter; 0 is off.
 *   Turns      — green markers on every arch the selvedge pass made (legs to
 *                apex), which is exactly what the woven cord threads.
 *   Border     — none / plain ring / woven cord, the two finishes side by side.
 *   Settle     — the tension relax: the cord (gold) pulls taut against the
 *                pinned fabric until contact stops it. Unpin to run the joint
 *                solve and watch the fabric yield too.
 *
 * The readout is never silent: it reports the arch count, how many the cord
 * threads, how many eyes were too narrow, and what the settle solve did.
 */

import * as THREE from 'three';
import { createScene } from '@/scene/createScene.ts';
import { studioScene } from '@/scene/scenes/studio.ts';
import { ControlPanel, Tab } from '@/scene/panel.ts';
import { addScreenshotControl, addThumbnailControl } from '@/scene/screenshot.ts';
import { attachPermalink } from '@/scene/permalink.ts';
import { makeTriangleGrid } from '@/geometry/triangleGrid.ts';
import { makeParametricMesh, type Domain, type Parametric } from '@/geometry/parametric.ts';
import { gridMap, revolutionMap, evenProfile } from '@/geometry/maps.ts';
import { analyze } from '@/weave/routing/analyze.ts';
import { generateStrands } from '@/weave/generateStrands.ts';
import { applyWidth } from '@/weave/radius.ts';
import { constantWidth } from '@/weave/width.ts';
import { joinSelvedges, type SelvedgeTurn } from '@/weave/selvedge.ts';
import { buildBorder } from '@/weave/border.ts';
import { buildWovenBorder, type WovenBorderStats } from '@/weave/wovenBorder.ts';
import { buildPatternControls, type PatternControls } from '@/weave/patterns/index.ts';
import { relaxBorder, relaxStrands } from '@/relax/index.ts';
import { makeStrandTubes } from '@/output/tubes.ts';
import { makeStrandLines } from '@/output/lines.ts';
import { removeStrandGroup } from '@/output/cleanup.ts';
import type { Analysis, WeaveResult } from '@/weave/types.ts';
import type { CellType, Geometry, ParsedMesh } from '@/geometry/types.ts';

const even = (n: number) => Math.max(2, n - (n % 2));
const cylinder = evenProfile((t) => ({ r: 0.75, y: t * 1.6 - 0.8 }));

interface Model { id: string; label: string; map: (n: number) => Parametric; domain: (n: number) => Domain }
/** Only models with an edge to finish — that is the whole subject here. */
const MODELS: Model[] = [
  { id: 'flat', label: 'Flat patch', map: (n) => gridMap(0.9 * n, 0.9 * n), domain: (n) => ({ nu: n, nv: n }) },
  { id: 'cylinder', label: 'Cylinder', map: () => revolutionMap(cylinder), domain: (n) => ({ nu: even(3 * n), nv: n, wrapU: true }) },
];

const { app } = createScene(studioScene({ floor: { y: -1.6 } }), { antialias: true });
app.camera.position.set(0, 2.4, 3.4);
app.controls.target.set(0, 0, 0);

const yarnMaterial = new THREE.MeshPhysicalMaterial({ color: 0x8a8f9a, roughness: 0.5, metalness: 0.3 });
const yarnLineMaterial = new THREE.LineBasicMaterial({ color: 0x8a8f9a });
const cordMaterial = new THREE.MeshPhysicalMaterial({ color: 0xc9a24a, roughness: 0.3, metalness: 0.8 });
const cordLineMaterial = new THREE.LineBasicMaterial({ color: 0xc9a24a });
const turnMaterial = new THREE.LineBasicMaterial({ color: 0x2faa5f });
const ghostMaterial = new THREE.LineBasicMaterial({ color: 0x555560 });

let modelId = 'flat';
let cellType: CellType = 'quad';
let resolution = 4;
let yarnFraction = 0.08;
let selvedge = 0.6;
let showTurns = true;
let borderStyle: 'none' | 'plain' | 'woven' = 'woven';
let cordScale = 1.3;
let pinFabric = true;
let showTubes = true;

let geometry: Geometry | null = null;
let analysis: Analysis | null = null;
let fabric: WeaveResult | null = null;
let turns: SelvedgeTurn[] = [];
let cord: WeaveResult | null = null;
/** The settled cord (and, for the joint solve, settled fabric); null = drawn. */
let settled: { cord: WeaveResult; fabric: WeaveResult | null } | null = null;
let radius = 0.05;
let note = '';

let fabricGroup: THREE.Group | null = null;
let cordGroup: THREE.Group | null = null;
let turnsGroup: THREE.Group | null = null;
let ghostGroup: THREE.Group | null = null;

const panel = new ControlPanel({ title: 'Border Lab' });
const fabricTab = panel.tab('Fabric');
const borderTab = panel.tab('Border');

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

/** Rebuild everything from the sliders: fabric → selvedge → cord. */
function rebuild(): void {
  const model = MODELS.find((m) => m.id === modelId) ?? MODELS[0];
  geometry = {
    cellType,
    mesh: cellType === 'tri'
      ? makeTriangleGrid(model.map(resolution), model.domain(resolution))
      : makeParametricMesh(model.map(resolution), model.domain(resolution)),
  };
  radius = yarnFraction * meanEdge(geometry.mesh);
  const width = constantWidth(radius);
  const pattern = patternControls.pattern;
  analysis = analyze(geometry, pattern, { width, clearance: 0.15 });

  // Selvedge — its own feature, its own slider. At 0 the fabric keeps its raw
  // cut ends and there are no arches for a woven cord to thread.
  turns = [];
  let result = generateStrands(analysis, pattern, patternControls.options);
  if (selvedge > 0) result = joinSelvedges(result, analysis, { bulge: selvedge, turns });
  fabric = applyWidth(result, width);

  // Border — a separate feature again. The plain ring never touches the fabric;
  // the woven cord threads the arches the selvedge just made.
  const stats: WovenBorderStats = { placed: 0, narrow: 0, loops: 0 };
  cord = borderStyle === 'none' ? null
    : borderStyle === 'plain' ? buildBorder(geometry, { inset: 0.1 * meanEdge(geometry.mesh) })
    : buildWovenBorder(geometry, turns, { railRadius: cordScale * radius, fabric, stats });

  note = `${turns.length} arches` + (
    borderStyle === 'none' ? '' :
    borderStyle === 'plain' ? ' · plain ring' :
    !cord ? ' · no cord: the mesh has no boundary'
    : stats.placed > 0 ? ` · cord threads ${stats.placed}` + (stats.narrow > 0 ? ` (${stats.narrow} too narrow)` : '')
    : turns.length === 0 ? ' · cord runs flat: no arches to thread (selvedge 0, or a stitch with no loose ends)'
    : stats.narrow > 0 ? ` · cord runs flat: all ${stats.narrow} eyes too narrow — thinner yarn`
    : ' · cord runs flat: too few arches on any one loop');

  settled = null;
  redraw();
}

/** The tension solve: cord against pinned fabric, or the joint solve unpinned. */
function settle(): void {
  if (!cord || !fabric || !analysis || borderStyle !== 'woven') return;
  if (pinFabric) {
    const r = relaxBorder(cord, fabric, analysis, { substeps: 16 });
    settled = r.applied ? { cord: r.result, fabric: null } : null;
    note = r.applied
      ? `settled: ${r.report.ms}ms · ${r.report.contacts} contacts · overlap ${(1000 * r.report.penetration).toFixed(2)}mm`
      : 'settle rejected: ' + (r.report.finite ? 'topology or overlap gate' : 'diverged');
  } else {
    // Joint solve: fabric free too. The combined result splits back apart.
    const combined: WeaveResult = {
      strands: [...fabric.strands, ...cord.strands],
      strandRadii: [...fabric.strandRadii, ...cord.strandRadii],
      strandFamilies: [...fabric.strandFamilies, ...cord.strandFamilies],
      strandClosed: [...fabric.strandClosed, ...cord.strandClosed],
    };
    const r = relaxStrands(combined, analysis, { substeps: 16, slack: 1, surfaceCorridor: true });
    const cut = fabric.strands.length;
    settled = r.applied
      ? {
          cord: {
            strands: r.result.strands.slice(cut),
            strandRadii: r.result.strandRadii.slice(cut),
            strandFamilies: r.result.strandFamilies.slice(cut) as WeaveResult['strandFamilies'],
            strandClosed: r.result.strandClosed.slice(cut),
          },
          fabric: {
            strands: r.result.strands.slice(0, cut),
            strandRadii: r.result.strandRadii.slice(0, cut),
            strandFamilies: r.result.strandFamilies.slice(0, cut) as WeaveResult['strandFamilies'],
            strandClosed: r.result.strandClosed.slice(0, cut),
          },
        }
      : null;
    note = r.applied
      ? `joint solve: ${r.report.ms}ms · ${r.report.contacts} contacts`
      : 'joint solve rejected';
  }
  redraw();
}

function clear(group: THREE.Group | null): null {
  if (group) removeStrandGroup(group);
  return null;
}

function redraw(): void {
  fabricGroup = clear(fabricGroup);
  cordGroup = clear(cordGroup);
  turnsGroup = clear(turnsGroup);
  ghostGroup = clear(ghostGroup);
  if (!fabric) return;

  const fabricNow = settled?.fabric ?? fabric;
  fabricGroup = showTubes
    ? makeStrandTubes(fabricNow, { materials: yarnMaterial, tubeRadius: radius })
    : makeStrandLines(fabricNow, { materials: yarnLineMaterial });
  app.scene.add(fabricGroup);

  const cordNow = settled?.cord ?? cord;
  if (cordNow) {
    cordGroup = showTubes
      ? makeStrandTubes(cordNow, { materials: cordMaterial, tubeRadius: cordScale * radius })
      : makeStrandLines(cordNow, { materials: cordLineMaterial });
    app.scene.add(cordGroup);
    // When showing the settled cord, ghost the drawn one so the tensioning is
    // visible as a displacement rather than a mystery.
    if (settled && cord) {
      ghostGroup = makeStrandLines(cord, { materials: ghostMaterial });
      app.scene.add(ghostGroup);
    }
  }

  // Every selvedge arch as a green tent: leg → apex → leg. This is the thing
  // the woven cord threads, made visible on its own.
  if (showTurns && turns.length > 0) {
    const pts: THREE.Vector3[] = [];
    for (const t of turns) pts.push(t.ends[0], t.apex, t.apex, t.ends[1]);
    const lines = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), turnMaterial);
    lines.frustumCulled = false;
    turnsGroup = new THREE.Group();
    turnsGroup.add(lines);
    app.scene.add(turnsGroup);
  }

  readout.setLabel(note || '—');
  app.notifyMaterialsChanged();
}

// --- Fabric controls --------------------------------------------------------

fabricTab.dropdown('Model', { options: MODELS.map((m) => ({ label: m.label, value: m.id })), value: modelId },
  (v) => { modelId = v; rebuild(); });
fabricTab.dropdown('Cells',
  { options: [{ label: 'Quad', value: 'quad' }, { label: 'Triangle', value: 'tri' }], value: cellType },
  (v) => { cellType = v as CellType; refreshPattern(); rebuild(); });
fabricTab.slider('Resolution', { min: 2, max: 14, step: 1, value: resolution },
  (v) => { resolution = v; rebuild(); });
fabricTab.slider('Yarn / cell', { min: 0.02, max: 0.2, step: 0.005, value: yarnFraction },
  (v) => { yarnFraction = v; rebuild(); });

const patternBox = document.createElement('div');
patternBox.style.cssText = 'display:flex;flex-direction:column;gap:9px;';
fabricTab.page.appendChild(patternBox);
const patternTab = new Tab(patternBox);
let patternControls: PatternControls;
function refreshPattern(): void {
  patternBox.innerHTML = '';
  patternControls = buildPatternControls(patternTab, cellType, {
    value: cellType === 'quad' ? 'weave' : 'triaxial',
    onChange: rebuild,
  });
}
refreshPattern();

const tubeToggle = fabricTab.toggle('Tubes', showTubes, (v) => {
  showTubes = v; tubeToggle.setLabel(v ? 'Tubes' : 'Curves'); redraw();
});
addScreenshotControl(app, fabricTab, { filename: 'border.png' });
addThumbnailControl(app, fabricTab);

// --- Border controls: one feature per control -------------------------------

borderTab.slider('Selvedge (close ends)', { min: 0, max: 1.5, step: 0.05, value: selvedge },
  (v) => { selvedge = v; rebuild(); });
borderTab.toggle('Show turns', showTurns, (v) => { showTurns = v; redraw(); });
borderTab.dropdown('Border', {
  options: [
    { value: 'none', label: 'None' },
    { value: 'plain', label: 'Plain ring' },
    { value: 'woven', label: 'Woven cord' },
  ],
  value: borderStyle,
}, (v) => { borderStyle = v as typeof borderStyle; rebuild(); });
borderTab.slider('Cord width ×', { min: 0.5, max: 2.5, step: 0.05, value: cordScale },
  (v) => { cordScale = v; rebuild(); });
borderTab.button('Settle (tension)', settle);
borderTab.toggle('Pin fabric', pinFabric, (v) => { pinFabric = v; });
borderTab.button('Reset', () => { settled = null; note = note.replace(/settled.*|joint.*/, ''); rebuild(); });
const readout = borderTab.button('—', () => { /* readout only */ });
readout.el.disabled = true;

panel.mount(document.body);
attachPermalink(panel);
rebuild();
app.start();
