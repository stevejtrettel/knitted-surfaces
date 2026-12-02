/**
 * Settle a border cord against the fabric it binds.
 *
 * The drawn cord gets the topology right — through every arch, over here, under
 * there — and only approximately the geometry: it rides at a clearance chosen by
 * formula, not by touch. This pass makes the geometry honest. The fabric is
 * PINNED (infinite mass, no constraints of its own, contacts one-sided), the
 * cord's rest lengths are shortened a few percent (`slack` < 1 — a binding is
 * tensioned, that is what makes it a binding), and the solve pulls the cord taut
 * until contact with the arches stops it. Drawing decides what the cord threads;
 * relaxation decides where it rests.
 *
 * Pinning rather than a joint solve is a deliberate first choice: the solve is
 * cord-sized however large the fabric, its failures are separable from the
 * fabric's, and the crossing-sign verification protects the threading either
 * way. If a tight binding should visibly compress its turns, that is a joint
 * solve — unpin the fabric — and the relax lab has the toggle to try exactly
 * that.
 *
 * Because the cord is tensioned on purpose, the usual "created overlap from a
 * clear start" rejection would fire on success: pressing the cord into the
 * arches IS the goal, and the contact compliance shows it as a small squash. The
 * accept gate is therefore given an overlap budget of a fraction of the cord's
 * own radius instead of the float-noise default.
 */

import type { WeaveResult } from '../weave/types.ts';
import { toSurfaceData } from './payload.ts';
import {
  relaxStrands,
  type RelaxContext, type RelaxOptions, type RelaxResult,
} from './relaxStrands.ts';

/**
 * Relax `border` against a frozen `fabric`. Returns the settled border (the
 * fabric is ground and comes back byte-identical, so only the cord is returned).
 */
export function relaxBorder(
  border: WeaveResult,
  fabric: WeaveResult,
  context: RelaxContext,
  options: RelaxOptions = {},
): RelaxResult {
  // Fabric first, cord after: anything derived from the fabric alone (the
  // linked-ring pairs in the surface data) then indexes the combined strands
  // correctly without translation.
  const combined: WeaveResult = {
    strands: [...fabric.strands, ...border.strands],
    strandRadii: [...fabric.strandRadii, ...border.strandRadii],
    strandFamilies: [...fabric.strandFamilies, ...border.strandFamilies],
    strandClosed: [...fabric.strandClosed, ...border.strandClosed],
  };
  const surface = 'meanEdge' in context ? context : toSurfaceData(context, fabric);
  const pinned = new Set(fabric.strands.map((_, i) => i));

  const cordRadii = border.strandRadii
    .flatMap((r) => r ?? [])
    .filter((r) => Number.isFinite(r) && r > 0)
    .sort((a, b) => a - b);
  const cordRadius = cordRadii[cordRadii.length >> 1] ?? 0.01;

  const relaxed = relaxStrands(combined, surface, {
    slack: 0.97,          // the tension; a binding pulls itself onto what it binds
    regularize: 0,        // the drawn cord is already smooth — don't reshape it
    maxPenetration: 0.2 * cordRadius,
    ...options,
    // Not overridable: these are what makes this a border solve at all.
    surfaceCorridor: false,
    pinnedStrands: pinned,
  });

  const from = fabric.strands.length;
  return {
    applied: relaxed.applied,
    report: relaxed.report,
    result: relaxed.applied
      ? {
          strands: relaxed.result.strands.slice(from),
          strandRadii: relaxed.result.strandRadii.slice(from),
          strandFamilies: relaxed.result.strandFamilies.slice(from) as WeaveResult['strandFamilies'],
          strandClosed: relaxed.result.strandClosed.slice(from),
        }
      : border,
  };
}
