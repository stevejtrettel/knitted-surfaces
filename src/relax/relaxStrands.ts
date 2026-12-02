/**
 * Relaxation driver: let the drawn strands settle.
 *
 * `WeaveResult → WeaveResult`. It reads the curves the patterns already produced,
 * treats every sample as a particle, and solves for a configuration where the
 * yarn keeps its length, keeps its curvature, stays on the surface, and — the
 * point of the exercise — does not pass through itself or its neighbours. What
 * comes back has the same strands, the same point counts and the same topology,
 * with the points moved.
 *
 * Because strands cannot cross during the solve, whatever was interlocked stays
 * interlocked: chain-mail rings stay linked, a weave stays woven. Nothing here
 * inspects or maintains that topology, and nothing needs to.
 *
 * Chain mail is the pattern this pays off for most — its rings are drawn rigidly
 * on their faces, and real mail hangs with the rings tilted into each other — but
 * nothing below is chain-mail-specific.
 */

import { Vector3 } from 'three';
import type { Analysis, WeaveResult } from '../weave/types.ts';

import { createState } from './state.ts';
import { SpatialHash } from './spatialHash.ts';
import { anchorBatch, bendBatch, contactBatch, lengthBatch } from './batches.ts';
import { brokenLinks, linkingNumbers } from './linking.ts';
import { toSurfaceData, type SurfaceData } from './payload.ts';
import { flatten, flippedCrossings, witnessCrossings } from './crossings.ts';
import { solverById } from './solvers/index.ts';
import type { ConstraintBatch, ConstraintSet, RelaxState, SolveOptions, SolveReport } from './types.ts';

export interface RelaxOptions {
  /** Substeps. 0 turns the whole pass off. */
  substeps?: number;
  /** Projection sweeps per substep. Default 2 — stiffness comes from substeps. */
  iterations?: number;
  /** Rest-length scale. >1 means more yarn than the drawn path needs. Default 1. */
  slack?: number;
  /** How firmly samples are held to the surface, 0 (loose) … 1 (pinned). Default 0.5. */
  surfacePull?: number;
  /**
   * How strongly the yarn evens out its own curvature, 0 … 1.
   *
   * At 0 the bending rest value IS the drawn curve, so the drawn fabric is an
   * exact equilibrium and only overlaps can move it. At 1 every part of a strand
   * targets that strand's MEAN curvature: the smoothest shape available to a
   * curve of its length.
   *
   * Deliberately not "target zero curvature", which is the obvious reading of
   * straightening a yarn, and is unsatisfiable. Segment lengths are hard constraints and
   * a closed strand's total turning is fixed at 2π, so demanding less curvature
   * everywhere asks for something no shape can deliver; the solver answers by
   * flattening most of the strand and piling the leftover turning into a few
   * triples — the fabric stretches out flat and develops a KINK. Rings hid this,
   * because for them the uniform-curvature shape (a circle) is what "straighter"
   * converges to anyway; omega's tall arches showed it immediately.
   *
   * Evening out the curvature asks only for a redistribution, which is always
   * achievable, and is what "relaxed" should mean for a piece of yarn.
   */
  regularize?: number;
  /** Contact radius as a multiple of the yarn radius. Default 1. */
  radiusScale?: number;
  /** Inverse stiffnesses. Defaults: length hard, bending and contact slightly soft. */
  lengthCompliance?: number;
  bendCompliance?: number;
  contactCompliance?: number;
  /**
   * How far a sample may drift from where it was drawn, as a multiple of the
   * yarn DIAMETER. Default 4.
   *
   * Deliberately measured in yarn, not in cells. Tying it to cell size meant a
   * coarse mesh handed every sample a licence to wander a whole cell, and the
   * fabric visibly tore itself around; a yarn is a yarn whatever mesh it was
   * drawn on, and a few diameters of slop is what "settling" means at any
   * resolution.
   */
  driftBand?: number;
  /**
   * Smallest radius of curvature the yarn may take, as a multiple of its own
   * radius. Below 1 a swept tube intersects itself on the inside of the bend.
   * Default 1.2; 0 disables the constraint.
   */
  minBendRadius?: number;
  /** Ignore contacts between samples fewer than this many steps apart on one strand. */
  contactWindow?: number;
  /** Distinct bearing points kept per pair of strands. Default 24. */
  maxContactsPerPair?: number;
  damping?: number;
  dt?: number;
  solver?: string;
  /** Rebuild the contact set every N substeps. Default 4. */
  contactRefresh?: number;
  /**
   * Check that no ring pulled through another, and discard the solve if one did.
   * Default true. Costs one O(samples) pass per linked pair.
   */
  verifyLinks?: boolean;
  /**
   * Check that no crossing changed sign — the general form of the same question,
   * and the only one a weave can answer. Default true; costs one proximity pass
   * before the solve and a cheap re-evaluation after.
   */
  verifyCrossings?: boolean;
  /**
   * Strand indices to FREEZE: their samples get infinite mass, they contribute
   * no constraints of their own, and contacts against them push one-sidedly.
   * This is how a border cord settles against the fabric it binds without
   * disturbing it — the fabric is ground, the cord is the only thing solving.
   */
  pinnedStrands?: ReadonlySet<number>;
  /**
   * Hold each sample near its drawn height above the surface (the corridor
   * shaped by `surfacePull`). Default true. A border solve turns it off: a cord
   * legitimately lives off the surface at the edge, and how far it stands from
   * the cloth is contact's business, not the drawn value's.
   */
  surfaceCorridor?: boolean;
  /**
   * Deepest overlap the accept gate tolerates. Default: barely more than float
   * noise (1e-3 of the yarn radius) — a solve that creates real overlap from a
   * clear start has failed. A TENSIONED solve (slack < 1) overrides this: it
   * presses yarn together on purpose, and its overlap budget is how much squash
   * the contact compliance is allowed to show.
   */
  maxPenetration?: number;
}

