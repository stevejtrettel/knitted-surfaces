/**
 * Yarn inextensibility: the distance between consecutive samples along a strand.
 *
 * `rest` is where the slack knob lives. Set it to the length the curve was drawn
 * with and the yarn keeps its drawn gauge; set it longer (slack > 1) and there is
 * more yarn than the path needs, so contact and bending decide where the surplus
 * goes — which is what real fabric does and why a knit looks the way it does.
 */

import type { Constraint, RelaxState } from '../types.ts';

export function lengthConstraint(a: number, b: number, rest: number, compliance: number): Constraint {
  return {
    kind: 'length',
    particles: [a, b],
    compliance,
    lambda: 0,
    evaluate(state: RelaxState): number {
      const p = state.positions;
      const dx = p[b * 3] - p[a * 3];
      const dy = p[b * 3 + 1] - p[a * 3 + 1];
      const dz = p[b * 3 + 2] - p[a * 3 + 2];
      return Math.hypot(dx, dy, dz) - rest;
    },
    gradient(state: RelaxState, out: Float64Array): void {
      const p = state.positions;
      const dx = p[b * 3] - p[a * 3];
      const dy = p[b * 3 + 1] - p[a * 3 + 1];
      const dz = p[b * 3 + 2] - p[a * 3 + 2];
      const d = Math.hypot(dx, dy, dz);
      if (d < 1e-12) { out.fill(0, 0, 6); return; }
      out[0] = -dx / d; out[1] = -dy / d; out[2] = -dz / d;
      out[3] = dx / d; out[4] = dy / d; out[5] = dz / d;
    },
  };
}
