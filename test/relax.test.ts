/**
 * Relaxation kernel tests.
 *
 * The gradient checks are the important ones. A wrong derivative doesn't fail
 * loudly — it produces a solver that mostly works and occasionally explodes on
 * some mesh you weren't looking at — so every constraint is checked against
 * central differences of its own `evaluate` before anything else is trusted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';

import { makeTriangleGrid } from '../src/geometry/triangleGrid.ts';
import { gridMap } from '../src/geometry/maps.ts';
import type { Geometry } from '../src/geometry/types.ts';
import { analyze } from '../src/weave/routing/analyze.ts';
import { generateStrands } from '../src/weave/generateStrands.ts';
import { chainMailPattern } from '../src/weave/patterns/chainMail.ts';
import { weavePattern } from '../src/weave/patterns/weave.ts';
import { omegaPattern } from '../src/weave/patterns/omega.ts';
import { makeParametricMesh } from '../src/geometry/parametric.ts';
import { applyWidth } from '../src/weave/radius.ts';
import { buildWidthField, constantWidth } from '../src/weave/width.ts';
import { relaxBorder, relaxStrands, toRelaxJob, toSurfaceData, toWeaveResult } from '../src/relax/index.ts';
import { joinSelvedges, type SelvedgeTurn } from '../src/weave/selvedge.ts';
import { buildWovenBorder } from '../src/weave/wovenBorder.ts';
import { linkingNumber, linkingNumbers, ringPairs } from '../src/relax/linking.ts';
import { flatten, flippedCrossings, witnessCrossings } from '../src/relax/crossings.ts';
import { createState, setPosition } from '../src/relax/state.ts';
import {
  bendConstraint, contactConstraint, curvatureConstraint, gradientError, lengthConstraint,
  surfaceConstraint, tetherConstraint,
} from '../src/relax/constraints/index.ts';
import { xpbdSolver } from '../src/relax/solvers/xpbd.ts';
import { anchorBatch, bendBatch, contactBatch, lengthBatch, objectBatch } from '../src/relax/batches.ts';
import type { ConstraintSet } from '../src/relax/types.ts';

/** A state with a few particles at deliberately irregular positions. */
function scratchState() {
  const state = createState(4);
  setPosition(state, 0, new Vector3(0.13, -0.4, 0.9));
  setPosition(state, 1, new Vector3(0.7, 0.22, -0.31));
  setPosition(state, 2, new Vector3(-0.5, 0.61, 0.04));
  setPosition(state, 3, new Vector3(0.02, -0.17, -0.66));
  return state;
}

test('every constraint gradient matches finite differences', () => {
  const state = scratchState();
  const constraints = [
    lengthConstraint(0, 1, 0.7, 0),
    bendConstraint(0, 1, 2, 0.5, 1e-3),
    contactConstraint(1, 2, 0.4, 1e-6),
    surfaceConstraint(3, 0.1, 0.1, 0.1, 0, 1, 0, 1e-3),
    tetherConstraint(2, 0.2, -0.3, 0.4, 1e-1),
    // The corridor branch (band > 0) is the one production actually runs, and
    // its gradient carries a sign flip the band = 0 branch does not have — so
    // both variants get checked, with the sample placed outside the band.
    surfaceConstraint(3, 0.1, 0.1, 0.1, 0, 1, 0, 1e-3, 0.05),
    tetherConstraint(2, 0.2, -0.3, 0.4, 1e-1, 0.1),
    // The ceiling, active (sag of this triple far exceeds the limit).
    curvatureConstraint(0, 1, 2, 0.4, 1e-6),
  ];
  for (const c of constraints) {
    assert.ok(gradientError(c, state) < 1e-6, `${c.kind} gradient`);
  }
});

test('a stretched length constraint solves to its rest length', () => {
  const state = createState(2);
  setPosition(state, 0, new Vector3(0, 0, 0));
  setPosition(state, 1, new Vector3(3, 0, 0));
  const set: ConstraintSet = { standing: [objectBatch('length', [lengthConstraint(0, 1, 1, 0)])], refreshContacts: () => [] };

  xpbdSolver.solve(state, set, {
    substeps: 20, iterations: 4, dt: 1, damping: 0.1, maxDisplacement: 10,
  });

  const d = Math.hypot(
    state.positions[3] - state.positions[0],
    state.positions[4] - state.positions[1],
    state.positions[5] - state.positions[2],
  );
  assert.ok(Math.abs(d - 1) < 1e-3, `converged to rest length, got ${d}`);
});