export interface RelaxResult {
  result: WeaveResult;
  report: SolveReport;
  /** False when the solve was rejected and `result` is the untouched input. */
  applied: boolean;
}

const DEFAULTS = {
  substeps: 8,
  iterations: 2,
  slack: 1,
  surfacePull: 0.5,
  regularize: 0.35,
  driftBand: 4,
  minBendRadius: 1.2,
  radiusScale: 1,
  lengthCompliance: 0,
  bendCompliance: 1e-3,
  contactCompliance: 1e-7,
  contactWindow: 3,
  maxContactsPerPair: 24,
  damping: 0.2,
  dt: 1,
  contactRefresh: 4,
  verifyLinks: true,
  verifyCrossings: true,
  solver: 'xpbd',
  pinnedStrands: undefined as ReadonlySet<number> | undefined,
  surfaceCorridor: true,
  maxPenetration: undefined as number | undefined,
};


/**
 * Surface normal to use at each sample: the normal of the nearest face.
 *
 * Samples don't carry the face they came from (patterns return bare points), and
 * they sit above the surface anyway, lifted by the over/under. A nearest-centroid
 * lookup is both cheap and accurate enough — the normal only has to say which way
 * "off the surface" points.
 */
function faceNormalsNear(surface: SurfaceData, scale: number): {
  lookup: (x: number, y: number, z: number) => Vector3 | null;
} {
  const { centers, normals: flatNormals } = surface;
  const faceCount = centers.length / 3;
  const normals: Vector3[] = [];
  for (let f = 0; f < faceCount; f++) {
    normals.push(new Vector3(flatNormals[f * 3], flatNormals[f * 3 + 1], flatNormals[f * 3 + 2]));
  }
  const hash = new SpatialHash(centers, faceCount, Math.max(1e-6, scale * 2));
  const buffer = new Int32Array(1024);

  return {
    lookup(x, y, z) {
      let best = -1;
      let bestDist = Infinity;
      const found = hash.query(x, y, z, buffer);
      for (let q = 0; q < found; q++) {
        const f = buffer[q];
        const dx = centers[f * 3] - x, dy = centers[f * 3 + 1] - y, dz = centers[f * 3 + 2] - z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bestDist) { bestDist = d; best = f; }
      }
      return best >= 0 ? normals[best] : null;
    },
  };
}

