/**
 * Yarn bending stiffness, as a discrete curvature constraint.
 *
 * Uses the second difference `L = p₀ − 2p₁ + p₂`, whose magnitude is (twice) the
 * sagitta of the three points and therefore a direct measure of how sharply the
 * yarn turns there. Constraining |L| to its drawn value resists *changes* in
 * curvature rather than pushing toward straightness, which is what keeps a
 * chain-mail ring round while still letting it tilt and deform.
 *
 * Preferred over an angle-based constraint because the gradient stays defined and
 * bounded through the straight configuration, where dθ/dx blows up.
 */

import type { Constraint, RelaxState } from '../types.ts';

export function bendConstraint(
  a: number, b: number, c: number, rest: number, compliance: number,
): Constraint {
  return {
    kind: 'bend',
    particles: [a, b, c],
    compliance,
    lambda: 0,
    evaluate(state: RelaxState): number {
      const p = state.positions;
      const lx = p[a * 3] - 2 * p[b * 3] + p[c * 3];
      const ly = p[a * 3 + 1] - 2 * p[b * 3 + 1] + p[c * 3 + 1];
      const lz = p[a * 3 + 2] - 2 * p[b * 3 + 2] + p[c * 3 + 2];
      return Math.hypot(lx, ly, lz) - rest;
    },
    gradient(state: RelaxState, out: Float64Array): void {
      const p = state.positions;
      const lx = p[a * 3] - 2 * p[b * 3] + p[c * 3];
      const ly = p[a * 3 + 1] - 2 * p[b * 3 + 1] + p[c * 3 + 1];
      const lz = p[a * 3 + 2] - 2 * p[b * 3 + 2] + p[c * 3 + 2];
      const d = Math.hypot(lx, ly, lz);
      if (d < 1e-12) { out.fill(0, 0, 9); return; }
      const ux = lx / d, uy = ly / d, uz = lz / d;
      out[0] = ux; out[1] = uy; out[2] = uz;
      out[3] = -2 * ux; out[4] = -2 * uy; out[5] = -2 * uz;
      out[6] = ux; out[7] = uy; out[8] = uz;
    },
  };
}

/**
 * Curvature ceiling — the yarn may not bend tighter than its own thickness.
 *
 * A tube of radius r swept along a curve whose radius of curvature drops below r
 * intersects itself on the inside of the bend: the surface pinches through the
 * centreline and no amount of contact handling between *different* strands will
 * notice, because the strand is doing it to itself. This is the constraint that
 * makes "the yarn has a thickness" true of a single strand rather than only of
 * pairs of them.
 *
 * Discretely, for samples spaced h apart, |p₀ − 2p₁ + p₂| ≈ h²·κ, so a limit on
 * that magnitude is a limit on curvature. Unilateral: straighter than the limit
 * is always fine, and the constraint does nothing at all.
 */
export function curvatureConstraint(
  a: number, b: number, c: number, limit: number, compliance: number,
): Constraint {
  const sag = (state: RelaxState): number => {
    const p = state.positions;
    return Math.hypot(
      p[a * 3] - 2 * p[b * 3] + p[c * 3],
      p[a * 3 + 1] - 2 * p[b * 3 + 1] + p[c * 3 + 1],
      p[a * 3 + 2] - 2 * p[b * 3 + 2] + p[c * 3 + 2],
    );
  };
  return {
    kind: 'curvature',
    particles: [a, b, c],
    compliance,
    unilateral: true,
    lambda: 0,
    evaluate(state: RelaxState): number {
      return limit - sag(state);
    },
    gradient(state: RelaxState, out: Float64Array): void {
      const p = state.positions;
      const lx = p[a * 3] - 2 * p[b * 3] + p[c * 3];
      const ly = p[a * 3 + 1] - 2 * p[b * 3 + 1] + p[c * 3 + 1];
      const lz = p[a * 3 + 2] - 2 * p[b * 3 + 2] + p[c * 3 + 2];
      const d = Math.hypot(lx, ly, lz);
      if (d < 1e-12) { out.fill(0, 0, 9); return; }
      const ux = -lx / d, uy = -ly / d, uz = -lz / d;
      out[0] = ux; out[1] = uy; out[2] = uz;
      out[3] = -2 * ux; out[4] = -2 * uy; out[5] = -2 * uz;
      out[6] = ux; out[7] = uy; out[8] = uz;
    },
  };
}