test('contact pushes overlapping samples apart, and ignores separated ones', () => {
  const state = createState(2);
  setPosition(state, 0, new Vector3(0, 0, 0));
  setPosition(state, 1, new Vector3(0.05, 0, 0));
  const set: ConstraintSet = { standing: [objectBatch('contact', [contactConstraint(0, 1, 0.2, 0)])], refreshContacts: () => [] };
  xpbdSolver.solve(state, set, { substeps: 20, iterations: 4, dt: 1, damping: 0.1, maxDisplacement: 1 });
  const d = Math.hypot(state.positions[3] - state.positions[0], state.positions[4] - state.positions[1], state.positions[5] - state.positions[2]);
  assert.ok(d > 0.19, `separated to the contact distance, got ${d}`);

  // Already apart: the constraint must do nothing at all.
  const far = createState(2);
  setPosition(far, 0, new Vector3(0, 0, 0));
  setPosition(far, 1, new Vector3(1, 0, 0));
  const before = far.positions.slice();
  xpbdSolver.solve(far, { standing: [objectBatch('contact', [contactConstraint(0, 1, 0.2, 0)])], refreshContacts: () => [] },
    { substeps: 8, iterations: 2, dt: 1, damping: 0.1, maxDisplacement: 1 });
  assert.deepEqual([...far.positions], [...before]);
});

/**
 * A chain-mail patch, drawn and given radii, ready to relax.
 *
 * The yarn radius decides which regime we are testing, and all three matter:
 * thin yarn leaves the drawn mail already valid, medium yarn overlaps in a way
 * the solve can resolve, and thick yarn does not fit the pattern at all.
 */
function chainMailPatch(n: number, radius: number) {
  const geometry: Geometry = { cellType: 'tri', mesh: makeTriangleGrid(gridMap(4, 4), { nu: n, nv: n }) };
  const width = constantWidth(radius);
  const analysis = analyze(geometry, chainMailPattern, { width, clearance: 0.15 });
  const drawn = applyWidth(generateStrands(analysis, chainMailPattern, {}), width);
  return { geometry, analysis, drawn };
}

/** Thin yarn: rings clear each other as drawn. */
const CLEAR = () => chainMailPatch(16, 0.01);
/** Medium: real overlap, resolvable. */
const TIGHT = () => chainMailPatch(16, 0.02);
/** Thick: more yarn than the pattern has room for. */
const OVERFULL = () => chainMailPatch(16, 0.03);

test('relaxation preserves strand structure exactly', () => {
  const { analysis, drawn } = TIGHT();
  const { result, report, applied } = relaxStrands(drawn, analysis, { substeps: 12, iterations: 3 });

  assert.equal(applied, true);
  assert.ok(report.finite);
  assert.equal(result.strands.length, drawn.strands.length);
  for (let i = 0; i < result.strands.length; i++) {
    assert.equal(result.strands[i].length, drawn.strands[i].length, 'point count unchanged');
    assert.equal(result.strandClosed[i], drawn.strandClosed[i], 'closedness unchanged');
    assert.equal(result.strandFamilies[i], drawn.strandFamilies[i]);
    for (const p of result.strands[i]) assert.ok(Number.isFinite(p.x + p.y + p.z));
  }
});

test('relaxation resolves most of the overlap it is given', () => {
  const { analysis, drawn } = TIGHT();
  const { report, applied } = relaxStrands(drawn, analysis, { substeps: 12, iterations: 3 });
  assert.equal(applied, true);
  assert.ok(report.initialPenetration > 0, 'the drawn mail really does overlap');
  assert.ok(
    report.penetration < report.initialPenetration * 0.5,
    `overlap ${report.initialPenetration} → ${report.penetration}`,
  );
});

test('with nothing touching AND nothing to unbend, the solve is skipped', () => {
  const { analysis, drawn } = CLEAR();
  // regularize 0 means every constraint rests at the drawn configuration, so
  // with no contacts there is no force in the system at all and the answer is
  // provably the input.
  const { result, report, applied } = relaxStrands(drawn, analysis, { substeps: 12, regularize: 0 });
  assert.equal(report.contacts, 0);
  assert.equal(applied, false);
  assert.equal(result, drawn);
});