const IDLE: SolveReport = {
  particles: 0, constraints: 0, contacts: 0, substeps: 0,
  penetration: 0, initialPenetration: 0, worst: {},
  brokenLinks: -1, flippedCrossings: -1, ms: 0, finite: true,
};

/**
 * A relaxation in progress: the particles, their constraints, and the solver
 * settings, held so the solve can be advanced a step at a time.
 *
 * `relaxStrands` builds one, runs it once and throws it away. The relax demo
 * keeps one alive and steps it, which is the only way to actually watch what the
 * solver is doing — where it finds contacts, which way things move, whether it
 * converges or oscillates. Rest values are captured once at construction, so
 * stepping is genuinely the same solve continued rather than a fresh problem
 * posed against the already-moved yarn.
 */
export interface RelaxSession {
  readonly particles: number;
  readonly constraints: number;
  /** Advance the solve. Defaults to the option's substep count. */
  step(substeps?: number): SolveReport;
  /** The yarn as it stands now. */
  result(): WeaveResult;
  /**
   * The same positions as a flat copy — no `Vector3` allocation.
   *
   * `result()` builds one object per sample, which is what the renderer wants
   * and exactly what a progress tick must not do: on a 150k-sample fabric,
   * reporting every few substeps meant allocating 150k vectors dozens of times
   * over, and swamped the solve it was reporting on.
   */
  positions(): Float64Array;
  /** Active contacts right now, in world space — for drawing them. */
  contacts(): { a: Vector3; b: Vector3; overlap: number }[];
  /** Back to the drawn configuration. */
  reset(): void;
}

interface Model {
  state: RelaxState;
  set: ConstraintSet;
  /** Mean yarn radius — the scale for anything measured in yarn. */
  yarnRadius: number;
  /** The contact pairs from the last refresh, for drawing them. */
  contactPairs(): { a: Int32Array; b: Int32Array; rest: Float64Array };
  count: number;
  offsets: number[];
  toResult(): WeaveResult;
  reset(): void;
  solveOptions: SolveOptions;
  solverId: string;
}

