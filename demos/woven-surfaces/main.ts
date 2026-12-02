/**
 * Woven surfaces — a gallery piece.
 *
 * A curated set of surfaces, each covered by a fabric traced on its own mesh:
 * a plain weave or a knit on a quad mesh, chain mail or a triaxial weave on a
 * triangle mesh. Strands are swept as tubes in enamel, metal or plied yarn, and
 * each strand family (or, for chain mail, each colour class of rings) carries its
 * own ink, so the over/under reads.
 *
 * All path computation is the library's `buildFabric` (src/pipeline.ts); this
 * file only picks meshes, sizes the yarn to the cells, and renders. The tori in
 * S³ use the stereographic taper, so strands keep constant spherical width and
 * fatten away from the origin, as the metric says they should.
 *
 * Query: ?surface=<id>&pattern=<weave|knit|chainmail|triaxial>&finish=<enamel|metal|yarn>&look=dark
 */
import * as THREE from 'three';
import { buildFabric } from '../../src/pipeline.ts';
import { makeStrandTubes } from '../../src/output/tubes.ts';
import { removeStrandGroup } from '../../src/output/cleanup.ts';
import { makeParametricMesh, trimByRadius, type Parametric } from '../../src/geometry/parametric.ts';
import { makeTriangleGrid } from '../../src/geometry/triangleGrid.ts';
import { revolutionMap, evenProfile, profiles, kleinClassic } from '../../src/geometry/maps.ts';
import { costa, costaBoundaryLoops } from '../../src/geometry/costa.ts';
import { cliffordTorus, hopfNGon } from '../../src/geometry/s3.ts';
import { stereographicTaper } from '../../src/geometry/radiusFields.ts';
import type { CellType, Geometry, ParsedMesh } from '../../src/geometry/types.ts';
import type { Pattern, WeaveResult } from '../../src/weave/types.ts';
import { weavePattern } from '../../src/weave/patterns/weave.ts';
import { loopPattern } from '../../src/weave/patterns/loop.ts';
import { chainMailPattern } from '../../src/weave/patterns/chainMail.ts';
import { triaxialWeavePattern } from '../../src/weave/patterns/triaxialWeave.ts';
import { defaultParams } from '../../src/params.ts';
import { addBar, addSep, chipGroup, installHouseStyle, lookFromUrl, selectBox } from '../_gallery/house.ts';
import { addRenderChip, createStage, inkMaterial, INKS, type Finish, type Ink } from '../_gallery/stage.ts';

const LOOK = lookFromUrl();
installHouseStyle(LOOK);

// ── surfaces ────────────────────────────────────────────────────────────────

type PatternId = 'weave' | 'knit' | 'chainmail' | 'triaxial';

interface SurfaceDef {
  id: string;
  label: string;
  /** Build the mesh at a resolution chosen for the cell type. */
  mesh(cell: CellType, budget: number): ParsedMesh;
  /** Extra Geometry fields (metric taper, clip, boundary). */
  extras?: Partial<Geometry>;
  /** Yarn radius as a fraction of the median edge, per pattern. */
  width?: Partial<Record<PatternId, number>>;
  /** Yarn follows the local cell size (0 = constant, 1 = proportional). */
  conformal?: number;
  /** Patterns that do not suit this surface. */
  skip?: PatternId[];
  /** Camera direction (from target). */
  view: [number, number, number];
  /** Rotate the built piece (Euler XYZ, radians). */
  rotate?: [number, number, number];
  fill?: number;
}

/**
 * A grid whose cells are close to square on the surface: measure the surface's
 * mean extent along u and along v, then split the cell budget between them.
 * Wrapping directions get even counts (the 2-colouring needs them).
 */
