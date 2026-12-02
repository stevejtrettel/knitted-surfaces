/**
 * Plies — the path half of making a strand read as yarn.
 *
 * Real yarn is several finer strands twisted around each other. Given the
 * transported frame, a ply is just a helix around the centreline: an offset and a
 * phase. This module computes those helical *centrelines*; how they are drawn
 * (swept as tubes, exported, whatever) is the renderer's business — the split
 * that keeps yarn a path computation with a thin visual on top.
 *
 * The twist is measured per unit ARC LENGTH (hence `resample.ts`), so it is the
 * same physical twist however densely the strand is sampled, and on a closed
 * strand it is rounded to a whole number of turns so the helix meets itself.
 */

import { Vector3 } from 'three';
import { transportFrames } from './frames.ts';
import { arcLengths } from './resample.ts';

/**
 * Split one yarn into `plies` helical sub-strands. Each ply's centreline spirals
 * around the original at offset `e`, with its own radius `r`, packed so the plies
 * touch each other and just fill the original tube: for n circles of radius r
 * arranged on a circle of radius e inside R, `r = R·s/(1+s)` and `e = R − r`,
 * with `s = sin(π/n)`.
 */
export function plyCenterlines(
  points: Vector3[],
  radii: number[],
  closed: boolean,
  plies: number,
  twist: number,
): { points: Vector3[]; radii: number[] }[] {
  const { normals, binormals } = transportFrames(points, closed);
  const cum = arcLengths(points, closed);
  const total = cum[cum.length - 1];
  if (!(total > 0)) return [];

  // A closed yarn must come back to its own phase, so round to whole turns.
  const turns = closed ? Math.max(1, Math.round(twist * total)) : twist * total;
  const s = Math.sin(Math.PI / plies);
  const rFactor = s / (1 + s);

  const out: { points: Vector3[]; radii: number[] }[] = [];
  for (let p = 0; p < plies; p++) {
    const pts: Vector3[] = [];
    const rad: number[] = [];
    for (let i = 0; i < points.length; i++) {
      const theta = 2 * Math.PI * (p / plies + (turns * cum[i]) / total);
      const r = radii[i] * rFactor;
      const e = radii[i] - r;
      pts.push(points[i].clone()
        .addScaledVector(normals[i], Math.cos(theta) * e)
        .addScaledVector(binormals[i], Math.sin(theta) * e));
      rad.push(r);
    }
    out.push({ points: pts, radii: rad });
  }
  return out;
}
