/**
 * Soft attachment to the surface the fabric was knitted on.
 *
 * Constrains only the component of motion ALONG THE NORMAL, and only once it
 * exceeds a corridor of half-width `band`: `C = band − |(p − a)·n|`, unilateral.
 * Inside the band the sample is completely free; outside it is pulled back.
 * Tangential motion is never constrained at all.
 *
 * The band is the whole point. Pinning each sample at exactly the height it was
 * drawn at (band = 0, which is what this constraint used to do) freezes the one
 * degree of freedom the fabric most needs: a chain-mail ring settles by TILTING,
 * and a tilt is precisely a change in the normal offsets around the ring. With
 * the height pinned, relaxation could only shuffle things sideways, which looks
 * like — and was — almost nothing happening.
 *
 * band = 0 recovers the old rigid behaviour as the limiting case.
 */

import type { Constraint, RelaxState } from '../types.ts';

export function surfaceConstraint(
  i: number,
  anchorX: number, anchorY: number, anchorZ: number,
  nx: number, ny: number, nz: number,
  compliance: number,
  band = 0,
): Constraint {
  const offset = (state: RelaxState): number => {
    const p = state.positions;
    return (p[i * 3] - anchorX) * nx + (p[i * 3 + 1] - anchorY) * ny + (p[i * 3 + 2] - anchorZ) * nz;
  };
  return {
    kind: 'surface',
    particles: [i],
    compliance,
    unilateral: band > 0,
    lambda: 0,
    evaluate(state: RelaxState): number {
      return band > 0 ? band - Math.abs(offset(state)) : offset(state);
    },
    gradient(state: RelaxState, out: Float64Array): void {
      const sign = band > 0 ? -Math.sign(offset(state)) : 1;
      out[0] = nx * sign; out[1] = ny * sign; out[2] = nz * sign;
    },
  };
}

/**
 * An isotropic leash to the drawn position: free inside a radius, firm outside.
 * Nothing else in the constraint set resists a sample drifting *within* the
 * surface, so without this a region under sustained contact pressure can creep
 * indefinitely.
 *
 * A LEASH, not a spring, and the distinction turned out to matter enormously.
 * As an always-on spring this was the single thing stopping relaxation from
 * doing anything: a spring — however soft — has a preferred position for every
 * sample, so the solve's equilibrium is a weighted average between where the
 * fabric wants to go and where it was drawn, and every sample was being hauled
 * straight back. The fabric settled 0.6% of a ring diameter and stopped, at
 * equilibrium, looking for all the world like a solver that did nothing.
 */
export function tetherConstraint(
  i: number,
  anchorX: number, anchorY: number, anchorZ: number,
  compliance: number,
  band = 0,
): Constraint {
  const distance = (state: RelaxState): number => {
    const p = state.positions;
    return Math.hypot(p[i * 3] - anchorX, p[i * 3 + 1] - anchorY, p[i * 3 + 2] - anchorZ);
  };
  return {
    kind: 'tether',
    particles: [i],
    compliance,
    unilateral: band > 0,
    lambda: 0,
    evaluate(state: RelaxState): number {
      return band > 0 ? band - distance(state) : distance(state);
    },
    gradient(state: RelaxState, out: Float64Array): void {
      const p = state.positions;
      const dx = p[i * 3] - anchorX, dy = p[i * 3 + 1] - anchorY, dz = p[i * 3 + 2] - anchorZ;
      const d = Math.hypot(dx, dy, dz);
      if (d < 1e-12) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
      const sign = band > 0 ? -1 : 1;
      out[0] = (dx / d) * sign; out[1] = (dy / d) * sign; out[2] = (dz / d) * sign;
    },
  };
}