function buildModel(input: WeaveResult, surface: SurfaceData, opts: typeof DEFAULTS): Model | null {
  if (input.strands.length === 0) return null;

  // --- Particles -------------------------------------------------------------
  const offsets: number[] = [];
  let count = 0;
  for (const strand of input.strands) { offsets.push(count); count += strand.length; }
  if (count < 2) return null;

  const state = createState(count);
  const radii = new Float64Array(count);
  const strandOf = new Int32Array(count);
  const localIndex = new Int32Array(count);
  const fallbackRadius = 0.01;

  for (let s = 0; s < input.strands.length; s++) {
    const points = input.strands[s];
    const perPoint = input.strandRadii[s];
    for (let k = 0; k < points.length; k++) {
      const i = offsets[s] + k;
      const p = points[k];
      state.positions[i * 3] = p.x;
      state.positions[i * 3 + 1] = p.y;
      state.positions[i * 3 + 2] = p.z;
      const r = perPoint?.[k];
      radii[i] = (Number.isFinite(r) ? (r as number) : fallbackRadius) * opts.radiusScale;
      strandOf[i] = s;
      localIndex[i] = k;
    }
  }

  // Pinned strands are ground: infinite mass, so every projection against them
  // is one-sided. Every solver branch already handles w = 0.
  const pinned = opts.pinnedStrands;
  if (pinned) {
    for (let s = 0; s < input.strands.length; s++) {
      if (!pinned.has(s)) continue;
      for (let k = 0; k < input.strands[s].length; k++) state.invMass[offsets[s] + k] = 0;
    }
  }

  // --- Standing constraints --------------------------------------------------
  const scale = surface.meanEdge;
  const pull = Math.min(1, Math.max(0, opts.surfacePull));
  const surfaceCompliance = 1e-5;
  // Corridors are measured in yarn diameters and capped by the cell, so they
  // mean the same thing on a coarse mesh as on a fine one.
  let meanRadius = 0;
  for (let i = 0; i < count; i++) meanRadius += radii[i];
  meanRadius = count > 0 ? meanRadius / count : 0.01;
  const driftBand = Math.min(scale, opts.driftBand * 2 * meanRadius);
  const surfaceBand = (1 - pull) * driftBand;
  const regularize = Math.min(1, Math.max(0, opts.regularize));
  const normals = faceNormalsNear(surface, scale);

  // Collected as flat arrays and handed to typed batches — see `batches.ts` for
  // why the obvious per-constraint objects are not what runs in the hot loop.
  const lenA: number[] = [], lenB: number[] = [], lenRest: number[] = [];
  const bendA: number[] = [], bendB: number[] = [], bendC: number[] = [], bendRest: number[] = [];
  // Sample spacing at each triple, recorded here rather than looked up later:
  // the length and bend arrays are built strand by strand, so their indices do
  // not correspond, and reading one with the other's index happens to work only
  // when every cell is the same size — which is exactly why the bug this fixes
  // was invisible on a flat grid and produced nonsense on a cylinder.
  const bendSpacing: number[] = [];
  const surfIndex: number[] = [], surfAnchor: number[] = [], surfNormal: number[] = [];
  const tetherIndex: number[] = [], tetherAnchor: number[] = [];

  for (let s = 0; s < input.strands.length; s++) {
    // A pinned strand cannot move, so its own constraints are dead weight —
    // skipping them keeps a border solve's constraint count at cord size even
    // when the pinned fabric is a hundred times larger.
    if (pinned?.has(s)) continue;
    const points = input.strands[s];
    const closed = input.strandClosed[s];
    const n = points.length;
    const base = offsets[s];

    const spans = closed ? n : n - 1;
    for (let k = 0; k < spans; k++) {
      lenA.push(base + k);
      lenB.push(base + ((k + 1) % n));
      lenRest.push(points[k].distanceTo(points[(k + 1) % n]) * opts.slack);
    }

    // Curvature is collected for the whole strand first, because the target each
    // triple relaxes toward is the strand's own mean — a property of the strand,
    // not of the triple.
    const triples = closed ? n : n - 2;
    const first = bendA.length;
    let weighted = 0, weight = 0;
    for (let k = 0; k < triples; k++) {
      bendA.push(base + k);
      bendB.push(base + ((k + 1) % n));
      bendC.push(base + ((k + 2) % n));
      const spacing = 0.5 * (
        points[k].distanceTo(points[(k + 1) % n]) + points[(k + 1) % n].distanceTo(points[(k + 2) % n])
      );
      bendSpacing.push(spacing);
      const sag = new Vector3()
        .addVectors(points[k], points[(k + 2) % n])
        .addScaledVector(points[(k + 1) % n], -2)
        .length();
      bendRest.push(sag);
      // κ ≈ sag / h², weighted by h so uneven sampling doesn't skew the mean.
      if (spacing > 1e-12) { weighted += (sag / (spacing * spacing)) * spacing; weight += spacing; }
    }
    const meanCurvature = weight > 1e-12 ? weighted / weight : 0;
    for (let k = first; k < bendA.length; k++) {
      const spacing = bendSpacing[k];
      const uniform = meanCurvature * spacing * spacing;
      bendRest[k] = bendRest[k] * (1 - regularize) + uniform * regularize;
    }

    for (let k = 0; k < n; k++) {
      const i = base + k;
      const p = points[k];
      const normal = opts.surfaceCorridor ? normals.lookup(p.x, p.y, p.z) : null;
      if (normal) {
        surfIndex.push(i);
        surfAnchor.push(p.x, p.y, p.z);
        surfNormal.push(normal.x, normal.y, normal.z);
      }
      // Free to roam within the drift band (yarn diameters, capped by the
      // cell) of where it was drawn, firm beyond that.
      tetherIndex.push(i);
      tetherAnchor.push(p.x, p.y, p.z);
    }
  }

  const standing: ConstraintBatch[] = [
    lengthBatch(Int32Array.from(lenA), Int32Array.from(lenB), Float64Array.from(lenRest), opts.lengthCompliance),
    bendBatch(Int32Array.from(bendA), Int32Array.from(bendB), Int32Array.from(bendC), Float64Array.from(bendRest), opts.bendCompliance),
    anchorBatch('surface', Int32Array.from(surfIndex), Float64Array.from(surfAnchor), Float64Array.from(surfNormal), surfaceBand, surfaceCompliance),
    anchorBatch('tether', Int32Array.from(tetherIndex), Float64Array.from(tetherAnchor), null, driftBand, 1e-5),
  ];

  // The yarn may not bend tighter than its own tube, or it pinches through
  // itself — the one way a single strand can violate its own thickness. This is
  // a physical bound like contact, not a preference like the bend constraint, so
  // it gets contact's near-hard compliance rather than `bendCompliance` (which
  // is soft on purpose — it is the evening-out pass). With the soft value, the
  // contact pressure inside a settled fabric simply out-projected the ceiling
  // and rings bent tighter than their own tube.
  if (opts.minBendRadius > 0 && bendA.length > 0) {
    const limit = new Float64Array(bendA.length);
    for (let k = 0; k < bendA.length; k++) {
      const spacing = bendSpacing[k];
      limit[k] = (spacing * spacing) / (opts.minBendRadius * radii[bendA[k]]);
    }
    standing.push(bendBatch(
      Int32Array.from(bendA), Int32Array.from(bendB), Int32Array.from(bendC),
      limit, 1e-7, true,
    ));
  }

  // --- Contacts (rebuilt against the live positions) --------------------------
  let maxRadius = 0;
  for (let i = 0; i < count; i++) maxRadius = Math.max(maxRadius, radii[i]);
  const cellSize = Math.max(1e-6, maxRadius * 2);

  // Two strands that touch do so AT A PLACE — one bearing point per crossing,
  // maybe two where a pair of rings pulls apart in opposite directions. The
  // samples all around that place are close too, but they are the same contact
  // seen repeatedly, and turning each into its own constraint is both enormously
  // expensive (a chain-mail patch of 2000 rings produced 1.5M of them) and
  // actively wrong: interlocked rings are *supposed* to have neighbouring samples
  // within a yarn's width, and pushing every such pair to arm's length fights the
  // interlocking rather than resolving it.
  //
  // So candidates are reduced to the local minima of distance: per pair of
  // strands, keep the closest sample pair, plus any other that is well separated
  // along BOTH strands (a genuinely different bearing point). That is the
  // "persistent contact that slides" the yarn-simulation literature settles on —
  // the contact belongs to the pair of strands, and its location migrates.
  const MAX_PER_PAIR = opts.maxContactsPerPair;
  interface Candidate { i: number; j: number; d2: number; }

  /** Cyclic index distance along a strand, in samples. */
  const along = (a: number, b: number): number => {
    const strand = strandOf[a];
    const n = input.strands[strand].length;
    const gap = Math.abs(localIndex[a] - localIndex[b]);
    return input.strandClosed[strand] ? Math.min(gap, n - gap) : gap;
  };

  /**
   * How many samples make up one bearing point, per strand.
   *
   * Two candidate pairs belong to the same contact when they are within a yarn
   * DIAMETER of each other along the strand — that is the physical size of the
   * region where two yarns press together. Measuring it in samples instead (the
   * obvious thing) makes it depend on how finely the pattern happened to sample
   * its curve: at chain mail's 72 samples per ring a fixed window of 3 covers a
   * fifth of a bearing point, so a single contact region was filling the whole
   * per-pair budget and other regions got no constraint at all.
   */
  const clusterWindow = new Int32Array(input.strands.length);
  // Same-strand exclusion, in the same currency and for the same reason: counted
  // in SAMPLES it depends on how finely the pattern sampled its curve, and at
  // chain mail's spacing half the contact set was consecutive samples of one
  // ring pushing themselves to arm's length against their own hard length
  // constraints. Physically a strand cannot fold back onto itself in less than
  // ~π·minBendRadius of arc (≈ 1.9 diameters), so pairs within 1.5 diameters
  // along the strand are its own thickness, never a genuine self-contact.
  const selfWindow = new Int32Array(input.strands.length);
  for (let s = 0; s < input.strands.length; s++) {
    const points = input.strands[s];
    if (points.length < 2) { clusterWindow[s] = opts.contactWindow; selfWindow[s] = opts.contactWindow; continue; }
    let length = 0;
    for (let k = 1; k < points.length; k++) length += points[k].distanceTo(points[k - 1]);
    const spacing = length / (points.length - 1);
    const diameter = 2 * radii[offsets[s]];
    const samplesPerDiameter = diameter / Math.max(1e-9, spacing);
    clusterWindow[s] = Math.max(opts.contactWindow, Math.round(samplesPerDiameter));
    selfWindow[s] = Math.max(opts.contactWindow, Math.round(1.5 * samplesPerDiameter));
  }

  // Reused across rebuilds; sized for the worst plausible crowding of one cell.
  const neighbourBuffer = new Int32Array(4096);

  // Kept so the relax demo can draw the contacts the solver is acting on.
  let lastContacts: { a: Int32Array; b: Int32Array; rest: Float64Array } =
    { a: new Int32Array(0), b: new Int32Array(0), rest: new Float64Array(0) };

  const set: ConstraintSet = {
    standing,
    refreshContacts(live: RelaxState): ConstraintBatch[] {
      const hash = new SpatialHash(live.positions, count, cellSize);
      const perPair = new Map<number, Candidate[]>();
      const strandCount = input.strands.length;

      for (let i = 0; i < count; i++) {
        const x = live.positions[i * 3], y = live.positions[i * 3 + 1], z = live.positions[i * 3 + 2];
        const found = hash.query(x, y, z, neighbourBuffer);
        for (let q = 0; q < found; q++) {
          const j = neighbourBuffer[q];
          if (j <= i) continue; // each pair once
          // Two pinned samples can never resolve anything between them — and on
          // a border solve, fabric-fabric pairs are almost all of the fabric.
          if (live.invMass[i] === 0 && live.invMass[j] === 0) continue;
          // Neighbours along one strand are always "touching"; only look far
          // enough along it that a genuine self-contact is what we find.
          if (strandOf[i] === strandOf[j] && along(i, j) <= selfWindow[strandOf[i]]) continue;

          const rest = radii[i] + radii[j];
          const dx = live.positions[j * 3] - x;
          const dy = live.positions[j * 3 + 1] - y;
          const dz = live.positions[j * 3 + 2] - z;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > rest * rest) continue;

          const key = strandOf[i] * strandCount + strandOf[j];
          let list = perPair.get(key);
          if (!list) { list = []; perPair.set(key, list); }

          // Same bearing point as one we already have? Keep the closer sample.
          const windowI = clusterWindow[strandOf[i]];
          const windowJ = clusterWindow[strandOf[j]];
          let merged = false;
          for (let k = 0; k < list.length; k++) {
            const held = list[k];
            if (along(i, held.i) <= windowI && along(j, held.j) <= windowJ) {
              if (d2 < held.d2) list[k] = { i, j, d2 };
              merged = true;
              break;
            }
          }
          if (merged) continue;
          if (list.length < MAX_PER_PAIR) { list.push({ i, j, d2 }); continue; }
          let worst = 0;
          for (let k = 1; k < list.length; k++) if (list[k].d2 > list[worst].d2) worst = k;
          if (d2 < list[worst].d2) list[worst] = { i, j, d2 };
        }
      }

      const a: number[] = [], b: number[] = [], rest: number[] = [];
      for (const list of perPair.values()) {
        for (const c of list) {
          a.push(c.i); b.push(c.j); rest.push(radii[c.i] + radii[c.j]);
        }
      }
      lastContacts = { a: Int32Array.from(a), b: Int32Array.from(b), rest: Float64Array.from(rest) };
      return [contactBatch(lastContacts.a, lastContacts.b, lastContacts.rest, opts.contactCompliance)];
    },
  };

  const drawn = state.positions.slice();

  return {
    state,
    set,
    count,
    offsets,
    contactPairs: () => lastContacts,
    yarnRadius: meanRadius,
    reset() {
      state.positions.set(drawn);
      state.velocities.fill(0);
    },
    toResult(): WeaveResult {
      const strands = input.strands.map((points, s) =>
        points.map((_, k) => {
          const i = offsets[s] + k;
          return new Vector3(state.positions[i * 3], state.positions[i * 3 + 1], state.positions[i * 3 + 2]);
        }),
      );
      return { ...input, strands };
    },
    solverId: opts.solver,
    solveOptions: {
      substeps: opts.substeps,
      iterations: opts.iterations,
      dt: opts.dt,
      damping: opts.damping,
      // Never move further in one substep than the yarn is thick, or a strand
      // could step straight through its neighbour and quietly change the topology.
      maxDisplacement: Math.max(1e-6, maxRadius * 0.8),
      contactRefresh: opts.contactRefresh,
    },
  };
}