test('regularization moves the yarn even with nothing touching', () => {
  const { analysis, drawn } = CLEAR();
  const { result, applied } = relaxStrands(drawn, analysis, { substeps: 12, regularize: 1 });
  assert.equal(applied, true);
  let moved = 0;
  for (let i = 0; i < result.strands.length; i++) {
    for (let k = 0; k < result.strands[i].length; k++) {
      moved = Math.max(moved, result.strands[i][k].distanceTo(drawn.strands[i][k]));
    }
  }
  // A drawn chain-mail ring is not the shape a yarn loop wants to be, so a rod
  // with no memory of the drawing has somewhere to go.
  assert.ok(moved > 1e-4, `yarn relaxed toward its own rest shape, moved ${moved}`);
});

test('a solve that makes things worse is thrown away', () => {
  // Too much yarn for the pattern: contacts cannot all be satisfied, and the
  // solver trades one overlap for another. The result must not reach a render.
  const { analysis, drawn } = OVERFULL();
  const { result, report, applied } = relaxStrands(drawn, analysis, { substeps: 12, iterations: 3 });
  if (report.penetration > report.initialPenetration) {
    assert.equal(applied, false, 'rejected');
    assert.equal(result, drawn, 'and the drawn fabric is handed back untouched');
  }
});

test('rings stay linked: no sample crosses another strand', () => {
  const { analysis, drawn } = TIGHT();
  const { result } = relaxStrands(drawn, analysis, { substeps: 12, iterations: 3 });

  // Topology can only change by two strands passing through each other, so it is
  // enough to check that no two samples from different strands ended up closer
  // than the yarn is thick.
  const radius = 0.02;
  let worst = Infinity;
  for (let a = 0; a < result.strands.length; a++) {
    for (let b = a + 1; b < result.strands.length; b++) {
      for (const p of result.strands[a]) {
        for (const q of result.strands[b]) worst = Math.min(worst, p.distanceTo(q));
      }
    }
  }
  assert.ok(worst > radius * 0.5, `closest approach between strands ${worst} vs radius ${radius}`);
});

test('relaxation is deterministic and settles', () => {
  const { analysis, drawn } = TIGHT();
  const a = relaxStrands(drawn, analysis, { substeps: 8 }).result;
  const b = relaxStrands(drawn, analysis, { substeps: 8 }).result;
  for (let i = 0; i < a.strands.length; i++) {
    for (let k = 0; k < a.strands[i].length; k++) {
      assert.equal(a.strands[i][k].distanceTo(b.strands[i][k]), 0, 'same input, same output');
    }
  }

  // Relaxing an already-relaxed result should barely move anything.
  const again = relaxStrands(a, analysis, { substeps: 8 }).result;
  let drift = 0;
  for (let i = 0; i < a.strands.length; i++) {
    for (let k = 0; k < a.strands[i].length; k++) {
      drift = Math.max(drift, a.strands[i][k].distanceTo(again.strands[i][k]));
    }
  }
  assert.ok(drift < 0.02, `settled state is near-stationary, drift ${drift}`);
});

test('zero substeps is a no-op that returns the input untouched', () => {
  const { analysis, drawn } = TIGHT();
  const { result, applied } = relaxStrands(drawn, analysis, { substeps: 0 });
  assert.equal(applied, false);
  assert.equal(result, drawn);
});

test('the driver is pattern-agnostic: a quad weave relaxes too', () => {
  const geometry: Geometry = { cellType: 'quad', mesh: makeParametricMesh(gridMap(4, 4), { nu: 6, nv: 6 }) };
  const width = buildWidthField(geometry, { baseRadius: 0.03, conformal: 0 });
  const analysis = analyze(geometry, weavePattern, { width, clearance: 0.15 });
  const drawn = applyWidth(generateStrands(analysis, weavePattern, {}), width);

  // As drawn, a weave has nothing to resolve — the clearance floor already keeps
  // every crossing apart — so the pass correctly declines to do anything.
  assert.equal(relaxStrands(drawn, analysis, { substeps: 8, regularize: 0 }).applied, false);

  // Double the contact radius and there is genuine overlap; now it engages, and
  // the same driver handles a weave exactly as it handles chain mail.
  const forced = relaxStrands(drawn, analysis, { substeps: 12, iterations: 3, radiusScale: 2 });
  assert.equal(forced.applied, true);
  assert.ok(forced.report.finite);
  assert.ok(forced.report.penetration < forced.report.initialPenetration);
});


/**
 * The typed batches in `batches.ts` are a performance rewrite of the constraint
 * objects, and a rewrite that quietly disagrees with the original is worse than
 * no rewrite at all. This pins them together: the same constraints, projected
 * both ways from the same state, must land in the same place.
 */
