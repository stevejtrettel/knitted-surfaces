/**
 * The woven border — a cord that threads through the row of selvedge turns.
 *
 * `border.ts` binds an edge the way a hem does: a smooth ring, inset from the
 * boundary, lying under the cloth. It never touches the fabric, which is what
 * makes it read as a frame rather than as part of the weave. This module is the
 * other finish: the selvedge pass leaves a row of little arches standing out
 * past the edge (`weave/selvedge.ts`), and a cord run along that row, dipping
 * under each arch and rising over the gap after it, is woven *into* the cloth —
 * a rod through a row of rings.
 *
 * **Topology decides the crossings; geometry decides the track.** The split is
 * the design, learned twice over:
 *
 *  - The crossings — where the cord passes over or under yarn — come from the
 *    TURNS the selvedge pass reports, never from geometric search. An earlier
 *    version hunted crossings by proximity, and any surface whose fabric merely
 *    comes near its own boundary (Dini's coils wind within a stitch of the
 *    inner edge) fed it false crossings that dragged the cord off the edge.
 *  - The in-plane track — how far outboard or inboard the cord rides — is
 *    MEASURED from the fabric, because the mesh boundary is not where the
 *    fabric's edge is. Offset stitches (the loop stitch above all) overhang one
 *    edge of the cloth by most of a cell and stop short of the opposite one; a
 *    cord that trusts the mesh boundary floats in air along one side and cuts
 *    through the stitches on the other. The measurement is a heavily smoothed
 *    silhouette — the fringe's trend, not each stitch's bump — so it cannot
 *    invent crossings; at worst it drifts the track, and the cap keeps even
 *    that within a cell.
 *
 * The construction, per boundary loop:
 *
 *     cord(s) = boundary(s) + outward(s)·ride(s) + normal(s)·lift(s)
 *
 * in arc length `s` along the smoothed mesh boundary. `ride` follows the
 * fabric's own silhouette, just inside its outermost fringe; `lift` is the
 * weave: ±amplitude at the arch legs, raised-cosine in between. Sides come from
 * strict ALTERNATION along the row of legs — under, over, under, over. Where
 * arches are disjoint that is exactly "dip under each arch, rise over the gap";
 * where arches interleave (triaxial's three families end on the same edges and
 * their arches overlap along the boundary) per-arch threading would force the
 * cord to stay high or low across whole stitches — the "doubled-up" look — while
 * alternation gives the classic over-one-under-the-next binding. Every arch
 * contributes two legs, so the row is always EVEN and alternation closes round
 * the loop with no seam to place.
 *
 * The requested `railRadius` is capped so the cord can never grow thicker than
 * the eyes it threads; past that it would stop being a binding and start being a
 * sausage laid over the fabric.
 *
 * NOT DONE — ring eyes. A selvedge arch is only one kind of eye along an edge.
 * Chain mail has no loose ends to turn, but its edge is not eyeless: the
 * boundary row of rings comes PRE-closed, and a cord through those rings — a
 * wire through the last row of mail — is the same construction. The extractor
 * would emit one eye per boundary-face ring (`ringPairs` already knows which
 * strand sits on which face): base = ring centre projected to the boundary
 * loop, legs = where the ring crosses the cord's path. The one structural
 * change the sweep needs is a per-eye IN-PLANE offset — ring eyes sit inboard
 * of the boundary line where arches bulge outboard — i.e. `stand` becomes
 * per-node instead of uniform. Everything downstream (nodes, lift,
 * flat-run gaps, the relaxed tensioning) is unchanged.
 */

import { Vector3 } from 'three';
import type { Geometry } from '../geometry/types.ts';
import type { WeaveResult } from './types.ts';
import type { SelvedgeTurn } from './selvedge.ts';
import { boundaryIndexLoops, boundaryInwardDirections } from '../geometry/boundary.ts';
import { arcLengths } from './resample.ts';

