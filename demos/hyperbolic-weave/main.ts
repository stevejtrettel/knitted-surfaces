/**
 * Hyperbolic weave — a gallery piece.
 *
 * The regular tiling {p,q} of the Poincaré disk, with a fabric traced across its
 * tiles: chain mail or linked corners on the triangle tilings {3,q}, a plain
 * weave on the square tilings {4,q} (each square cut 3×3, so the cloth is finer
 * than the tiling while the tile vertices keep their q-fold symmetry). Tube radius follows the
 * hyperbolic metric (the Poincaré conformal factor 1 − r², via the library's
 * `metricTaper`), so every strand has the same hyperbolic width and the tubes
 * thin toward the boundary circle exactly as the tiles shrink.
 *
 * Path computation is `buildFabric` (src/pipeline.ts) on a mesh from
 * `./tiling.ts`; this file colours, renders and frames.
 *
 * Query: ?pq=4,6&pattern=<chainmail|corners|weave>&finish=<enamel|metal|yarn>&look=dark
 */
import * as THREE from 'three';
import { buildFabric } from '../../src/pipeline.ts';
import { buildBorder } from '../../src/weave/border.ts';
import { makeStrandTubes } from '../../src/output/tubes.ts';
import { removeStrandGroup } from '../../src/output/cleanup.ts';
import { metricTaper } from '../../src/geometry/radiusFields.ts';
import type { CellType, Geometry, ParsedMesh } from '../../src/geometry/types.ts';
import type { Pattern, WeaveResult } from '../../src/weave/types.ts';
import { weavePattern } from '../../src/weave/patterns/weave.ts';
import { chainMailPattern } from '../../src/weave/patterns/chainMail.ts';
import { centralLinkPattern } from '../../src/weave/patterns/cornerWeaves.ts';
import { defaultParams } from '../../src/params.ts';
import { addBar, addSep, chipGroup, installHouseStyle, lookFromUrl, selectBox, type ChipGroup } from '../_gallery/house.ts';
import { addRenderChip, createStage, inkMaterial, INKS, type Finish } from '../_gallery/stage.ts';
import { makePQTiling } from './tiling.ts';

const LOOK = lookFromUrl();
installHouseStyle(LOOK);

const DISK = 2.4;

type PatternId = 'chainmail' | 'corners' | 'weave';
const PATTERNS: Record<PatternId, { label: string; cell: CellType; pattern: Pattern<any>; width: number }> = {
  chainmail: { label: 'Chain mail', cell: 'tri', pattern: chainMailPattern, width: 0.055 },
  corners: { label: 'Linked corners', cell: 'tri', pattern: centralLinkPattern, width: 0.05 },
  weave: { label: 'Weave', cell: 'quad', pattern: weavePattern, width: 0.15 },
};
// The library's other stitches (triquetra, knit, omega) were tried here and
// left out: on these tilings they come out lumpy or tangled rather than woven.
const TRI: PatternId[] = ['chainmail', 'corners'];
const QUAD: PatternId[] = ['weave'];

/**
 * The tilings offered. A square tiling needs q even — its strands run straight
 * through each vertex, which needs opposite edges there ({4,5} has none) — and
 * the corner weaves alternate over/under cleanly only for q even; chain mail
 * works on any triangle tiling.
 */
const OFFERED: [number, number][] = [[3, 7], [3, 8], [3, 10], [4, 6], [4, 8]];
const allowed = (p: number, q: number): PatternId[] => (p === 3 ? (q % 2 ? ['chainmail'] : TRI) : QUAD);

// ── state ───────────────────────────────────────────────────────────────────

const qs = new URLSearchParams(location.search);
const pqFrom = (s: string | null): [number, number] => {
  const m = /^(\d+),(\d+)$/.exec(s ?? '');
  const hit = m && OFFERED.find(([p, q]) => p === +m[1] && q === +m[2]);
  return hit ?? [4, 6];
};
let [P, Q] = pqFrom(qs.get('pq'));
let patternId: PatternId = (Object.keys(PATTERNS) as PatternId[]).includes(qs.get('pattern') as PatternId)
  ? (qs.get('pattern') as PatternId) : 'weave';