test('typed batches agree with the constraint objects exactly', () => {
  const n = 24;
  const build = () => {
    const state = createState(n);
    for (let i = 0; i < n; i++) {
      // Deterministic, irregular, and not on any axis.
      const t = i * 0.7;
      setPosition(state, i, new Vector3(Math.sin(t) * 0.9, Math.cos(t * 1.3) * 0.4, Math.sin(t * 0.6) * 0.7));
    }
    return state;
  };

  const a = new Int32Array(n - 1), b = new Int32Array(n - 1), rest = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) { a[i] = i; b[i] = i + 1; rest[i] = 0.3; }
  const b0 = new Int32Array(n - 2), b1 = new Int32Array(n - 2), b2 = new Int32Array(n - 2), bRest = new Float64Array(n - 2);
  for (let i = 0; i < n - 2; i++) { b0[i] = i; b1[i] = i + 1; b2[i] = i + 2; bRest[i] = 0.05; }
  const ci = new Int32Array(n), anchors = new Float64Array(n * 3), normals = new Float64Array(n * 3);
  const reference = build();
  for (let i = 0; i < n; i++) {
    ci[i] = i;
    anchors[i * 3] = reference.positions[i * 3];
    anchors[i * 3 + 1] = reference.positions[i * 3 + 1];
    anchors[i * 3 + 2] = reference.positions[i * 3 + 2];
    normals[i * 3 + 1] = 1;
  }

  const cases: [string, () => ReturnType<typeof objectBatch>, () => ReturnType<typeof objectBatch>][] = [
    ['length',
      () => lengthBatch(a, b, rest, 1e-4),
      () => objectBatch('length', [...Array(n - 1)].map((_, i) => lengthConstraint(a[i], b[i], rest[i], 1e-4)))],
    ['contact',
      () => contactBatch(a, b, rest, 1e-6),
      () => objectBatch('contact', [...Array(n - 1)].map((_, i) => contactConstraint(a[i], b[i], rest[i], 1e-6)))],
    ['bend',
      () => bendBatch(b0, b1, b2, bRest, 1e-3),
      () => objectBatch('bend', [...Array(n - 2)].map((_, i) => bendConstraint(b0[i], b1[i], b2[i], bRest[i], 1e-3)))],
    // The ceiling variant inverts the projection's sense throughout; it is a
    // different code path from 'bend' and gets pinned to its own specification.
    ['curvature',
      () => bendBatch(b0, b1, b2, bRest, 1e-6, true),
      () => objectBatch('curvature', [...Array(n - 2)].map((_, i) => curvatureConstraint(b0[i], b1[i], b2[i], bRest[i], 1e-6)))],
    ['surface',
      () => anchorBatch('surface', ci, anchors, normals, 0.2, 1e-5),
      () => objectBatch('surface', [...Array(n)].map((_, i) =>
        surfaceConstraint(i, anchors[i * 3], anchors[i * 3 + 1], anchors[i * 3 + 2], 0, 1, 0, 1e-5, 0.2)))],
    ['tether',
      () => anchorBatch('tether', ci, anchors, null, 0.25, 1e-5),
      () => objectBatch('tether', [...Array(n)].map((_, i) =>
        tetherConstraint(i, anchors[i * 3], anchors[i * 3 + 1], anchors[i * 3 + 2], 1e-5, 0.25)))],
  ];

  for (const [kind, makeBatch, makeObjects] of cases) {
    const fast = build();
    const slow = build();
    // Displace everything so every constraint has work to do.
    for (let i = 0; i < n * 3; i++) { fast.positions[i] *= 1.3; slow.positions[i] *= 1.3; }

    const batch = makeBatch();
    const objects = makeObjects();
    for (let sweep = 0; sweep < 3; sweep++) {
      batch.project(fast, 16);
      objects.project(slow, 16);
    }
    for (let i = 0; i < n * 3; i++) {
      assert.ok(Math.abs(fast.positions[i] - slow.positions[i]) < 1e-12,
        `${kind}: batch and objects agree at component ${i}`);
    }
    assert.ok(Math.abs(batch.maxViolation(fast) - objects.maxViolation(slow)) < 1e-12, `${kind}: same violation`);
  }
});