export interface WovenBorderOptions {
  /** Tube radius the cord will be drawn at — it has to clear the yarn by this. */
  railRadius: number;
  /** Extra room between cord and yarn, as a fraction of the two radii. Default 0.25. */
  clearance?: number;
  /**
   * Swing, as a multiple of the bare clearance. Default 1: just enough to clear
   * what it crosses and no more, which is what keeps it reading as stiff. Raise
   * it to make the interlacing obvious at the cost of the frame looking bent.
   */
  weave?: number;
  /** Minimum samples per span between consecutive legs. Default 8. */
  smoothness?: number;
  /**
   * Stop weaving and lie flat where consecutive arches are further apart than
   * this multiple of the typical span. Default 2.
   *
   * A boundary is not obliged to turn all the way round: the loop stitch only
   * has strand ends on two sides of a flat grid, so two of its edges carry no
   * turns at all. The cord still goes all the way round — a binding that stops
   * half way leaves the edge raw — it just stops undulating over stretches with
   * nothing to thread, instead of drawing one slow wave across the void.
   */
  maxGap?: number;
  /**
   * The fabric the cord binds. Required for the TRACK, not the crossings: the
   * cord rides just inside the fabric's own silhouette, because the mesh
   * boundary is not where an offset stitch's edge actually is.
   */
  fabric: WeaveResult;
  /**
   * If given, filled with why the cord came out the way it did — how many
   * arches were offered, placed, dropped, and how many loops made a cord. The
   * relax lab reads this so "no cord" is never silent.
   */
  stats?: WovenBorderStats;
}

export interface WovenBorderStats {
  /** Arches whose legs were located on a boundary loop. */
  placed: number;
  /** Arches skipped because their eye is narrower than the cord can dip into. */
  narrow: number;
  /** Boundary loops that ended up with a cord. */
  loops: number;
}

/**
 * One leg of one arch, located on a boundary loop. `side` — which face of the
 * cloth the cord is on here — is assigned by strict alternation over the sorted
 * row (see the module header for why that beats per-arch assignment when
 * arches interleave).
 */
interface Node {
  s: number;
  side: 1 | -1;
  /**
   * Off-surface direction at this leg. Carried per node and slerped between
   * them, because re-deriving it mid-span from an interpolated outward is
   * ill-conditioned: between two distant arches the boundary can swing until
   * outward is nearly parallel to the tangent, the cross product collapses, and
   * the cord snaps to the far side of the cloth in one step.
   */
  normal: Vector3;
}

/**
 * Interpolate two unit directions along the great circle between them.
 *
 * Has to be a slerp, not a lerp: consecutive arches can be far enough apart that
 * their normals are nearly opposite (a boundary that doubles back, or a run with
 * only a handful of turns on it), and a lerp then passes through the origin —
 * the normalize blows up and the cord snaps across twice the stand-off in a
 * single step. A slerp swings smoothly round instead.
 */
function slerpDir(a: Vector3, b: Vector3, t: number): Vector3 {
  const dot = Math.min(1, Math.max(-1, a.dot(b)));
  const theta = Math.acos(dot);
  if (theta < 1e-4 || theta > Math.PI - 1e-4) return a.clone();
  const s = Math.sin(theta);
  return a.clone()
    .multiplyScalar(Math.sin((1 - t) * theta) / s)
    .addScaledVector(b, Math.sin(t * theta) / s);
}

/** Point and (unnormalized) tangent at an arc length along a closed polyline. */
function sampler(loop: Vector3[], cum: number[]) {
  const n = loop.length;
  const total = cum[n];
  return (s: number): { point: Vector3; tangent: Vector3 } => {
    const t = total > 0 ? ((s % total) + total) % total : 0;
    let lo = 0, hi = n;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= t) lo = mid; else hi = mid;
    }
    const width = cum[lo + 1] - cum[lo];
    const f = width > 1e-12 ? (t - cum[lo]) / width : 0;
    const a = loop[lo % n], b = loop[(lo + 1) % n];
    return { point: new Vector3().lerpVectors(a, b, f), tangent: new Vector3().subVectors(b, a) };
  };
}

/**
 * Chaikin applied to positions and to the frame together.
 *
 * The frame has to be blended by the same weights as the points it belongs to,
 * or the smoothed curve ends up carrying directions from somewhere else. Chaikin
 * is a linear combination, so this is just the same arithmetic run three times.
 */
function chaikinFrame(pts: Vector3[], out: Vector3[], nrm: Vector3[], rounds: number) {
  let P = pts, O = out, N = nrm;
  for (let r = 0; r < rounds && P.length >= 3; r++) {
    const p: Vector3[] = [], o: Vector3[] = [], n: Vector3[] = [];
    for (let i = 0; i < P.length; i++) {
      const j = (i + 1) % P.length;
      p.push(new Vector3().lerpVectors(P[i], P[j], 0.25), new Vector3().lerpVectors(P[i], P[j], 0.75));
      o.push(new Vector3().lerpVectors(O[i], O[j], 0.25), new Vector3().lerpVectors(O[i], O[j], 0.75));
      n.push(new Vector3().lerpVectors(N[i], N[j], 0.25), new Vector3().lerpVectors(N[i], N[j], 0.75));
    }
    P = p; O = o; N = n;
  }
  for (const v of O) if (v.lengthSq() > 1e-20) v.normalize();
  for (const v of N) if (v.lengthSq() > 1e-20) v.normalize();
  return { points: P, outward: O, normal: N };
}

