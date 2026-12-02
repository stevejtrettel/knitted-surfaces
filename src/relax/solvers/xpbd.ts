/**
 * XPBD — extended position-based dynamics.
 *
 * Stiffness comes from SUBSTEPS, not from iteration count: taking many small
 * steps with a couple of projections each is both stiffer and better behaved
 * than one big step solved to death (Macklin et al., *Small Steps in Physics
 * Simulation*). Compliance α is divided by dt² so material stiffness stays the
 * same when the substep count changes — the property that makes the controls in
 * the UI mean something fixed.
 *
 * This is a settling solver, not an animation: no gravity, and velocity is
 * heavily damped between substeps, following the way Yuksel et al. relax stitch
 * meshes. We want the configuration it converges to, not the path it takes.
 *
 * The projection loop knows nothing about what a constraint means — it reads
 * `C` and `∇C` — so every constraint type in `constraints/` works here, and a
 * different integrator can be dropped in beside this one.
 */

import { allFinite } from '../state.ts';
import type { ConstraintBatch, ConstraintSet, RelaxState, SolveOptions, SolveReport, Solver } from '../types.ts';

/** Largest violation across a list of batches. */
function worstOf(state: RelaxState, batches: ConstraintBatch[]): number {
  let worst = 0;
  for (const b of batches) worst = Math.max(worst, b.maxViolation(state));
  return worst;
}

function byKind(state: RelaxState, batches: ConstraintBatch[], into: Record<string, number>): Record<string, number> {
  for (const b of batches) into[b.kind] = Math.max(into[b.kind] ?? 0, b.maxViolation(state));
  return into;
}

/** Clamp how far each particle moved this substep — the anti-tunnelling rule. */
function capDisplacement(state: RelaxState, limit: number): void {
  const limitSq = limit * limit;
  for (let i = 0; i < state.count; i++) {
    const dx = state.positions[i * 3] - state.prev[i * 3];
    const dy = state.positions[i * 3 + 1] - state.prev[i * 3 + 1];
    const dz = state.positions[i * 3 + 2] - state.prev[i * 3 + 2];
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq <= limitSq || distSq === 0) continue;
    const scale = limit / Math.sqrt(distSq);
    state.positions[i * 3] = state.prev[i * 3] + dx * scale;
    state.positions[i * 3 + 1] = state.prev[i * 3 + 1] + dy * scale;
    state.positions[i * 3 + 2] = state.prev[i * 3 + 2] + dz * scale;
  }
}

function countOf(batches: ConstraintBatch[]): number {
  let n = 0;
  for (const b of batches) n += b.count;
  return n;
}

export const xpbdSolver: Solver = {
  id: 'xpbd',
  label: 'XPBD',

  solve(state: RelaxState, set: ConstraintSet, opts: SolveOptions): SolveReport {
    const started = Date.now();
    const substeps = Math.max(1, Math.floor(opts.substeps));
    const h = opts.dt / substeps;
    const alphaScale = 1 / (h * h);
    const refresh = Math.max(1, opts.contactRefresh ?? 4);

    let contacts = set.refreshContacts(state);
    const initialPenetration = worstOf(state, contacts);

    for (let step = 0; step < substeps; step++) {
      // The last substep always gets a fresh set: the report's `penetration` —
      // the number the driver's accept/reject gate reads — is evaluated against
      // the live set, so overlap created after the final rebuild would otherwise
      // be neither constrained nor measured.
      if (step > 0 && (step % refresh === 0 || step === substeps - 1)) {
        contacts = set.refreshContacts(state);
      }

      state.prev.set(state.positions);
      for (let i = 0; i < state.count; i++) {
        if (state.invMass[i] === 0) continue;
        state.positions[i * 3] += state.velocities[i * 3] * h;
        state.positions[i * 3 + 1] += state.velocities[i * 3 + 1] * h;
        state.positions[i * 3 + 2] += state.velocities[i * 3 + 2] * h;
      }

      for (const b of set.standing) b.reset();
      for (const b of contacts) b.reset();
      for (let iteration = 0; iteration < opts.iterations; iteration++) {
        for (const b of set.standing) b.project(state, alphaScale);
        for (const b of contacts) b.project(state, alphaScale);
      }

      capDisplacement(state, opts.maxDisplacement);

      const decay = opts.damping / h;
      for (let i = 0; i < state.count * 3; i++) {
        state.velocities[i] = (state.positions[i] - state.prev[i]) * decay;
      }

      if (!allFinite(state)) {
        return {
          particles: state.count, constraints: countOf(set.standing), contacts: countOf(contacts),
          substeps: step + 1, penetration: Infinity, initialPenetration, worst: {}, brokenLinks: -1, flippedCrossings: -1,
          ms: Date.now() - started, finite: false,
        };
      }
    }

    // Reported against the contact set the solve was actually working with,
    // evaluated at the final positions — which is also fresh, because the last
    // substep always rebuilds. Rebuilding AGAIN here would cost a full
    // spatial-hash pass to learn what the live set already knows.
    const finalContacts = contacts;
    return {
      particles: state.count,
      constraints: countOf(set.standing),
      contacts: countOf(finalContacts),
      substeps,
      penetration: worstOf(state, finalContacts),
      initialPenetration,
      worst: byKind(state, finalContacts, byKind(state, set.standing, {})),
      // Both filled in by the driver, which owns the before-and-after comparison.
      brokenLinks: -1,
      flippedCrossings: -1,
      ms: Date.now() - started,
      finite: true,
    };
  },
};