test('linking number sees a linked pair, and an unlinked one', () => {
  /** A circle of radius r in the plane normal to `normal`, centred at `center`. */
  const ring = (center: Vector3, normal: 'x' | 'y' | 'z', r = 1) => {
    const pts: Vector3[] = [];
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      const c = r * Math.cos(a), s = r * Math.sin(a);
      pts.push(normal === 'y' ? new Vector3(center.x + c, center.y, center.z + s)
        : normal === 'z' ? new Vector3(center.x + c, center.y + s, center.z)
        : new Vector3(center.x, center.y + c, center.z + s));
    }
    return pts;
  };

  // A Hopf link: the second ring threads the first, passing through its disk at
  // the origin and back outside it at (2,0,0).
  const a = ring(new Vector3(0, 0, 0), 'y');
  const b = ring(new Vector3(1, 0, 0), 'z');
  assert.equal(Math.abs(linkingNumber(b, a)), 1, 'linked');

  // Perpendicular planes but merely tangent — touching is not linking.
  assert.equal(linkingNumber(ring(new Vector3(1, 0, 0), 'x'), a), 0, 'tangent, not linked');

  // And pulled well apart.
  assert.equal(linkingNumber(ring(new Vector3(6, 0, 0), 'z'), a), 0, 'unlinked');
});

test('chain mail keeps every link through a relaxation', () => {
  const { analysis, drawn } = TIGHT();
  const pairs = ringPairs(analysis, drawn);
  assert.ok(pairs.length > 0, 'a mail patch has linked ring pairs');

  const { result, report, applied } = relaxStrands(drawn, analysis, { substeps: 12, iterations: 3 });
  assert.equal(applied, true);
  assert.equal(report.brokenLinks, 0, 'no yarn pulled through yarn');

  // And the linking numbers themselves are unchanged, pair by pair.
  const before = linkingNumbers(drawn, pairs);
  const after = linkingNumbers(result, pairs);
  for (let k = 0; k < pairs.length; k++) assert.equal(after[k], before[k], `pair ${k}`);
});

test('the yarn never bends tighter than its own tube', () => {
  const { analysis, drawn } = TIGHT();
  const { result } = relaxStrands(drawn, analysis, { substeps: 12, iterations: 3, minBendRadius: 1.2 });

  // Discrete curvature radius from three consecutive samples: h²/|p₀−2p₁+p₂|.
  let tightest = Infinity;
  for (let i = 0; i < result.strands.length; i++) {
    const pts = result.strands[i];
    const radii = result.strandRadii[i]!;
    for (let k = 0; k < pts.length; k++) {
      const p0 = pts[k], p1 = pts[(k + 1) % pts.length], p2 = pts[(k + 2) % pts.length];
      const sag = new Vector3().addVectors(p0, p2).addScaledVector(p1, -2).length();
      if (sag < 1e-12) continue;
      const h = p0.distanceTo(p1);
      tightest = Math.min(tightest, (h * h) / sag / radii[k]);
    }
  }
  // Some slack against the discrete estimate, but nowhere near a pinch (< 1).
  assert.ok(tightest > 0.8, `tightest bend is ${tightest.toFixed(2)}× the yarn radius`);
});


/** Two straight strands crossing at right angles, one lifted above the other. */
function crossingPair(lift: number) {
  const a: Vector3[] = [], b: Vector3[] = [];
  for (let k = 0; k < 21; k++) {
    const t = (k / 20 - 0.5) * 2;
    a.push(new Vector3(t, lift, 0));      // runs along x, held at height `lift`
    b.push(new Vector3(0, 0, t));         // runs along z, through the origin
  }
  return {
    strands: [a, b],
    strandRadii: [null, null],
    strandFamilies: [0 as const, 1 as const],
    strandClosed: [false, false],
  };
}

test('a crossing that flips sign is detected', () => {
  const over = crossingPair(0.1);
  const witnesses = witnessCrossings(flatten(over), { margin: 0.5 });
  assert.ok(witnesses.length > 0, 'the crossing is witnessed');

  // Same two strands, same everything, except the first now passes UNDER the
  // second. Nothing about lengths, shapes or endpoints changed — only the
  // topology — which is exactly what the sign test has to catch.
  const under = crossingPair(-0.1);
  assert.equal(
    flippedCrossings(witnesses, flatten(under)), witnesses.length,
    'every witness reports the flip',
  );

  // And a crossing that merely slid along, keeping its side, is not a flip.
  const slid = crossingPair(0.25);
  assert.equal(flippedCrossings(witnesses, flatten(slid)), 0, 'moving is not flipping');
});

