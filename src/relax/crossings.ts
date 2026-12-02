/**
 * Did any strand pass through another?
 *
 * Rings have a linking number (see `linking.ts`), but a woven sheet does not —
 * its strands are open curves, and nothing about them is knotted. What a weave
 * has instead is a **crossing sign** at every place two strands pass: one of them
 * is above the other, and which one is the entire content of "this is a weave and
 * not a heap of string". So that is the invariant to check.
 *
 * For two curves near their closest approach, with tangents tₐ and t_b and
 * separation vector s = p_b − pₐ, the sign of
 *
 *     (tₐ × t_b) · s
 *
 * says which strand is on top. It is the standard crossing sign from knot theory
 * — the thing writhe is the sum of — and it can only change if the two curves
 * pass through each other. Nothing else about the motion can flip it: they can
 * slide, stretch, rotate, and swap ends, and the sign holds.
 *
 * That makes the check completely general. It needs no mesh, no tile, no face
 * bookkeeping, and no knowledge of which pattern drew the fabric: sample the
 * near-crossings before the solve, re-evaluate them after, and count the flips.
 * A weave, a corner weave and chain mail are all covered by the same pass.
 *
 * The one thing the check must NOT do is confuse sliding with pulling through.
 * A crossing belongs to a pair of strands, and its position migrates along them
 * as the fabric settles — that is what relaxation is for, and it is the whole
 * mechanism of chain mail. Watching a fixed pair of samples would report a flip
 * every time a crossing slid past one of them. So a witness is re-located before
 * it is re-read: the closest approach is searched for again in a window either
 * side of where it was, and the sign is taken there.
 *
 * Two honest limits. Pairs that are far apart at the start are not witnessed, so
 * a strand that travels a long way and passes through a distant one goes unseen
 * — which is why the margin is generous and the displacement cap exists. And
 * near-parallel strands have |tₐ × t_b| ≈ 0, where the sign is numerical noise
 * rather than geometry; those pairs are excluded rather than trusted.
 */

import type { WeaveResult } from '../weave/types.ts';
import { SpatialHash } from './spatialHash.ts';

/** One witnessed near-crossing: two samples, and which side they passed on. */
export interface Crossing {
  i: number;
  j: number;
  sign: number;
}

/** Flattened sample positions plus the strand each belongs to. */
export interface FlatStrands {
  positions: Float64Array;
  strandOf: Int32Array;
  localIndex: Int32Array;
  lengths: Int32Array;
  closed: Uint8Array;
  offsets: Int32Array;
  count: number;
}

export function flatten(result: WeaveResult): FlatStrands {
  const offsets = new Int32Array(result.strands.length);
  let count = 0;
  for (let s = 0; s < result.strands.length; s++) {
    offsets[s] = count;
    count += result.strands[s].length;
  }
  const positions = new Float64Array(count * 3);
  const strandOf = new Int32Array(count);
  const localIndex = new Int32Array(count);
  const lengths = new Int32Array(result.strands.length);
  const closed = new Uint8Array(result.strands.length);

  for (let s = 0; s < result.strands.length; s++) {
    const points = result.strands[s];
    lengths[s] = points.length;
    closed[s] = result.strandClosed[s] ? 1 : 0;
    for (let k = 0; k < points.length; k++) {
      const i = offsets[s] + k;
      positions[i * 3] = points[k].x;
      positions[i * 3 + 1] = points[k].y;
      positions[i * 3 + 2] = points[k].z;
      strandOf[i] = s;
      localIndex[i] = k;
    }
  }
  return { positions, strandOf, localIndex, lengths, closed, offsets, count };
}

