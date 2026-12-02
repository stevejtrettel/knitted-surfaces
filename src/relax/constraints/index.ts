/**
 * Constraint catalogue, plus the finite-difference gradient checker.
 *
 * The checker is the single most valuable piece of test infrastructure here: a
 * wrong gradient does not announce itself, it shows up months later as "the
 * solver explodes on some meshes". Every constraint type is checked against
 * central differences of its own `evaluate`, so a typo in a derivative fails a
 * test instead of a render.
 */

export { lengthConstraint } from './length.ts';
export { bendConstraint, curvatureConstraint } from './bend.ts';
export { contactConstraint } from './contact.ts';
export { surfaceConstraint, tetherConstraint } from './surface.ts';

import type { Constraint, RelaxState } from '../types.ts';

/**
 * Largest absolute difference between the analytic gradient and a central
 * finite difference of `evaluate`, over every component the constraint touches.
 */
export function gradientError(constraint: Constraint, state: RelaxState, h = 1e-6): number {
  const analytic = new Float64Array(constraint.particles.length * 3);
  constraint.gradient(state, analytic);

  let worst = 0;
  for (let k = 0; k < constraint.particles.length; k++) {
    const particle = constraint.particles[k];
    for (let axis = 0; axis < 3; axis++) {
      const index = particle * 3 + axis;
      const original = state.positions[index];

      state.positions[index] = original + h;
      const plus = constraint.evaluate(state);
      state.positions[index] = original - h;
      const minus = constraint.evaluate(state);
      state.positions[index] = original;

      worst = Math.max(worst, Math.abs((plus - minus) / (2 * h) - analytic[k * 3 + axis]));
    }
  }
  return worst;
}
