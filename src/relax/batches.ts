/**
 * Typed constraint batches — the same maths as `constraints/`, in flat arrays.
 *
 * `Constraint` is the specification: one scalar, one gradient, checkable against
 * finite differences, easy to add to. It is also an object with two megamorphic
 * method calls per projection, and a fabric has hundreds of thousands of them:
 * measured at ~185 ns a projection, a 37k-point chain mail took 440 ms to relax,
 * nearly all of it dispatch rather than arithmetic.
 *
 * A batch holds one kind's constraints as parallel typed arrays and inlines the
 * projection. Everything else is unchanged — same Gauss-Seidel sweep, same XPBD
 * multiplier update, same results (`test/relax.test.ts` pins the two
 * implementations to each other, so a divergence fails rather than hides).
 *
 * Anything not worth batching wraps its objects with `objectBatch`, so adding a
 * constraint kind never requires touching the solver.
 */

import type { Constraint, ConstraintBatch, RelaxState } from './types.ts';

/** Wrap generic constraint objects as a batch — the always-available path. */
export function objectBatch(kind: string, constraints: Constraint[]): ConstraintBatch {
  const scratch = new Float64Array(12);
  return {
    kind,
    count: constraints.length,
    reset() { for (const c of constraints) c.lambda = 0; },
    project(state: RelaxState, alphaScale: number): void {
      for (const c of constraints) {
        const value = c.evaluate(state);
        if (c.unilateral && value >= 0) continue;
        c.gradient(state, scratch);
        let denominator = 0;
        for (let k = 0; k < c.particles.length; k++) {
          const w = state.invMass[c.particles[k]];
          if (w === 0) continue;
          denominator += w * (scratch[k * 3] ** 2 + scratch[k * 3 + 1] ** 2 + scratch[k * 3 + 2] ** 2);
        }
        const alpha = c.compliance * alphaScale;
        const total = denominator + alpha;
        if (total < 1e-18) continue;
        const dLambda = (-value - alpha * c.lambda) / total;
        c.lambda += dLambda;
        for (let k = 0; k < c.particles.length; k++) {
          const particle = c.particles[k];
          const w = state.invMass[particle];
          if (w === 0) continue;
          state.positions[particle * 3] += w * scratch[k * 3] * dLambda;
          state.positions[particle * 3 + 1] += w * scratch[k * 3 + 1] * dLambda;
          state.positions[particle * 3 + 2] += w * scratch[k * 3 + 2] * dLambda;
        }
      }
    },
    maxViolation(state: RelaxState): number {
      let worst = 0;
      for (const c of constraints) {
        const value = c.evaluate(state);
        if (c.unilateral && value >= 0) continue;
        worst = Math.max(worst, Math.abs(value));
      }
      return worst;
    },
  };
}

/**
 * Distance between two particles — `length` (bilateral) and `contact`
 * (unilateral) are the same projection with one comparison between them, so they
 * share an implementation.
 */
function distanceBatch(
  kind: string,
  a: Int32Array, b: Int32Array, rest: Float64Array,
  compliance: number, unilateral: boolean,
): ConstraintBatch {
  const count = a.length;
  const lambda = new Float64Array(count);
  return {
    kind,
    count,
    reset() { lambda.fill(0); },
    project(state: RelaxState, alphaScale: number): void {
      const p = state.positions;
      const w = state.invMass;
      const alpha = compliance * alphaScale;
      for (let k = 0; k < count; k++) {
        const i = a[k] * 3, j = b[k] * 3;
        let dx = p[j] - p[i], dy = p[j + 1] - p[i + 1], dz = p[j + 2] - p[i + 2];
        let d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const value = d - rest[k];
        if (d < 1e-12) {
          // Coincident samples have no separation direction; push along a fixed
          // axis so the pair still resolves instead of sticking — the same
          // fallback as `constraints/contact.ts`, which is the specification.
          dx = 1; dy = 0; dz = 0; d = 1;
        }
        if (unilateral && value >= 0) continue;

        const wa = w[a[k]], wb = w[b[k]];
        const total = wa + wb + alpha; // |∇C| = 1 for both particles
        if (total < 1e-18) continue;
        const dLambda = (-value - alpha * lambda[k]) / total;
        lambda[k] += dLambda;

        const sx = (dx / d) * dLambda, sy = (dy / d) * dLambda, sz = (dz / d) * dLambda;
        p[i] -= wa * sx; p[i + 1] -= wa * sy; p[i + 2] -= wa * sz;
        p[j] += wb * sx; p[j + 1] += wb * sy; p[j + 2] += wb * sz;
      }
    },
    maxViolation(state: RelaxState): number {
      const p = state.positions;
      let worst = 0;
      for (let k = 0; k < count; k++) {
        const i = a[k] * 3, j = b[k] * 3;
        const value = Math.hypot(p[j] - p[i], p[j + 1] - p[i + 1], p[j + 2] - p[i + 2]) - rest[k];
        if (unilateral && value >= 0) continue;
        worst = Math.max(worst, Math.abs(value));
      }
      return worst;
    },
  };
}

export function lengthBatch(a: Int32Array, b: Int32Array, rest: Float64Array, compliance: number): ConstraintBatch {
  return distanceBatch('length', a, b, rest, compliance, false);
}

export function contactBatch(a: Int32Array, b: Int32Array, rest: Float64Array, compliance: number): ConstraintBatch {
  return distanceBatch('contact', a, b, rest, compliance, true);
}

/**
 * Discrete curvature |p₀ − 2p₁ + p₂| over three consecutive samples.
 *
 * `ceiling` switches the sense: as a bend constraint it pulls the curvature
 * toward `rest`, and as a ceiling it only ever pushes curvature DOWN past it —
 * which is how the yarn is stopped from bending tighter than its own radius and
 * pinching its own tube.
 */