test('a relaxed weave keeps every crossing sign', () => {
  const geometry: Geometry = { cellType: 'quad', mesh: makeParametricMesh(gridMap(4, 4), { nu: 8, nv: 8 }) };
  const width = constantWidth(0.03);
  const analysis = analyze(geometry, weavePattern, { width, clearance: 0.15 });
  const drawn = applyWidth(generateStrands(analysis, weavePattern, {}), width);

  const { result, report, applied } = relaxStrands(drawn, analysis, {
    substeps: 12, iterations: 3, regularize: 0.8, radiusScale: 2,
  });
  assert.equal(applied, true);
  assert.equal(report.flippedCrossings, 0, 'the weave came out woven the same way');

  // Independently, against witnesses taken from the drawn fabric.
  const witnesses = witnessCrossings(flatten(drawn), { margin: 0.2 });
  assert.ok(witnesses.length > 0);
  assert.equal(flippedCrossings(witnesses, flatten(result)), 0);
});


test('a mesh with uneven cells relaxes as evenly as a regular one', () => {
  // Cells packed at one end and stretched at the other. Anything that indexes a
  // per-strand array with another strand's index gets away with it on a regular
  // grid — every spacing is the same number — and produces nonsense here. (That
  // is exactly how the curvature ceiling was reading its sample spacing: from
  // the length-constraint array, whose indices do not line up with the bend
  // triples. On a flat grid, invisible. On a sphere, out by 5×.)
  const graded: Geometry = {
    cellType: 'tri',
    mesh: makeTriangleGrid((u, v) => new Vector3((u * u - 0.5) * 4, 0, (v - 0.5) * 3), { nu: 6, nv: 6 }),
  };
  const width = constantWidth(0.02);
  const analysis = analyze(graded, chainMailPattern, { width, clearance: 0.15 });
  const drawn = applyWidth(generateStrands(analysis, chainMailPattern, {}), width);
  // 24×6 rather than the demo-ish 12×3: the curvature ceiling is near-hard and
  // converges monotonically (0.79 → 0.85 → 0.94 → 1.02 of the tube limit as the
  // budget doubles), and the assertion below wants a converged solve. The bug
  // this test exists to catch — a triple reading a NEIGHBOUR's spacing — is a
  // 5× error, far outside any convergence wiggle.
  const { result, applied } = relaxStrands(drawn, analysis, { substeps: 24, iterations: 6 });
  assert.equal(applied, true);

  // No strand may be treated wildly differently from its neighbours.
  const moved = result.strands.map((pts, i) => {
    let m = 0;
    for (let k = 0; k < pts.length; k++) m = Math.max(m, pts[k].distanceTo(drawn.strands[i][k]));
    return m;
  }).sort((a, b) => a - b);
  const median = moved[Math.floor(moved.length / 2)];
  const max = moved[moved.length - 1];
  assert.ok(max < 4 * Math.max(median, 1e-6), `no outlier strands (median ${median}, max ${max})`);

  // And every strand respects its OWN curvature ceiling, not a neighbour's.
  for (let i = 0; i < result.strands.length; i++) {
    const pts = result.strands[i];
    const radii = result.strandRadii[i]!;
    for (let k = 0; k < pts.length; k++) {
      const p0 = pts[k], p1 = pts[(k + 1) % pts.length], p2 = pts[(k + 2) % pts.length];
      const sag = new Vector3().addVectors(p0, p2).addScaledVector(p1, -2).length();
      if (sag < 1e-12) continue;
      const h = 0.5 * (p0.distanceTo(p1) + p1.distanceTo(p2));
      assert.ok((h * h) / sag > 0.8 * radii[k], `strand ${i} bend at ${k} respects its own tube`);
    }
  }
});