function squareCounts(f: Parametric, wrapU: boolean, wrapV: boolean, cells: number): [number, number] {
  const N = 48, K = 7;
  let Lu = 0, Lv = 0;
  for (let k = 0; k < K; k++) {
    const c = (k + 0.5) / K;
    for (let i = 0; i < N; i++) {
      Lu += f(i / N, c).distanceTo(f((i + 1) / N, c));
      Lv += f(c, i / N).distanceTo(f(c, (i + 1) / N));
    }
  }
  Lu /= K; Lv /= K;
  const h = Math.sqrt((Lu * Lv) / cells);
  const even = (n: number, wrap: boolean) => (wrap ? 2 * Math.max(4, Math.round(n / 2)) : Math.max(6, Math.round(n)));
  return [even(Lu / h, wrapU), even(Lv / h, wrapV)];
}

/** Cell budget per fabric (a triangle grid has twice as many cells). */
const BUDGET: Record<CellType, number> = { quad: 800, tri: 380 };

function grid(f: Parametric, wrapU: boolean, wrapV: boolean, scale = 1) {
  return (cell: CellType, budget: number) => {
    const [nu, nv] = squareCounts(f, wrapU, wrapV, BUDGET[cell] * scale * budget);
    return (cell === 'tri' ? makeTriangleGrid : makeParametricMesh)(f, { nu, nv, wrapU, wrapV });
  };
}

/**
 * Beltrami's pseudosphere, the tractrix r = sech t, y = t − tanh t, truncated
 * before the cusp. Parametrized by w = cosh t, which is the conformal (upper
 * half-plane) coordinate: rows are spaced in proportion to the circumference, so
 * every cell is square and they shrink toward the cusp as the metric says.
 */
const T0 = 0.06, T1 = 2.6;
const pseudosphere: Parametric = (u, s) => {
  const t = Math.acosh(Math.cosh(T0) + s * (Math.cosh(T1) - Math.cosh(T0)));
  const r = 1 / Math.cosh(t), y = t - Math.tanh(t);
  const a = u * 2 * Math.PI;
  return new THREE.Vector3(r * Math.cos(a), y, r * Math.sin(a));
};

/** Costa, clipped to a can — the same recipe as the library's source registry. */
const costaMap = costa(1);
const costaCache = new Map<string, ParsedMesh>();
function costaMesh(cell: CellType, budget: number): ParsedMesh {
  const n = 2 * Math.round((cell === 'tri' ? 22 : 32) * Math.sqrt(budget));
  const key = `${cell}${n}`;
  let m = costaCache.get(key);
  if (!m) {
    const raw = (cell === 'tri' ? makeTriangleGrid : makeParametricMesh)(costaMap, { nu: n, nv: n, wrapU: true, wrapV: true });
    m = trimByRadius(raw, Math.hypot(3.2, 1.8) * 1.3);
    costaCache.set(key, m);
  }
  return m;
}

const SURFACES: SurfaceDef[] = [
  {
    id: 'clifford', label: 'Clifford torus',
    mesh: grid(cliffordTorus(Math.PI / 4, 0), true, true),
    extras: { radiusField: stereographicTaper(1) },
    view: [0.3, 0.55, 1], fill: 0.8,
  },
  {
    id: 'hopf', label: 'Hopf torus',
    mesh: grid(hopfNGon(3, 0.5, 0), true, true, 2.4),
    extras: { radiusField: stereographicTaper(1) },
    view: [0.2, 1.0, 0.75], fill: 0.8,
  },
  {
    id: 'torus', label: 'Torus',
    mesh: grid(revolutionMap(evenProfile(profiles.Torus.profile)), true, true),
    view: [0, 0.8, 1], fill: 0.82,
  },
  {
    id: 'klein', label: 'Klein bottle',
    mesh: grid(kleinClassic, true, false),
    view: [0.2, 0.9, 1], fill: 0.8,
  },
  {
    id: 'costa', label: 'Costa surface',
    mesh: costaMesh,
    extras: { meta: { clip: { radius: 3.2, halfHeight: 1.8 }, boundaryCurves: costaBoundaryLoops(3.2, 1.8) } },
    conformal: 0.8,
    view: [0.4, 0.55, 1], fill: 0.85,
  },
  {
    id: 'pseudosphere', label: 'Pseudosphere',
    mesh: (cell, budget) => {
      const nu = 2 * Math.round((cell === 'tri' ? 11 : 14) * Math.sqrt(budget));
      return (cell === 'tri' ? makeTriangleGrid : makeParametricMesh)(pseudosphere, { nu, nv: Math.round(nu * 1.2), wrapU: true, wrapV: false });
    },
    conformal: 1,
    view: [0, 0.35, 1], fill: 0.78,
  },
  {
    id: 'vase', label: 'Vase',
    mesh: grid(revolutionMap(evenProfile(profiles.Vase.profile)), true, false, 0.8),
    view: [0, 0.3, 1], fill: 0.8,
  },
];