/** Central-difference tangent at a sample, wrapping on closed strands. */
function tangent(flat: FlatStrands, i: number, out: Float64Array): boolean {
  const s = flat.strandOf[i];
  const n = flat.lengths[s];
  if (n < 3) return false;
  const k = flat.localIndex[i];
  const base = flat.offsets[s];
  let prev: number, next: number;
  if (flat.closed[s]) {
    prev = base + ((k - 1 + n) % n);
    next = base + ((k + 1) % n);
  } else {
    prev = base + Math.max(0, k - 1);
    next = base + Math.min(n - 1, k + 1);
  }
  const p = flat.positions;
  out[0] = p[next * 3] - p[prev * 3];
  out[1] = p[next * 3 + 1] - p[prev * 3 + 1];
  out[2] = p[next * 3 + 2] - p[prev * 3 + 2];
  return out[0] !== 0 || out[1] !== 0 || out[2] !== 0;
}

/** The crossing sign at a sample pair, or 0 if the pair is too parallel to tell. */
function signAt(flat: FlatStrands, i: number, j: number, minSkew: number): number {
  const ta = TA, tb = TB;
  if (!tangent(flat, i, ta) || !tangent(flat, j, tb)) return 0;

  // tₐ × t_b — its magnitude measures how squarely the two strands cross.
  const cx = ta[1] * tb[2] - ta[2] * tb[1];
  const cy = ta[2] * tb[0] - ta[0] * tb[2];
  const cz = ta[0] * tb[1] - ta[1] * tb[0];
  const skew = Math.sqrt(cx * cx + cy * cy + cz * cz);
  const na = Math.hypot(ta[0], ta[1], ta[2]);
  const nb = Math.hypot(tb[0], tb[1], tb[2]);
  if (na < 1e-12 || nb < 1e-12 || skew / (na * nb) < minSkew) return 0;

  const p = flat.positions;
  const sx = p[j * 3] - p[i * 3];
  const sy = p[j * 3 + 1] - p[i * 3 + 1];
  const sz = p[j * 3 + 2] - p[i * 3 + 2];
  const dot = cx * sx + cy * sy + cz * sz;
  return dot > 0 ? 1 : dot < 0 ? -1 : 0;
}

const TA = new Float64Array(3);
const TB = new Float64Array(3);

export interface WitnessOptions {
  /** Pairs closer than this are witnessed. Sized from the yarn by the caller. */
  margin: number;
  /** Skip samples this close together along one strand. Default 3. */
  window?: number;
  /** Minimum sin(angle) between strands for the sign to mean anything. Default 0.2. */
  minSkew?: number;
  /** Samples either side to re-search when re-reading a witness. Default 10. */
  search?: number;
}

/**
 * A crossing is only witnessed if it is ISOLATED: the same pair of strands has
 * no other crossing within this many samples of it, along either strand.
 *
 * Without that rule the check is worse than useless on interlocked fabric. Two
 * linked rings cross each other TWICE, with opposite signs, a few samples apart
 * — that is what being linked means — so after the fabric settles, re-locating
 * one of them finds the other, reads the opposite sign, and reports a
 * pull-through that never happened. Measured on a chain-mail patch: thousands of
 * "flips" while the linking numbers, which cannot be fooled this way, all held
 * at zero broken.
 *
 * So this check declines to judge crossings it cannot follow, and interlocked
 * rings are left to `linking.ts`, which is the right invariant for them anyway.
 * A weave's crossings are cells apart and sail through.
 */
const ISOLATION = 3;

/**
 * Record the crossing sign of each near-crossing in a fabric — one witness per
 * crossing, taken at the closest approach, rather than one per sample pair.
 * Neighbouring samples of the same crossing are the same event seen repeatedly,
 * and keeping only the closest gives a witness that re-locating can follow.
 */