test('the curvature ceiling applies even when nothing else asks for a solve', () => {
  // With regularize 0 and slack 1, every other rest value comes from the drawn
  // curve and the driver's "provably a no-op" skip fires when nothing touches.
  // The ceiling is the exception: its rest value comes from the YARN's radius,
  // so the drawn fabric can violate it outright — the skip used to ignore that
  // and hand back the input untouched, silently dropping the bend limit.
  const geometry: Geometry = { cellType: 'quad', mesh: makeParametricMesh(gridMap(2.7, 2.7), { nu: 3, nv: 3 }) };
  const width = constantWidth(0.02);
  const analysis = analyze(geometry, omegaPattern, { width, clearance: 0.15 });
  const drawn = applyWidth(generateStrands(analysis, omegaPattern, {}), width);

  const worstBend = (res: typeof drawn): number => {
    let worst = Infinity;
    for (let i = 0; i < res.strands.length; i++) {
      const pts = res.strands[i];
      const last = res.strandClosed[i] ? pts.length : pts.length - 2;
      for (let k = 0; k < last; k++) {
        const p0 = pts[k], p1 = pts[(k + 1) % pts.length], p2 = pts[(k + 2) % pts.length];
        const sag = new Vector3().addVectors(p0, p2).addScaledVector(p1, -2).length();
        if (sag < 1e-12) continue;
        const h = 0.5 * (p0.distanceTo(p1) + p1.distanceTo(p2));
        worst = Math.min(worst, (h * h) / sag);
      }
    }
    return worst;
  };

  const { result, applied } = relaxStrands(drawn, analysis, {
    regularize: 0, slack: 1, minBendRadius: 6, substeps: 12,
  });
  assert.equal(applied, true, 'a violated ceiling is work to do, not a no-op');
  assert.ok(worstBend(result) > worstBend(drawn), 'the sharpest bend opened up');
});

test('regularizing removes kinks rather than creating them', () => {
  // Omega's tall arches are the case that exposed the difference. Targeting zero
  // curvature is unsatisfiable at fixed segment lengths, so the solver used to
  // flatten most of the strand and concentrate the leftover turning into a kink;
  // targeting the strand's MEAN curvature only asks for a redistribution.
  const geometry: Geometry = { cellType: 'quad', mesh: makeParametricMesh(gridMap(2.7, 2.7), { nu: 3, nv: 3 }) };
  const width = constantWidth(0.03);
  const analysis = analyze(geometry, omegaPattern, { width, clearance: 0.15 });
  const drawn = applyWidth(generateStrands(analysis, omegaPattern, {}), width);

  /** Sharpest turn on any strand, as a multiple of that strand's typical turn. */
  const kinkiness = (r: typeof drawn): number => {
    let worst = 0;
    for (let i = 0; i < r.strands.length; i++) {
      const pts = r.strands[i];
      const ks: number[] = [];
      for (let k = 0; k + 2 < pts.length; k++) {
        const h = 0.5 * (pts[k].distanceTo(pts[k + 1]) + pts[k + 1].distanceTo(pts[k + 2]));
        if (h < 1e-12) continue;
        ks.push(new Vector3().addVectors(pts[k], pts[k + 2]).addScaledVector(pts[k + 1], -2).length() / (h * h));
      }
      if (ks.length < 4) continue;
      ks.sort((a, b) => a - b);
      worst = Math.max(worst, ks[ks.length - 1] / (ks[Math.floor(ks.length / 2)] || 1e-9));
    }
    return worst;
  };

  const before = kinkiness(drawn);
  let previous = Infinity;
  for (const regularize of [0, 0.5, 1]) {
    const { result } = relaxStrands(drawn, analysis, { substeps: 12, iterations: 3, regularize });
    const after = kinkiness(result);
    assert.ok(after <= before * 1.05, `regularize ${regularize}: ${before} → ${after}, no worse than drawn`);
    assert.ok(after <= previous * 1.05, 'and more regularization is never kinkier');
    previous = after;
  }
});


test('a relaxation job survives the round trip a worker puts it through', () => {
  const { analysis, drawn } = TIGHT();

  // What the worker receives is typed arrays, and what it sends back is typed
  // arrays. If that reduction loses anything, the off-thread solve silently
  // disagrees with the in-thread one — so the two are required to be identical.
  const surface = toSurfaceData(analysis, drawn);
  const job = toRelaxJob(drawn, surface);
  const rebuilt = toWeaveResult(job, job.positions);

  assert.equal(rebuilt.strands.length, drawn.strands.length);
  for (let i = 0; i < rebuilt.strands.length; i++) {
    assert.equal(rebuilt.strandClosed[i], drawn.strandClosed[i]);
    assert.equal(rebuilt.strandFamilies[i], drawn.strandFamilies[i]);
    assert.equal(rebuilt.strands[i].length, drawn.strands[i].length);
    for (let k = 0; k < rebuilt.strands[i].length; k++) {
      assert.equal(rebuilt.strands[i][k].distanceTo(drawn.strands[i][k]), 0);
    }
  }

  // And solving from the reduced surface data gives exactly what solving from
  // the Analysis gives — the worker runs the same solve, not a similar one.
  const options = { substeps: 8, iterations: 3 };
  const direct = relaxStrands(drawn, analysis, options);
  const viaJob = relaxStrands(rebuilt, surface, options);

  assert.equal(viaJob.applied, direct.applied);
  assert.equal(viaJob.report.contacts, direct.report.contacts);
  assert.equal(viaJob.report.penetration, direct.report.penetration);
  for (let i = 0; i < direct.result.strands.length; i++) {
    for (let k = 0; k < direct.result.strands[i].length; k++) {
      assert.equal(viaJob.result.strands[i][k].distanceTo(direct.result.strands[i][k]), 0,
        `strand ${i} sample ${k} identical through the worker payload`);
    }
  }
});