const PATTERNS: Record<PatternId, { label: string; cell: CellType; pattern: Pattern<any>; width: number; budget: number }> = {
  weave: { label: 'Weave', cell: 'quad', pattern: weavePattern, width: 0.15, budget: 1 },
  knit: { label: 'Knit', cell: 'quad', pattern: loopPattern, width: 0.12, budget: 0.4 },
  chainmail: { label: 'Chain mail', cell: 'tri', pattern: chainMailPattern, width: 0.065, budget: 1 },
  triaxial: { label: 'Triaxial', cell: 'tri', pattern: triaxialWeavePattern, width: 0.13, budget: 1.2 },
};

// ── state (from the URL) ────────────────────────────────────────────────────

const q = new URLSearchParams(location.search);
const pick = <T extends string>(v: string | null, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);
let surfaceId = pick(q.get('surface'), SURFACES.map((s) => s.id), 'clifford');
let patternId = pick<PatternId>(q.get('pattern'), ['weave', 'knit', 'chainmail', 'triaxial'], 'weave');
let finish = pick<Finish>(q.get('finish'), ['enamel', 'metal', 'yarn'], 'metal');

// ── stage ───────────────────────────────────────────────────────────────────

const status = document.createElement('div');
status.className = 'g-status';
document.body.appendChild(status);
const stage = createStage(LOOK, { status });

const medianEdge = (mesh: ParsedMesh): number => {
  const lens: number[] = [];
  for (const f of mesh.faces) {
    for (let i = 0; i < f.length; i++) {
      lens.push(mesh.vertices[f[i]].distanceTo(mesh.vertices[f[(i + 1) % f.length]]));
    }
  }
  lens.sort((a, b) => a - b);
  return lens[Math.floor(lens.length / 2)] ?? 0.1;
};

/** Which ink each strand gets: its family, or (chain mail) its ring's colour class. */
function inkIndices(result: WeaveResult, fabric: ReturnType<typeof buildFabric>, id: PatternId): number[] {
  const { analysis } = fabric;
  if (id === 'chainmail' && analysis.strands.length === result.strands.length) {
    return analysis.strands.map((s) => (analysis.faceColors[s.segments[0].face.index] ?? 0) & 1);
  }
  if (id === 'knit') return result.strands.map((_, i) => i % 2);
  return result.strandFamilies.map((f) => f % 3);
}

let piece: THREE.Group | null = null;
let materials: THREE.Material[] = [];
let firstFrame = true;

