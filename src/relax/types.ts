/**
 * Relaxation kernel — types.
 *
 * The whole subsystem is built around one idea: a constraint is a scalar
 * function of particle positions, `C(x)`, plus its gradient. Nothing else. XPBD
 * needs exactly that pair to project a constraint, and an energy-based solver
 * needs exactly that pair to evaluate `E = ½C²/α` and `∇E = C∇C/α` — so writing
 * every constraint this way is what lets the integrator be swapped without
 * touching any physics.
 *
 * Nothing in `src/weave` or `src/output` imports this directory. Relaxation
 * reads a finished `WeaveResult` and returns another one, so deleting
 * `src/relax/` and its single call site in the studio removes the feature
 * entirely.
 */

/**
 * Particle state. Flat arrays rather than `Vector3[]` because the solver touches
 * every component many times per frame, and because a flat layout is what a GPU
 * or worker port would want later.
 */
export interface RelaxState {
  readonly count: number;
  /** 3·count current positions. */
  positions: Float64Array;
  /** 3·count velocities. */
  velocities: Float64Array;
  /** count inverse masses; 0 pins a particle. */
  invMass: Float64Array;
  /** 3·count scratch: positions at the start of the current substep. */
  prev: Float64Array;
}

/**
 * A scalar constraint on a handful of particles.
 *
 * `lambda` is the XPBD Lagrange multiplier. It lives on the constraint because
 * XPBD accumulates it across the iterations of a substep; a solver that doesn't
 * need it simply ignores it, and the batch that wraps the constraint resets it
 * each substep via `ConstraintBatch.reset()`.
 */
export interface Constraint {
  readonly kind: string;
  /** Particle indices this constraint couples. */
  readonly particles: readonly number[];
  /** C(x). Satisfied at 0. */
  evaluate(state: RelaxState): number;
  /** ∂C/∂x, written as 3 floats per entry of `particles`. */
  gradient(state: RelaxState, out: Float64Array): void;
  /** Inverse stiffness. 0 = as hard as the solver can make it. */
  compliance: number;
  /** If set, the constraint only acts while C < 0 (contact, the curvature
   *  ceiling, and surface/tether in corridor mode). */
  unilateral?: boolean;
  /** XPBD multiplier; solver-owned. */
  lambda: number;
}

export interface SolveOptions {
  /** Substeps per solve. Stiffness comes from substeps, not iterations. */
  substeps: number;
  /** Constraint-projection sweeps per substep. */
  iterations: number;
  /** Total pseudo-time for the solve. */
  dt: number;
  /** Velocity retained between substeps. Low = settle quickly, no ringing. */
  damping: number;
  /**
   * Largest distance a particle may move in one substep. This is what keeps a
   * strand from tunnelling through its neighbour between steps — the only way
   * the "curves never cross, so the topology can't change" guarantee can fail
   * in discrete time. Sized from the yarn radius by the driver.
   */
  maxDisplacement: number;
  /** Rebuild the contact set every N substeps. */
  contactRefresh?: number;
}

export interface SolveReport {
  particles: number;
  constraints: number;
  contacts: number;
  substeps: number;
  /**
   * Deepest overlap left between two yarn samples, in world units. THE measure
   * of whether the solve did its job: it is the only quantity that says the
   * fabric is physically valid, and the only one worth gating the result on.
   *
   * Deliberately not "the largest violation of any constraint" — the soft ones
   * are *supposed* to be violated. The tether's C is the distance a sample has
   * moved from where it was drawn, so a lump of that in the headline number
   * turns "the fabric settled nicely" into "the solve failed".
   */
  penetration: number;
  /** Same, before the solve. */
  initialPenetration: number;
  /** Largest |C| per constraint kind, for diagnosis. */
  worst: Record<string, number>;
  /**
   * Ring pairs whose linking number changed — i.e. yarn that pulled through
   * yarn. Should always be 0; anything else means the solve broke the fabric and
   * the driver discards it. -1 when the check did not apply.
   */
  brokenLinks: number;
  /**
   * Crossings whose sign flipped — strand passed through strand. The woven
   * counterpart of `brokenLinks`, and the general one: it needs no rings.
   * Should always be 0; -1 when the check did not run.
   */
  flippedCrossings: number;
  ms: number;
  /** False if the state went non-finite; the driver then discards the result. */
  finite: boolean;
}

/**
 * Many constraints of one kind, projected in a single typed loop.
 *
 * The `Constraint` interface above is the specification — one scalar, one
 * gradient, checkable against finite differences — but it is also one object and
 * two megamorphic calls per constraint per iteration, which measured at ~185ns a
 * throw and put a 37k-point fabric at 440ms. A batch holds the same constraints
 * as flat arrays and inlines the arithmetic, so the hot kinds cost a fraction of
 * that while the per-constraint maths stays identical (there is a test that pins
 * the two implementations together).
 *
 * A kind that isn't worth batching wraps its objects with `objectBatch`, so the
 * generic path is always available and new constraint types need no solver work.
 */
export interface ConstraintBatch {
  readonly kind: string;
  readonly count: number;
  /** One Gauss-Seidel sweep over every constraint in the batch. */
  project(state: RelaxState, alphaScale: number): void;
  /** Clear the XPBD multipliers (called once per substep). */
  reset(): void;
  /** Largest |C| over the batch; unilateral constraints count only when active. */
  maxViolation(state: RelaxState): number;
}

/** Constraints are rebuilt per solve, except contacts, which refresh on a timer. */
export interface ConstraintSet {
  /** Constraints that persist for the whole solve. */
  standing: ConstraintBatch[];
  /** Rebuild the contact constraints against the current positions. */
  refreshContacts(state: RelaxState): ConstraintBatch[];
}

export interface Solver {
  readonly id: string;
  readonly label: string;
  solve(state: RelaxState, set: ConstraintSet, opts: SolveOptions): SolveReport;
}
