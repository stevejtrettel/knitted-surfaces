/**
 * Non-penetration between two yarn samples.
 *
 * This is the constraint the whole subsystem exists for. Two strands may not
 * occupy the same space, and because they cannot pass through each other, the
 * topology they were built with — which ring is linked through which, which yarn
 * is over which — survives the relaxation without ever being reasoned about
 * directly. Interlocking is preserved by geometry, not by bookkeeping.
 *
 * Unilateral: it pushes apart when the samples are closer than the two radii sum,
 * and does nothing at all otherwise. Compliance lets yarn squash slightly, which
 * is both realistic and much better behaved than an infinitely stiff wall.
 */

import type { Constraint, RelaxState } from '../types.ts';

export function contactConstraint(
  a: number, b: number, restDistance: number, compliance: number,
): Constraint {
  return {
    kind: 'contact',
    particles: [a, b],
    compliance,
    unilateral: true,
    lambda: 0,
    evaluate(state: RelaxState): number {
      const p = state.positions;
      const dx = p[b * 3] - p[a * 3];
      const dy = p[b * 3 + 1] - p[a * 3 + 1];
      const dz = p[b * 3 + 2] - p[a * 3 + 2];
      return Math.hypot(dx, dy, dz) - restDistance;
    },
    gradient(state: RelaxState, out: Float64Array): void {
      const p = state.positions;
      let dx = p[b * 3] - p[a * 3];
      let dy = p[b * 3 + 1] - p[a * 3 + 1];
      let dz = p[b * 3 + 2] - p[a * 3 + 2];
      let d = Math.hypot(dx, dy, dz);
      if (d < 1e-12) {
        // Exactly coincident samples have no separation direction; nudge along a
        // fixed axis so the pair still resolves instead of sticking.
        dx = 1; dy = 0; dz = 0; d = 1;
      }
      out[0] = -dx / d; out[1] = -dy / d; out[2] = -dz / d;
      out[3] = dx / d; out[4] = dy / d; out[5] = dz / d;
    },
  };
}