test('pinned strands are ground: they never move, everything else settles against them', () => {
  // Two parallel strands closer than their radii allow. Pin one; only the other
  // may resolve the overlap, and the pinned one must come back byte-identical.
  const n = 12;
  const r = 0.05;
  const line = (y: number) => [...Array(n)].map((_, i) => new Vector3(i * 0.1, y, 0));
  const input = {
    strands: [line(0), line(0.06)], // 0.06 apart, 2r = 0.1 needed
    strandRadii: [Array(n).fill(r), Array(n).fill(r)],
    strandFamilies: [0, 0] as (0 | 1 | 2)[],
    strandClosed: [false, false],
  };
  const surface = {
    centers: new Float64Array(0), normals: new Float64Array(0),
    meanEdge: 0.5, ringPairs: new Int32Array(0),
  };
  const { result, applied } = relaxStrands(input, surface, {
    substeps: 16, regularize: 0, verifyCrossings: false,
    pinnedStrands: new Set([0]),
    maxPenetration: 0.02 * r,
  });
  assert.equal(applied, true);
  for (let k = 0; k < n; k++) {
    assert.equal(result.strands[0][k].distanceTo(input.strands[0][k]), 0, 'pinned strand is untouched');
  }
  let pushed = 0;
  for (let k = 0; k < n; k++) pushed = Math.max(pushed, result.strands[1][k].y);
  assert.ok(pushed > 0.09, `free strand pushed to clearance (reached ${pushed.toFixed(4)})`);
});

test('the border cord settles onto the arches it threads, and the fabric never moves', () => {
  const geometry: Geometry = { cellType: 'quad', mesh: makeParametricMesh(gridMap(4, 4), { nu: 8, nv: 8 }) };
  const width = constantWidth(0.02);
  const analysis = analyze(geometry, weavePattern, { width, clearance: 0.15 });
  const turns: SelvedgeTurn[] = [];
  const fabric = applyWidth(
    joinSelvedges(generateStrands(analysis, weavePattern, {}), analysis, { bulge: 0.6, turns }),
    width,
  );
  const drawn = buildWovenBorder(geometry, turns, { railRadius: 0.02, fabric });
  assert.ok(drawn);

  const { result, report, applied } = relaxBorder(drawn, fabric, analysis, { substeps: 12 });
  assert.equal(applied, true, `border solve applied (penetration ${report.penetration})`);

  // Tension did real work: the cord moved, but stayed a cord — same strand
  // count, same sample counts, finite everywhere.
  assert.equal(result.strands.length, drawn.strands.length);
  let moved = 0;
  for (let s = 0; s < result.strands.length; s++) {
    assert.equal(result.strands[s].length, drawn.strands[s].length);
    for (let k = 0; k < result.strands[s].length; k++) {
      const p = result.strands[s][k];
      assert.ok(Number.isFinite(p.x + p.y + p.z));
      moved = Math.max(moved, p.distanceTo(drawn.strands[s][k]));
    }
  }
  assert.ok(moved > 1e-4, `tension moved the cord (max ${moved.toFixed(5)})`);
  assert.ok(moved < 0.5, `but kept it near where it was drawn (max ${moved.toFixed(3)})`);

  // The threading survived: at each arch the cord is still on opposite sides of
  // the cloth (y = 0) at the two legs. This is the crossing-sign invariant made
  // visible — the solve is REJECTED if any crossing flips, so a passing solve
  // must still thread every arch.
  const pts = result.strands[0];
  const liftNear = (q: Vector3): number => {
    let best = Infinity, y = 0;
    for (const p of pts) { const d = p.distanceTo(q); if (d < best) { best = d; y = p.y; } }
    return y;
  };
  for (const t of turns) {
    const a = liftNear(t.ends[0]), b = liftNear(t.ends[1]);
    assert.ok(Math.sign(a) !== Math.sign(b), `arch at (${t.base.x.toFixed(2)}, ${t.base.z.toFixed(2)}) still threaded`);
  }
});