function build(): void {
  const def = SURFACES.find((s) => s.id === surfaceId)!;
  const pat = PATTERNS[patternId];
  const mesh = def.mesh(pat.cell, pat.budget);
  const geometry: Geometry = { cellType: pat.cell, mesh, ...def.extras };

  // Yarn sized to the cells: a fraction of the median edge, divided by the
  // median metric factor so a tapered surface keeps the same typical width.
  let taper = 1;
  if (def.extras?.radiusField) {
    const ts = mesh.vertices.map((v) => def.extras!.radiusField!(v)).sort((a, b) => a - b);
    taper = ts[Math.floor(ts.length / 2)];
  }
  const baseRadius = ((def.width?.[patternId] ?? pat.width) * medianEdge(mesh)) / taper;

  const fabric = buildFabric(geometry, pat.pattern, {
    patternOptions: defaultParams(pat.pattern.params),
    baseRadius, clearance: 0.25, selvedge: 0.6, conformal: def.conformal ?? 0,
    smoothing: patternId === 'knit' ? 2 : 0,
  });
  const result = fabric.result;

  // Recolour by ink: rewrite the family index the tube builder buckets on.
  const inks = inkIndices(result, fabric, patternId);
  const recoloured: WeaveResult = { ...result, strandFamilies: inks as any };

  if (piece) { stage.root.remove(piece); removeStrandGroup(piece); }
  for (const m of materials) m.dispose();
  const palette: Ink[] = patternId === 'triaxial' ? [INKS[0], INKS[1], INKS[2]] : [INKS[0], INKS[1]];
  materials = palette.map((ink) => inkMaterial(finish, ink, LOOK));

  const plies = finish === 'yarn' ? 3 : 1;
  piece = makeStrandTubes(recoloured, {
    materials, tubeRadius: baseRadius,
    radialSegments: plies > 1 ? 6 : 12,
    plies, plyTwist: 1 / (9 * baseRadius),
  });
  if (def.rotate) piece.rotation.set(...def.rotate);
  piece.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });

  // Centre the piece over the origin and sit its shadow just below it.
  const box = new THREE.Box3().setFromObject(piece);
  const centre = box.getCenter(new THREE.Vector3());
  piece.position.set(-centre.x, -centre.y, -centre.z);
  stage.root.add(piece);
  const size = box.getSize(new THREE.Vector3());
  let radius = 0;
  piece.traverse((o) => {
    const g = (o as THREE.Mesh).geometry;
    if (!g) return;
    g.computeBoundingSphere();
    const s = g.boundingSphere!;
    radius = Math.max(radius, s.center.clone().sub(centre).length() + s.radius);
  });
  stage.groundAt(-size.y / 2 - 0.08 * radius, 6 * radius);

  if (firstFrame) {
    stage.frame(new THREE.Vector3(), radius, new THREE.Vector3(...def.view), def.fill);
    firstFrame = false;
  }
  stage.invalidate();
}

// ── controls ────────────────────────────────────────────────────────────────

function syncUrl(): void {
  const u = new URL(location.href);
  u.searchParams.set('surface', surfaceId);
  u.searchParams.set('pattern', patternId);
  u.searchParams.set('finish', finish);
  history.replaceState(null, '', u);
}

let pending = 0;
function rebuild(reframe = false): void {
  status.textContent = 'Weaving…';
  status.style.opacity = '1';
  const ticket = ++pending;
  // Let the status paint before the (synchronous) build.
  requestAnimationFrame(() => setTimeout(() => {
    if (ticket !== pending) return;
    if (reframe) firstFrame = true;
    build();
    status.style.opacity = '0';
    syncUrl();
  }, 0));
}

const bar = addBar();
selectBox(bar, SURFACES.map((s) => ({ value: s.id, label: s.label })), surfaceId, (v) => {
  surfaceId = v;
  refreshPatternChips();
  rebuild(true);
});
addSep(bar);
const patternChips = chipGroup<PatternId>(bar,
  (Object.keys(PATTERNS) as PatternId[]).map((k) => ({ value: k, label: PATTERNS[k].label })),
  patternId, (v) => { patternId = v; rebuild(); });
addSep(bar);
chipGroup<Finish>(bar, [
  { value: 'enamel', label: 'Enamel' }, { value: 'metal', label: 'Metal' }, { value: 'yarn', label: 'Yarn' },
], finish, (v) => { finish = v; rebuild(); });
addSep(bar);
addRenderChip(bar, stage);

function refreshPatternChips(): void {
  const def = SURFACES.find((s) => s.id === surfaceId)!;
  for (const k of Object.keys(PATTERNS) as PatternId[]) patternChips.enable(k, !def.skip?.includes(k));
  if (def.skip?.includes(patternId)) {
    patternId = (Object.keys(PATTERNS) as PatternId[]).find((k) => !def.skip!.includes(k))!;
    patternChips.set(patternId);
  }
}

refreshPatternChips();
build();
stage.start();
syncUrl();