export function witnessCrossings(flat: FlatStrands, opts: WitnessOptions): Crossing[] {
  const window = opts.window ?? 3;
  const minSkew = opts.minSkew ?? 0.2;
  const cluster = Math.max(1, opts.search ?? 10);
  const hash = new SpatialHash(flat.positions, flat.count, Math.max(1e-9, opts.margin));
  const buffer = new Int32Array(4096);
  // strand pair → the crossings found for it so far, each at its closest sample
  const perPair = new Map<number, { i: number; j: number; d2: number }[]>();
  const marginSq = opts.margin * opts.margin;

  for (let i = 0; i < flat.count; i++) {
    const x = flat.positions[i * 3], y = flat.positions[i * 3 + 1], z = flat.positions[i * 3 + 2];
    const found = hash.query(x, y, z, buffer);
    for (let q = 0; q < found; q++) {
      const j = buffer[q];
      if (j <= i) continue;
      if (flat.strandOf[i] === flat.strandOf[j]) {
        const n = flat.lengths[flat.strandOf[i]];
        const gap = Math.abs(flat.localIndex[i] - flat.localIndex[j]);
        if ((flat.closed[flat.strandOf[i]] ? Math.min(gap, n - gap) : gap) <= window) continue;
      }
      const dx = flat.positions[j * 3] - x;
      const dy = flat.positions[j * 3 + 1] - y;
      const dz = flat.positions[j * 3 + 2] - z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > marginSq) continue;
      if (signAt(flat, i, j, minSkew) === 0) continue;

      const key = flat.strandOf[i] * flat.lengths.length + flat.strandOf[j];
      let list = perPair.get(key);
      if (!list) { list = []; perPair.set(key, list); }
      let merged = false;
      for (let k = 0; k < list.length; k++) {
        if (Math.abs(list[k].i - i) <= cluster && Math.abs(list[k].j - j) <= cluster) {
          if (d2 < list[k].d2) list[k] = { i, j, d2 };
          merged = true;
          break;
        }
      }
      if (!merged) list.push({ i, j, d2 });
    }
  }

  const out: Crossing[] = [];
  const isolation = ISOLATION * cluster;
  for (const list of perPair.values()) {
    for (const c of list) {
      const crowded = list.some((other) =>
        other !== c && (Math.abs(other.i - c.i) < isolation || Math.abs(other.j - c.j) < isolation));
      if (crowded) continue;
      const sign = signAt(flat, c.i, c.j, minSkew);
      if (sign !== 0) out.push({ i: c.i, j: c.j, sign });
    }
  }
  return out;
}

/** Closest sample pair within `search` steps of a witness, following a slide. */
function relocate(flat: FlatStrands, w: Crossing, search: number): [number, number] {
  const clampTo = (k: number, strand: number): number => {
    const n = flat.lengths[strand];
    const start = flat.offsets[strand];
    return flat.closed[strand] ? start + ((k % n) + n) % n : start + Math.min(n - 1, Math.max(0, k));
  };
  const sa = flat.strandOf[w.i], sb = flat.strandOf[w.j];
  const ka = flat.localIndex[w.i], kb = flat.localIndex[w.j];
  const p = flat.positions;

  let best: [number, number] = [w.i, w.j];
  let bestD2 = Infinity;
  for (let da = -search; da <= search; da++) {
    const i = clampTo(ka + da, sa);
    for (let db = -search; db <= search; db++) {
      const j = clampTo(kb + db, sb);
      const dx = p[j * 3] - p[i * 3];
      const dy = p[j * 3 + 1] - p[i * 3 + 1];
      const dz = p[j * 3 + 2] - p[i * 3 + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = [i, j]; }
    }
  }
  return best;
}

/**
 * How many witnessed crossings changed sign — i.e. how many places yarn passed
 * through yarn. Zero means the weave that went in is the weave that came out.
 */
export function flippedCrossings(
  witnesses: Crossing[], flat: FlatStrands, minSkew = 0.2, search = 10,
): number {
  let flipped = 0;
  for (const w of witnesses) {
    // Follow the crossing to wherever it slid to before reading its sign.
    const [i, j] = relocate(flat, w, search);
    const now = signAt(flat, i, j, minSkew);
    // A crossing that has become too parallel to judge is not evidence of a flip.
    if (now !== 0 && now !== w.sign) flipped++;
  }
  return flipped;
}