/** Nearest arc-length position on a closed polyline (with cumulative lengths). */
function project(loop: Vector3[], cum: number[], p: Vector3): number {
  let bestS = 0, bestD2 = Infinity;
  const ab = new Vector3(), ap = new Vector3(), q = new Vector3();
  for (let k = 0; k < loop.length; k++) {
    const a = loop[k], b = loop[(k + 1) % loop.length];
    ab.subVectors(b, a);
    const len2 = ab.lengthSq();
    const t = len2 > 1e-20 ? Math.max(0, Math.min(1, ap.subVectors(p, a).dot(ab) / len2)) : 0;
    q.copy(a).addScaledVector(ab, t);
    const d2 = q.distanceToSquared(p);
    if (d2 < bestD2) { bestD2 = d2; bestS = cum[k] + t * Math.sqrt(len2); }
  }
  return bestS;
}

/** Forward distance from node `i` to the next one, wrapping round the loop. */
function spanAt(group: Node[], i: number, perimeter: number): number {
  const span = group[(i + 1) % group.length].s - group[i].s;
  return span > 0 ? span : span + perimeter;
}

/**
 * How far the fabric actually reaches at each vertex of a boundary loop, as a
 * signed outward offset — positive past the edge, negative where the fabric
 * stops short of it. The profile is a max over samples and therefore spiky, so
 * it is smoothed HEAVILY: this is the line the frame is bent to, and a frame is
 * stiff — it should take the broad shape of the fringe and ignore every
 * stitch's individual bump. The clamp bounds what any single stray measurement
 * (a neighbouring coil of the surface passing close to the edge) can do: drift
 * the track by at most a cell, never invent a crossing.
 */
function fringeSilhouette(
  fabric: WeaveResult,
  spine: Vector3[],
  outward: Vector3[],
  scale: number,
): Float64Array {
  const n = spine.length;
  const cell = Math.max(1e-6, 3 * scale);
  // Numeric keys: string keys cost more than the projection they index.
  const grid = new Map<number, number[]>();
  const key = (x: number, y: number, z: number) => (x * 73856093) ^ (y * 19349663) ^ (z * 83492791);
  const at = (v: number) => Math.floor(v / cell);
  for (let i = 0; i < n; i++) {
    const k = key(at(spine[i].x), at(spine[i].y), at(spine[i].z));
    const b = grid.get(k);
    if (b) b.push(i); else grid.set(k, [i]);
  }

  const reach = new Float64Array(n).fill(-Infinity);
  const d = new Vector3();
  for (const strand of fabric.strands) {
    for (const p of strand) {
      let best = -1, bestD2 = Infinity;
      const cx = at(p.x), cy = at(p.y), cz = at(p.z);
      for (let x = cx - 1; x <= cx + 1; x++)
        for (let y = cy - 1; y <= cy + 1; y++)
          for (let z = cz - 1; z <= cz + 1; z++) {
            const b = grid.get(key(x, y, z));
            if (!b) continue;
            for (const i of b) {
              const d2 = spine[i].distanceToSquared(p);
              if (d2 < bestD2) { bestD2 = d2; best = i; }
            }
          }
      if (best < 0) continue;
      const off = d.subVectors(p, spine[best]).dot(outward[best]);
      if (off > reach[best]) reach[best] = off;
    }
  }

  // Stretches with no fabric near them inherit their neighbours', so the track
  // stays continuous all the way round; a loop with no fabric at all sits on
  // the boundary.
  let seen = -Infinity;
  for (let k = 0; k < 2 * n; k++) {
    const i = k % n;
    if (reach[i] > -Infinity) seen = reach[i];
    else if (seen > -Infinity) reach[i] = seen;
  }
  for (let i = 0; i < n; i++) {
    reach[i] = reach[i] > -Infinity ? Math.max(-1.2 * scale, Math.min(1.2 * scale, reach[i])) : 0;
  }

  const tmp = new Float64Array(n);
  for (let pass = 0; pass < 60; pass++) {
    for (let i = 0; i < n; i++) {
      tmp[i] = 0.25 * reach[(i - 1 + n) % n] + 0.5 * reach[i] + 0.25 * reach[(i + 1) % n];
    }
    reach.set(tmp);
  }
  return reach;
}