export function bendBatch(
  a: Int32Array, b: Int32Array, c: Int32Array, rest: Float64Array, compliance: number,
  ceiling = false,
): ConstraintBatch {
  const count = a.length;
  const lambda = new Float64Array(count);
  const sign = ceiling ? -1 : 1;
  return {
    kind: ceiling ? 'curvature' : 'bend',
    count,
    reset() { lambda.fill(0); },
    project(state: RelaxState, alphaScale: number): void {
      const p = state.positions;
      const w = state.invMass;
      const alpha = compliance * alphaScale;
      for (let k = 0; k < count; k++) {
        const i = a[k] * 3, j = b[k] * 3, m = c[k] * 3;
        const lx = p[i] - 2 * p[j] + p[m];
        const ly = p[i + 1] - 2 * p[j + 1] + p[m + 1];
        const lz = p[i + 2] - 2 * p[j + 2] + p[m + 2];
        const d = Math.sqrt(lx * lx + ly * ly + lz * lz);
        if (d < 1e-12) continue;
        const value = (d - rest[k]) * sign;
        if (ceiling && value >= 0) continue;

        const wa = w[a[k]], wb = w[b[k]], wc = w[c[k]];
        // |∇C| is 1 at the ends and 2 in the middle, so the middle term is 4w.
        const total = wa + 4 * wb + wc + alpha;
        if (total < 1e-18) continue;
        const dLambda = (-value - alpha * lambda[k]) / total;
        lambda[k] += dLambda;

        const ux = (lx / d) * dLambda * sign, uy = (ly / d) * dLambda * sign, uz = (lz / d) * dLambda * sign;
        p[i] += wa * ux; p[i + 1] += wa * uy; p[i + 2] += wa * uz;
        p[j] -= 2 * wb * ux; p[j + 1] -= 2 * wb * uy; p[j + 2] -= 2 * wb * uz;
        p[m] += wc * ux; p[m + 1] += wc * uy; p[m + 2] += wc * uz;
      }
    },
    maxViolation(state: RelaxState): number {
      const p = state.positions;
      let worst = 0;
      for (let k = 0; k < count; k++) {
        const i = a[k] * 3, j = b[k] * 3, m = c[k] * 3;
        const d = Math.hypot(
          p[i] - 2 * p[j] + p[m],
          p[i + 1] - 2 * p[j + 1] + p[m + 1],
          p[i + 2] - 2 * p[j + 2] + p[m + 2],
        );
        const value = (d - rest[k]) * sign;
        if (ceiling && value >= 0) continue;
        worst = Math.max(worst, Math.abs(value));
      }
      return worst;
    },
  };
}

/**
 * Corridor constraints against a fixed anchor: `surface` measures drift along a
 * per-sample normal, `tether` measures it in every direction. Both are free
 * inside `band` and firm outside it.
 */
export function anchorBatch(
  kind: 'surface' | 'tether',
  index: Int32Array,
  anchors: Float64Array,
  normals: Float64Array | null,
  band: number,
  compliance: number,
): ConstraintBatch {
  const count = index.length;
  const lambda = new Float64Array(count);
  const isotropic = normals === null;

  const offsetOf = (p: Float64Array, k: number): number => {
    const i = index[k] * 3;
    const dx = p[i] - anchors[k * 3];
    const dy = p[i + 1] - anchors[k * 3 + 1];
    const dz = p[i + 2] - anchors[k * 3 + 2];
    return isotropic
      ? Math.sqrt(dx * dx + dy * dy + dz * dz)
      : dx * normals![k * 3] + dy * normals![k * 3 + 1] + dz * normals![k * 3 + 2];
  };

  return {
    kind,
    count,
    reset() { lambda.fill(0); },
    project(state: RelaxState, alphaScale: number): void {
      const p = state.positions;
      const w = state.invMass;
      const alpha = compliance * alphaScale;
      for (let k = 0; k < count; k++) {
        const particle = index[k];
        const wk = w[particle];
        if (wk === 0) continue;
        const offset = offsetOf(p, k);
        const value = band > 0 ? band - Math.abs(offset) : offset;
        if (band > 0 && value >= 0) continue;

        const total = wk + alpha; // |∇C| = 1 either way
        if (total < 1e-18) continue;
        const dLambda = (-value - alpha * lambda[k]) / total;
        lambda[k] += dLambda;

        const i = particle * 3;
        let gx: number, gy: number, gz: number;
        if (isotropic) {
          const dx = p[i] - anchors[k * 3];
          const dy = p[i + 1] - anchors[k * 3 + 1];
          const dz = p[i + 2] - anchors[k * 3 + 2];
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d < 1e-12) continue;
          const sign = band > 0 ? -1 : 1;
          gx = (dx / d) * sign; gy = (dy / d) * sign; gz = (dz / d) * sign;
        } else {
          const sign = band > 0 ? -Math.sign(offset) : 1;
          gx = normals![k * 3] * sign; gy = normals![k * 3 + 1] * sign; gz = normals![k * 3 + 2] * sign;
        }
        p[i] += wk * gx * dLambda;
        p[i + 1] += wk * gy * dLambda;
        p[i + 2] += wk * gz * dLambda;
      }
    },
    maxViolation(state: RelaxState): number {
      let worst = 0;
      for (let k = 0; k < count; k++) {
        const offset = offsetOf(state.positions, k);
        const value = band > 0 ? band - Math.abs(offset) : offset;
        if (band > 0 && value >= 0) continue;
        worst = Math.max(worst, Math.abs(value));
      }
      return worst;
    },
  };
}