if (!allowed(P, Q).includes(patternId)) patternId = allowed(P, Q)[0];
let finish: Finish = (['enamel', 'metal', 'yarn'] as const).includes(qs.get('finish') as Finish)
  ? (qs.get('finish') as Finish) : 'enamel';

// ── stage ───────────────────────────────────────────────────────────────────

const status = document.createElement('div');
status.className = 'g-status';
document.body.appendChild(status);
const stage = createStage(LOOK, { status });

const meshCache = new Map<string, ParsedMesh>();
function tiling(p: number, q: number): ParsedMesh {
  const k = `${p},${q}`;
  let m = meshCache.get(k);
  if (!m) { m = makePQTiling({ p, q, scale: DISK, minEdge: p === 3 ? 0.022 : 0.012, subdivide: 3 }); meshCache.set(k, m); }
  return m;
}

/**
 * Colour the faces so that neighbours differ: a 2-colouring when the tile graph
 * is bipartite (q even), otherwise a greedy 3-colouring — so linked rings never
 * share an ink.
 */
function faceInks(mesh: ParsedMesh): number[] {
  const edgeFaces = new Map<string, number[]>();
  mesh.faces.forEach((f, i) => f.forEach((a, k) => {
    const b = f[(k + 1) % f.length];
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    (edgeFaces.get(key) ?? edgeFaces.set(key, []).get(key)!).push(i);
  }));
  const nbrs: number[][] = mesh.faces.map(() => []);
  for (const fs of edgeFaces.values()) if (fs.length === 2) { nbrs[fs[0]].push(fs[1]); nbrs[fs[1]].push(fs[0]); }
  // BFS 2-colouring; check it
  const c = new Array(mesh.faces.length).fill(-1);
  c[0] = 0;
  const queue = [0];
  for (let h = 0; h < queue.length; h++) for (const n of nbrs[queue[h]]) if (c[n] < 0) { c[n] = 1 - c[queue[h]]; queue.push(n); }
  if (mesh.faces.every((_, i) => nbrs[i].every((n) => c[n] !== c[i]))) return c;
  // greedy, in BFS order from the centre
  const g = new Array(mesh.faces.length).fill(-1);
  for (const i of queue) {
    const used = new Set(nbrs[i].map((n) => g[n]));
    let k = 0; while (used.has(k)) k++;
    g[i] = Math.min(k, 2);
  }
  return g;
}

let piece: THREE.Group | null = null;
let border: THREE.Group | null = null;
let materials: THREE.Material[] = [];
let borderMaterial: THREE.Material | null = null;

