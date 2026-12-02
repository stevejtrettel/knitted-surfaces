/**
 * Solver registry — same shape as the pattern and source registries, so a new
 * integrator is one file plus one line here, and the UI can offer a dropdown.
 *
 * Every solver consumes the same `Constraint` interface (a scalar and its
 * gradient), so nothing in `constraints/` has to know which one is running.
 */

import type { Solver } from '../types.ts';
import { xpbdSolver } from './xpbd.ts';

export { xpbdSolver };

export const solvers: Solver[] = [xpbdSolver];

export function solverById(id: string): Solver {
  return solvers.find((s) => s.id === id) ?? xpbdSolver;
}
