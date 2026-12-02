/**
 * Relaxation — let the drawn fabric settle.
 *
 * The public face of the subsystem is one function, `relaxStrands`, mapping a
 * `WeaveResult` to a `WeaveResult`. Nothing in `src/weave`, `src/geometry` or
 * `src/output` imports this directory — only `src/pipeline.ts` composes it in —
 * so removing the feature is: delete `src/relax/`, drop the relax block in
 * `pipeline.ts` and the sliders in `weaveStudio.ts`, delete `test/relax.test.ts`.
 * Nothing else refers to it.
 *
 * Layout:
 *   types.ts        the Constraint contract (a scalar C and its gradient)
 *   state.ts        flat particle arrays
 *   constraints/    length · bend · contact · surface, + an FD gradient checker
 *   solvers/        registry; XPBD today, anything obeying `Solver` tomorrow
 *   spatialHash.ts  which samples are close enough to touch
 *   linking.ts      did two rings come unlinked?
 *   crossings.ts    did a strand pass through another?
 *   payload.ts      the mesh reduced to typed arrays, so the driver needs no Analysis
 *   relaxStrands.ts the driver
 */

export {
  relaxStrands, createRelaxSession,
  type RelaxOptions, type RelaxResult, type RelaxSession, type RelaxContext,
} from './relaxStrands.ts';
export { relaxBorder } from './relaxBorder.ts';
export {
  toSurfaceData, toRelaxJob, toWeaveResult,
  type RelaxJob, type SurfaceData,
} from './payload.ts';

export { solvers, solverById } from './solvers/index.ts';
export type { Constraint, RelaxState, SolveReport, Solver } from './types.ts';