function build(): void {
  const pat = PATTERNS[patternId];
  const mesh = tiling(P, Q);
  const geometry: Geometry = {
    cellType: pat.cell, mesh,
    radiusField: metricTaper(DISK, 'poincare'),
    meta: { diskRadius: DISK },
  };

  // Width in units of the central tile's edge, where the metric factor is ~1.
  const f0 = mesh.faces[0];
  const centralEdge = mesh.vertices[f0[0]].distanceTo(mesh.vertices[f0[1]]);
  const centralTaper = metricTaper(DISK, 'poincare')(mesh.vertices[f0[0]]);
  const baseRadius = (pat.width * centralEdge) / centralTaper;

  const fabric = buildFabric(geometry, pat.pattern, {
    patternOptions: defaultParams(pat.pattern.params),
    baseRadius, clearance: 0.25, selvedge: 0.6,
    smoothing: patternId === 'chainmail' ? 0 : 2,
  });
  const result = fabric.result;

  // Inks: chain-mail rings by tile colour; strand families on the square
  // tilings; the corner weaves' strands (each a separate component) cycle.
  let inks: number[];
  let count = 2;
  if (patternId === 'chainmail' && fabric.analysis.strands.length === result.strands.length) {
    const fc = faceInks(mesh);
    inks = fabric.analysis.strands.map((s) => fc[s.segments[0].face.index]);
    count = Math.max(...inks) + 1;
  } else if (pat.cell === 'quad') {
    inks = result.strandFamilies.map((f) => f % 2);
  } else {
    inks = result.strands.map((_, i) => i % 3);
    count = 3;
  }
  const recoloured: WeaveResult = { ...result, strandFamilies: inks as any };

  if (piece) removeStrandGroup(piece);
  if (border) removeStrandGroup(border);
  for (const m of materials) m.dispose();
  borderMaterial?.dispose();
  materials = INKS.slice(0, Math.max(2, count)).map((ink) => inkMaterial(finish, ink, LOOK));

  const plies = finish === 'yarn' ? 3 : 1;
  piece = makeStrandTubes(recoloured, {
    materials, tubeRadius: baseRadius,
    radialSegments: plies > 1 ? 6 : 12,
    plies, plyTwist: 1 / (9 * baseRadius),
  });

  // The boundary circle, in graphite: the ideal boundary the tiles never reach.
  const rim = buildBorder(geometry, { inset: 0 })!;
  borderMaterial = inkMaterial(finish === 'yarn' ? 'enamel' : finish, [0.36, 0.015, 260], LOOK);
  border = makeStrandTubes(rim, { materials: borderMaterial, tubeRadius: 0.028, radialSegments: 16 });

  for (const g of [piece, border]) {
    g.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    stage.root.add(g);
  }
  stage.invalidate();
}

// ── controls ────────────────────────────────────────────────────────────────

function syncUrl(): void {
  const u = new URL(location.href);
  u.searchParams.set('pq', `${P},${Q}`);
  u.searchParams.set('pattern', patternId);
  u.searchParams.set('finish', finish);
  history.replaceState(null, '', u);
}

let pending = 0;
function rebuild(): void {
  status.textContent = 'Weaving…';
  status.style.opacity = '1';
  const ticket = ++pending;
  requestAnimationFrame(() => setTimeout(() => {
    if (ticket !== pending) return;
    build();
    status.style.opacity = '0';
    syncUrl();
  }, 0));
}

const bar = addBar();
selectBox(bar, OFFERED.map(([p, q]) => ({ value: `${p},${q}`, label: `{${p},${q}}` })), `${P},${Q}`, (v) => {
  [P, Q] = v.split(',').map(Number) as [number, number];
  refreshPatterns();
  rebuild();
});
addSep(bar);
const patternWrap = document.createElement('span');
patternWrap.style.display = 'contents';
bar.appendChild(patternWrap);
let patternChips: ChipGroup<PatternId> | null = null;
function refreshPatterns(): void {
  const set = [...TRI, ...QUAD];
  const ok = allowed(P, Q);
  if (!ok.includes(patternId)) patternId = ok[0];
  patternWrap.innerHTML = '';
  patternChips = chipGroup<PatternId>(patternWrap, set.map((k) => ({ value: k, label: PATTERNS[k].label })), patternId,
    (v) => { patternId = v; rebuild(); });
  for (const k of set) patternChips.enable(k, ok.includes(k));
}
refreshPatterns();
addSep(bar);
chipGroup<Finish>(bar, [
  { value: 'enamel', label: 'Enamel' }, { value: 'metal', label: 'Metal' }, { value: 'yarn', label: 'Yarn' },
], finish, (v) => { finish = v; rebuild(); });
addSep(bar);
addRenderChip(bar, stage);

// ── go ──────────────────────────────────────────────────────────────────────

build();
stage.groundAt(-0.35, 4 * DISK);
const narrow = window.innerWidth < 640;
stage.frame(new THREE.Vector3(0, 0, 0), DISK * 1.02, new THREE.Vector3(0, 1.5, 1), narrow ? 0.95 : 0.9);
stage.controls.autoRotateSpeed = 0.35;
stage.start();
syncUrl();