/** Start a relaxation that can be stepped. Null if there is nothing to relax. */
/**
 * The mesh context relaxation needs, given either as the `Analysis` it came from
 * (the ordinary case) or already reduced to typed arrays (what a worker gets,
 * since an `Analysis` cannot cross a `postMessage`).
 */
export type RelaxContext = Analysis | SurfaceData;

const asSurface = (context: RelaxContext, input: WeaveResult): SurfaceData =>
  'meanEdge' in context ? context : toSurfaceData(context, input);

export function createRelaxSession(
  input: WeaveResult,
  context: RelaxContext,
  options: RelaxOptions = {},
): RelaxSession | null {
  const opts = { ...DEFAULTS, ...options };
  const model = buildModel(input, asSurface(context, input), opts);
  if (!model) return null;
  const solver = solverById(model.solverId);

  return {
    particles: model.count,
    constraints: model.set.standing.reduce((n, b) => n + b.count, 0),
    step(substeps?: number): SolveReport {
      return solver.solve(model.state, model.set, {
        ...model.solveOptions,
        substeps: substeps ?? model.solveOptions.substeps,
      });
    },
    result: () => model.toResult(),
    positions: () => model.state.positions.slice(),
    reset: () => model.reset(),
    contacts() {
      model.set.refreshContacts(model.state);
      const { a, b, rest } = model.contactPairs();
      const p = model.state.positions;
      const out: { a: Vector3; b: Vector3; overlap: number }[] = [];
      for (let k = 0; k < a.length; k++) {
        const i = a[k] * 3, j = b[k] * 3;
        const d = Math.hypot(p[j] - p[i], p[j + 1] - p[i + 1], p[j + 2] - p[i + 2]);
        if (d >= rest[k]) continue;
        out.push({
          a: new Vector3(p[i], p[i + 1], p[i + 2]),
          b: new Vector3(p[j], p[j + 1], p[j + 2]),
          overlap: rest[k] - d,
        });
      }
      return out;
    },
  };
}

