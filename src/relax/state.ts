/**
 * Particle state helpers.
 */

import { Vector3 } from 'three';
import type { Constraint, RelaxState } from './types.ts';

export function createState(count: number): RelaxState {
  return {
    count,
    positions: new Float64Array(count * 3),
    velocities: new Float64Array(count * 3),
    invMass: new Float64Array(count).fill(1),
    prev: new Float64Array(count * 3),
  };
}

export function setPosition(state: RelaxState, i: number, p: Vector3): void {
  state.positions[i * 3] = p.x;
  state.positions[i * 3 + 1] = p.y;
  state.positions[i * 3 + 2] = p.z;
}

export function getPosition(state: RelaxState, i: number, out = new Vector3()): Vector3 {
  return out.set(state.positions[i * 3], state.positions[i * 3 + 1], state.positions[i * 3 + 2]);
}

/** Distance between two particles. */
export function distance(state: RelaxState, i: number, j: number): number {
  const p = state.positions;
  const dx = p[j * 3] - p[i * 3];
  const dy = p[j * 3 + 1] - p[i * 3 + 1];
  const dz = p[j * 3 + 2] - p[i * 3 + 2];
  return Math.hypot(dx, dy, dz);
}

export function allFinite(state: RelaxState): boolean {
  const p = state.positions;
  for (let i = 0; i < p.length; i++) if (!Number.isFinite(p[i])) return false;
  return true;
}

export function resetMultipliers(constraints: Constraint[]): void {
  for (const c of constraints) c.lambda = 0;
}

/** Largest violation over a constraint list; unilateral constraints count only when active. */
export function maxViolation(state: RelaxState, constraints: Constraint[]): number {
  let worst = 0;
  for (const c of constraints) {
    const value = c.evaluate(state);
    if (c.unilateral && value >= 0) continue;
    worst = Math.max(worst, Math.abs(value));
  }
  return worst;
}

/** Largest |C| per constraint kind — which constraints are unhappy, and how much. */
export function violationByKind(
  state: RelaxState,
  lists: Constraint[][],
  into: Record<string, number> = {},
): Record<string, number> {
  for (const list of lists) {
    for (const c of list) {
      const value = c.evaluate(state);
      if (c.unilateral && value >= 0) continue;
      into[c.kind] = Math.max(into[c.kind] ?? 0, Math.abs(value));
    }
  }
  return into;
}
