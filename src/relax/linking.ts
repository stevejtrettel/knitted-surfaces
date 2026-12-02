/**
 * Did the fabric stay tied together?
 *
 * Relaxation is *designed* so that topology cannot change: strands are held
 * apart by contact, and two curves that never cross cannot become unlinked. But
 * that argument has three holes in the discrete world, and it is worth being
 * honest about them rather than asserting the guarantee:
 *
 *  1. contacts are found between SAMPLES, so two strands can pass through each
 *     other between samples without any sample pair ever being close;
 *  2. the contact set is rebuilt every few substeps, so a pair that comes into
 *     range mid-interval is unopposed until the next rebuild;
 *  3. a substep is a finite jump — the displacement cap makes tunnelling
 *     unlikely, not impossible.
 *
 * So prevention is strong but not a proof, and this module supplies the missing
 * half: detection. Compute the linking number of every pair of rings before and
 * after; if any of them changed, the relaxation broke the fabric and the result
 * is thrown away. That is the same posture Yuksel et al. take with their explicit
 * yarn pull-through detector, for the same reason — it does happen.
 *
 * The linking number here is the signed count of times one ring's curve passes
 * through the disk spanned by the other, which is exact for the roughly planar,
 * roughly convex rings chain mail produces and cheap enough (O(n) per pair) to
 * run on every solve.
 */

import { Vector3 } from 'three';
import type { Analysis, WeaveResult } from '../weave/types.ts';

/** Centre, unit normal and radius of a closed loop, for use as a spanning disk. */
function spanningDisk(loop: Vector3[]): { center: Vector3; normal: Vector3; radius: number } {
  const center = new Vector3();
  for (const p of loop) center.add(p);
  center.multiplyScalar(1 / Math.max(1, loop.length));

  // Newell's method — robust to the loop being non-planar.
  const normal = new Vector3();
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    normal.x += (a.y - b.y) * (a.z + b.z);
    normal.y += (a.z - b.z) * (a.x + b.x);
    normal.z += (a.x - b.x) * (a.y + b.y);
  }
  if (normal.lengthSq() < 1e-20) normal.set(0, 1, 0); else normal.normalize();

  let radius = 0;
  for (const p of loop) radius = Math.max(radius, p.distanceTo(center));
  return { center, normal, radius };
}

/**
 * Signed number of times `loop` passes through the disk spanned by `through`.
 * For two linked rings this is ±1; for unlinked ones, 0.
 */
export function linkingNumber(loop: Vector3[], through: Vector3[]): number {
  if (loop.length < 3 || through.length < 3) return 0;
  const disk = spanningDisk(through);
  const hit = new Vector3();
  let total = 0;

  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    const da = hit.copy(a).sub(disk.center).dot(disk.normal);
    const db = hit.copy(b).sub(disk.center).dot(disk.normal);
    if ((da > 0) === (db > 0)) continue; // no plane crossing on this segment

    const t = da / (da - db);
    hit.copy(a).lerp(b, t);
    if (hit.distanceTo(disk.center) > disk.radius) continue; // crossed outside the ring
    total += db > da ? 1 : -1;
  }
  return total;
}

/** Strand index pairs that ought to be linked: rings whose faces share an edge. */
export function ringPairs(analysis: Analysis, result: WeaveResult): [number, number][] {
  // A closed single-segment strand is a ring sitting on one face (chain mail).
  const strandOfFace = new Map<number, number>();
  for (let i = 0; i < analysis.strands.length; i++) {
    const strand = analysis.strands[i];
    if (!result.strandClosed[i] || strand.segments.length !== 1) continue;
    strandOfFace.set(strand.segments[0].face.index, i);
  }
  if (strandOfFace.size === 0) return [];

  const pairs: [number, number][] = [];
  for (const he of analysis.mesh.halfEdges) {
    const here = he.face, there = he.twin?.face;
    if (!here || !there || here.index >= there.index) continue;
    const a = strandOfFace.get(here.index);
    const b = strandOfFace.get(there.index);
    if (a !== undefined && b !== undefined) pairs.push([a, b]);
  }
  return pairs;
}

/** Linking number of every pair, in the order given. */
export function linkingNumbers(result: WeaveResult, pairs: [number, number][]): Int32Array {
  const out = new Int32Array(pairs.length);
  for (let k = 0; k < pairs.length; k++) {
    out[k] = linkingNumber(result.strands[pairs[k][0]], result.strands[pairs[k][1]]);
  }
  return out;
}

/** How many pairs changed their linking number between two states. */
export function brokenLinks(before: Int32Array, after: Int32Array): number {
  let broken = 0;
  for (let k = 0; k < before.length; k++) if (before[k] !== after[k]) broken++;
  return broken;
}