export function relaxStrands(
  input: WeaveResult,
  context: RelaxContext,
  options: RelaxOptions = {},
): RelaxResult {
  const opts = { ...DEFAULTS, ...options };
  if (opts.substeps < 1) return { result: input, report: IDLE, applied: false };

  const surface = asSurface(context, input);
  const model = buildModel(input, surface, opts);
  if (!model) return { result: input, report: IDLE, applied: false };

  // Every standing constraint takes its rest value from the drawn curve unless
  // `regularize` or `slack` says otherwise, so when neither does AND nothing is
  // touching, the drawn fabric is already the answer and the solve is provably a
  // no-op worth skipping. One exception: the curvature ceiling's rest value comes
  // from the YARN's radius, not from the drawn curve, so the drawn fabric can
  // violate it outright — skipping then would silently ignore the bend limit the
  // caller asked for.
  const perturbed = opts.regularize > 0 || opts.slack !== 1;
  const ceiling = model.set.standing.find((b) => b.kind === 'curvature');
  const withinCeiling = !ceiling || ceiling.maxViolation(model.state) <= 0;
  if (!perturbed && withinCeiling && model.set.refreshContacts(model.state).every((b) => b.count === 0)) {
    return {
      result: input,
      report: { ...IDLE, particles: model.count, constraints: model.set.standing.reduce((n, b) => n + b.count, 0) },
      applied: false,
    };
  }

  // Linking numbers before the solve, so we can prove afterwards that nothing
  // pulled through. Only rings have them; everything else reports -1.
  const pairs: [number, number][] = [];
  if (opts.verifyLinks) {
    for (let k = 0; k < surface.ringPairs.length; k += 2) {
      pairs.push([surface.ringPairs[k], surface.ringPairs[k + 1]]);
    }
  }
  const linksBefore = pairs.length > 0 ? linkingNumbers(input, pairs) : null;

  // Crossing signs, witnessed generously wide of the yarn so a strand has to
  // travel through a witnessed pair to escape unnoticed.
  const witnesses = opts.verifyCrossings
    ? witnessCrossings(flatten(input), { margin: 6 * model.yarnRadius })
    : [];

  const report = solverById(model.solverId).solve(model.state, model.set, model.solveOptions);

  // Discard a solve that failed rather than let it near a render. Non-finite is
  // the obvious case; the subtler one is a solve that made things WORSE, which
  // happens when the yarn is simply too thick to fit the pattern — contacts then
  // fight each other, and every one of them can only be satisfied by violating
  // another. Better to hand back the drawn fabric and say so.
  if (!report.finite) return { result: input, report, applied: false };
  // "Increased the deepest overlap" includes creating overlap where there was
  // none: 0 → anything is an increase, and a fabric that started clear and came
  // back interpenetrating is exactly the failure this gate exists to catch. The
  // default floor only forgives float-level noise, scaled by the yarn itself;
  // a tensioned solve raises it via `maxPenetration`, because pressing yarn
  // together is its purpose and some compliant squash is the correct outcome.
  const overlapFloor = opts.maxPenetration ?? 1e-3 * model.yarnRadius;
  if (report.penetration > Math.max(report.initialPenetration * (1 + 1e-6), overlapFloor)) {
    return { result: input, report, applied: false };
  }

  const relaxed = model.toResult();
  if (witnesses.length > 0) {
    report.flippedCrossings = flippedCrossings(witnesses, flatten(relaxed));
    // Strand passed through strand: the over/under pattern that makes this a
    // weave rather than a heap of string is no longer the one we drew.
    if (report.flippedCrossings > 0) return { result: input, report, applied: false };
  }
  if (linksBefore) {
    report.brokenLinks = brokenLinks(linksBefore, linkingNumbers(relaxed, pairs));
    // Yarn pulled through yarn. Contact should have prevented it, but between
    // samples and between rebuilds it can still happen — and a fabric that came
    // undone is worse than one that never settled.
    if (report.brokenLinks > 0) return { result: input, report, applied: false };
  }

  return { result: relaxed, report, applied: true };
}