/**
 * Build the cord that threads the selvedge turns, or null if there is nothing to
 * thread (no turns, no boundary, or too few turns on any one loop to make a
 * ring). Returns ordinary strands, so it renders and exports like the fabric.
 */
export function buildWovenBorder(
  geometry: Geometry,
  turns: SelvedgeTurn[],
  opts: WovenBorderOptions,
): WeaveResult | null {
  const stats = opts.stats;
  if (stats) { stats.placed = 0; stats.narrow = 0; stats.loops = 0; }

  // A binding goes right the way round, unconditionally: any open mesh gets a
  // cord on every boundary loop. Turns decide where it WEAVES; where there are
  // none (chain mail's pre-closed rings, a stitch that closes around a
  // cylinder's wrap, a selvedge turned off) the cord runs flat along the
  // fabric's edge instead of not existing. Null means one thing only: the mesh
  // has no boundary.
  const indexLoops = boundaryIndexLoops(geometry.mesh);
  if (indexLoops.length === 0) return null;

  const clearance = opts.clearance ?? 0.25;
  const weave = opts.weave ?? 1;
  const smoothness = Math.max(2, opts.smoothness ?? 8);

  // The spine: the mesh's own boundary — the curve the selvedge pass drew the
  // turns on — smoothed so the cord does not inherit the facets, carrying its
  // own outward/normal frame.
  const frames = indexLoops.map((loop) => {
    const pts = loop.map((i) => geometry.mesh.vertices[i]);
    const out = boundaryInwardDirections(geometry.mesh, loop).map((v) => v.negate());
    const m = pts.length;
    const nrm = pts.map((_, i) => {
      const tangent = new Vector3().subVectors(pts[(i + 1) % m], pts[(i - 1 + m) % m]);
      const n = new Vector3().crossVectors(tangent, out[i]);
      return n.lengthSq() > 1e-20 ? n.normalize() : new Vector3();
    });
    return chaikinFrame(pts, out, nrm, 3);
  });
  const cum = frames.map((f) => arcLengths(f.points, true));

  // Scales come from the mesh edge and the turns themselves — the two things
  // that are actually reliable here. (A turn's outreach |apex − base| is NOT: on
  // Kuen and Boy the two joined ends can face nearly opposite ways, the outward
  // directions cancel, and the arch collapses onto its own base.)
  const edges: number[] = [];
  for (const loop of indexLoops) {
    for (let i = 0; i < loop.length; i++) {
      edges.push(geometry.mesh.vertices[loop[i]]
        .distanceTo(geometry.mesh.vertices[loop[(i + 1) % loop.length]]));
    }
  }
  edges.sort((a, b) => a - b);
  const scale = edges[edges.length >> 1];
  if (!(scale > 0)) return null;
  // Yarn thickness from the fabric itself, not from the turns — a flat cord on
  // a turnless edge still needs to know how fat the yarn it lies against is.
  const fabricRadii = opts.fabric.strandRadii
    .flatMap((r) => r ?? [])
    .filter((r) => Number.isFinite(r) && r > 0)
    .sort((a, b) => a - b);
  const yarn = fabricRadii[fabricRadii.length >> 1] ?? 0.01;

  // --- Locate every arch's legs first, and measure its eye -------------------
  // The eyes are measured BEFORE the cord is sized, because the cord must be
  // sized to them: a corner weave's arches sit a third of a cell apart, and a
  // cord chosen from the cell scale alone can never dip through them.
  interface Arch { li: number; a: Node; b: Node; eye: number; yarn: number }
  const arches: Arch[] = [];
  for (const turn of turns) {
    let li = 0, bestD = Infinity;
    for (let k = 0; k < frames.length; k++) {
      const d = project(frames[k].points, cum[k], turn.base);
      const at = sampler(frames[k].points, cum[k])(d).point;
      const dist = at.distanceTo(turn.base);
      if (dist < bestD) { bestD = dist; li = k; }
    }
    const f = frames[li];
    const total = cum[li][f.points.length];
    if (!(total > 1e-9)) continue;

    const sampleNormal = sampler(f.normal.map((v, i) => v.clone().add(f.points[i])), cum[li]);
    const samplePoint = sampler(f.points, cum[li]);
    const legAt = (p: Vector3, side: 1 | -1): Node | null => {
      const s = project(f.points, cum[li], p);
      const normal = sampleNormal(s).point.sub(samplePoint(s).point);
      if (normal.lengthSq() < 1e-20) return null;
      return { s, side, normal: normal.normalize() };
    };
    // Sides are assigned by ALTERNATION over the whole sorted row later; the
    // values here are placeholders. The pairing is kept only to measure the eye.
    const a = legAt(turn.ends[0], -1);
    const b = legAt(turn.ends[1], 1);
    if (!a || !b) continue;
    const forward = ((b.s - a.s) % total + total) % total;
    arches.push({ li, a, b, eye: Math.min(forward, total - forward), yarn: turn.radius });
  }

  // --- Size the cord to the eyes it must thread (if there are any) -----------
  const eyes = arches.map((t) => t.eye).sort((x, y) => x - y);
  const medianEye = eyes.length > 0 ? eyes[eyes.length >> 1] : Infinity;
  const cordRadius = Math.min(opts.railRadius, 0.2 * scale, 0.3 * medianEye);
  const nominalAmplitude = Math.min(
    weave * (cordRadius + yarn) * (1 + clearance),
    Math.max(cordRadius + yarn, 0.4 * scale),
  );
  // The in-plane track: just inside the fabric's own outermost fringe, which is
  // where a binding sits — outboard where stitches overhang the mesh edge,
  // INBOARD where they stop short of it (the loop stitch does both at once, on
  // opposite sides of the same sheet).
  const rides = frames.map((f) =>
    fringeSilhouette(opts.fabric, f.points, f.outward, scale)
      .map((v) => v - (cordRadius + yarn)));

  // Nodes: each arch contributes its two legs. An arch is only skipped when the
  // cord physically cannot pass: its centreline has to descend between two yarn
  // legs `eye` apart, which needs eye ≥ 2·(cordRadius + yarn); the 1.8 allows
  // the ~10% squash a tensioned binding shows anyway.
  const groups: Node[][] = frames.map(() => []);
  for (const arch of arches) {
    if (arch.eye < 1.8 * (cordRadius + arch.yarn)) { if (stats) stats.narrow++; continue; }
    if (stats) stats.placed++;
    groups[arch.li].push(arch.a, arch.b);
  }

  const strands: Vector3[][] = [];
  const strandRadii: number[][] = [];
  const closed: boolean[] = [];

  for (let li = 0; li < groups.length; li++) {
    const f = frames[li];
    const spine = f.points;
    const total = cum[li][spine.length];
    // A mesh can have a boundary loop of zero length — the cross-cap's pinch
    // point is one — and it has no direction to run along.
    if (!(total > 1e-9)) continue;

    const ride = rides[li];
    const rideAt = (s: number): number => {
      const t = ((s % total) + total) % total;
      let lo = 0, hi = spine.length;
      while (lo < hi - 1) { const mid = (lo + hi) >> 1; if (cum[li][mid] <= t) lo = mid; else hi = mid; }
      const w = cum[li][lo + 1] - cum[li][lo];
      const u = w > 1e-12 ? (t - cum[li][lo]) / w : 0;
      return ride[lo % ride.length] + (ride[(lo + 1) % ride.length] - ride[lo % ride.length]) * u;
    };

    // Fewer than two arches on this loop: nothing to weave through, but the
    // binding still goes right the way round — a flat cord along the fabric's
    // own edge. This is what chain mail and wrap-closed stitches get today, and
    // what their pre-closed eyes will lift out of when ring threading lands.
    if (groups[li].length < 4) {
      const atPoint = sampler(spine, cum[li]);
      const atNormal = sampler(f.normal.map((v, i) => v.clone().add(f.points[i])), cum[li]);
      const steps = Math.min(2048, Math.max(smoothness * 8, spine.length * 2));
      const pts: Vector3[] = [];
      for (let k = 0; k < steps; k++) {
        const s = (total * k) / steps;
        const { point, tangent } = atPoint(s);
        if (tangent.lengthSq() > 1e-20) {
          tangent.normalize();
          const normal = atNormal(s).point.sub(atPoint(s).point);
          if (normal.lengthSq() > 1e-20) {
            const outward = new Vector3().crossVectors(normal.normalize(), tangent);
            if (outward.lengthSq() > 1e-20) point.addScaledVector(outward.normalize(), rideAt(s));
          }
        }
        pts.push(point);
      }
      if (pts.length >= 3) {
        strands.push(pts);
        strandRadii.push(pts.map(() => cordRadius));
        closed.push(true);
        if (stats) stats.loops++;
      }
      continue;
    }

    const group = groups[li].sort((a, b) => a.s - b.s);

    // Sides by strict alternation along the row — under, over, under, over.
    // Disjoint arches get exactly "dip under the arch, rise over the gap";
    // interleaved arches get the classic over-one-under-the-next binding
    // instead of riding high across whole stitches. The row is always even (two
    // legs per arch), so alternation closes round the loop with no seam.
    for (let i = 0; i < group.length; i++) group[i].side = i % 2 === 0 ? -1 : 1;

    const spans = group.map((_, i) => spanAt(group, i, total));
    const sortedSpans = [...spans].sort((a, b) => a - b);
    const medianSpan = sortedSpans[sortedSpans.length >> 1];
    // Beyond this, the cord stops weaving and simply follows the edge.
    const flatAbove = medianSpan > 0 ? (opts.maxGap ?? 2) * medianSpan : Infinity;

    const at = sampler(spine, cum[li]);
    const boundaryStep = total / spine.length;
    const pts: Vector3[] = [];

    // Swing, clamped by the room either side of each node: a stiff binding
    // never inclines much past 45°, and a raised cosine of amplitude `a` over a
    // half-wave `L` has slope ~πa/L, so a ≲ 0.35·L keeps it. Sparse rows (quad
    // weave, arches cells apart) never hit the clamp and dip to full depth;
    // dense rows (triaxial ends on every edge) shallow out to stay calm rather
    // than sawtooth from leg to leg.
    const m = group.length;
    const amps = group.map((_, i) =>
      Math.min(nominalAmplitude, 0.35 * Math.min(spans[(i - 1 + m) % m], spans[i])));

    const sweep = (sStart: number, span: number, l0: number, l1: number, n0: Vector3, n1: Vector3): void => {
      if (!(span > 0)) return;
      // Fine enough to follow the boundary, and fine enough that the tube reads
      // as a curve — a coarse boundary would otherwise be sampled in strides
      // far longer than the cord is thick.
      const steps = Math.min(512, Math.max(
        smoothness,
        Math.ceil(span / boundaryStep),
        Math.ceil(span / (2 * Math.max(1e-6, cordRadius))),
      ));
      for (let k = 0; k < steps; k++) {
        const t = k / steps;
        const s = sStart + t * span;
        const { point, tangent } = at(s);
        if (tangent.lengthSq() < 1e-20) { pts.push(point); continue; }
        tangent.normalize();

        // Outward recovered as normal × tangent, which is well conditioned
        // everywhere the boundary has a direction at all.
        const normal = slerpDir(n0, n1, t);
        const outward = new Vector3().crossVectors(normal, tangent);
        if (outward.lengthSq() > 1e-20) point.addScaledVector(outward.normalize(), rideAt(s));
        // Raised cosine: exactly the end lifts at each node, one smooth pass in
        // between — under the arch, over the gap.
        const blend = 0.5 * (1 + Math.cos(Math.PI * t));
        point.addScaledVector(normal, blend * l0 + (1 - blend) * l1);
        pts.push(point);
      }
    };

    for (let i = 0; i < m; i++) {
      const A = group[i], B = group[(i + 1) % m];
      const span = spans[i];
      const lA = A.side * amps[i], lB = B.side * amps[(i + 1) % m];

      if (span <= flatAbove) {
        sweep(A.s, span, lA, lB, A.normal, B.normal);
        continue;
      }
      // A long stretch with nothing to thread: ease down to the cloth, run flat
      // along the edge, and ease up again into the next arch. Weaving all the
      // way across would be a slow wave over nothing, and breaking the cord
      // would leave the edge unbound — a binding goes right the way round.
      const lead = Math.min(0.5 * medianSpan, 0.35 * span);
      sweep(A.s, lead, lA, 0, A.normal, A.normal);
      sweep(A.s + lead, span - 2 * lead, 0, 0, A.normal, B.normal);
      sweep(A.s + span - lead, lead, 0, lB, B.normal, B.normal);
    }

    if (pts.length >= 3) {
      strands.push(pts);
      strandRadii.push(pts.map(() => cordRadius));
      closed.push(true);
      if (stats) stats.loops++;
    }
  }

  if (strands.length === 0) return null;
  return {
    strands,
    strandRadii,
    strandFamilies: strands.map(() => 0 as const),
    strandClosed: closed,
  };
}
