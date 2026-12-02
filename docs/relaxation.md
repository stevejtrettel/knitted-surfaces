# Relaxation

Letting the drawn fabric settle.

Everything else in this repo *draws* yarn: a pattern decides where a strand goes
and puts it there. That produces a fabric with the right topology and the wrong
shape — stitches sit exactly where the mesh says, rings lie flat on their faces,
and nothing has ever pressed against anything else. Relaxation is the pass that
lets the yarn find its own shape under its own constraints.

It is optional and self-contained. Nothing in `src/weave`, `src/geometry` or
`src/output` imports `src/relax`; the whole feature is one function taking a
`WeaveResult` and returning a `WeaveResult`.

```
generate → smooth → selvedge → width → RELAX → width → clip → tubes
```

Relaxation runs after the width pass because contact is sized by the yarn, and
the width pass runs again afterwards because the points moved.

---

## 1. The shape of the subsystem

```
src/relax/
├── types.ts          Constraint, ConstraintBatch, Solver, RelaxState, SolveReport
├── state.ts          flat particle arrays and their helpers
├── constraints/      length · bend · curvature · contact · surface · tether
│                     + gradientError(), the finite-difference checker
├── batches.ts        the same maths in typed arrays — what actually runs
├── solvers/          registry; XPBD today
├── spatialHash.ts    which samples are near which
├── linking.ts        did two rings come unlinked?
├── crossings.ts      did a strand pass through another?
├── payload.ts        the job as typed arrays, for crossing a worker boundary
├── relaxStrands.ts   the driver, and the steppable session
├── relaxBorder.ts    the border cord tensioned against a pinned fabric
└── index.ts          the public face: relaxStrands, createRelaxSession, relaxBorder
```

### The Constraint contract

Everything is built on one idea: a constraint is a scalar function of particle
positions, `C(x)`, plus its gradient. Nothing else.

```ts
interface Constraint {
  readonly kind: string;
  readonly particles: readonly number[];
  evaluate(state): number;                    // C(x), satisfied at 0
  gradient(state, out: Float64Array): void;   // ∂C/∂x
  compliance: number;                         // inverse stiffness; 0 = hard
  unilateral?: boolean;                       // only acts while C < 0
  lambda: number;                             // XPBD multiplier
}
```

That pair is exactly what XPBD needs to project a constraint, and exactly what an
energy-based solver needs to evaluate `E = ½C²/α` and `∇E = C∇C/α`. Writing every
constraint this way is what makes the integrator swappable: `solvers/index.ts` is
a registry like the pattern and source registries, and a new solver is one file
plus one line.

### Why there are two implementations of the same maths

`constraints/` is the specification — readable, individually testable, checked
against finite differences. `batches.ts` is what runs: the same constraints held
as parallel typed arrays with the projection inlined.

The reason is measured, not assumed. Constraint objects cost ~185 ns per
projection, nearly all of it megamorphic dispatch, which put a 37k-point chain
mail at 440 ms. A kind that isn't worth batching wraps its objects with
`objectBatch`, so the generic path always exists and new constraint types need no
solver work.

**A test pins the two together**: the same constraints, projected both ways from
the same state, must land in identical positions. A performance rewrite that
quietly disagrees with its specification is worse than no rewrite.

---

## 2. The constraints

| kind | what it says | default |
|---|---|---|
| `length` | consecutive samples keep their spacing | hard (α = 0) |
| `bend` | curvature relaxes toward the strand's mean | α = 1e-3 |
| `curvature` | curvature may not exceed 1/(1.2·r) | ceiling, unilateral |
| `contact` | two samples stay ≥ r₁+r₂ apart | α = 1e-7, unilateral |
| `surface` | stay within a corridor of the drawn height | corridor |
| `tether` | stay within a corridor of the drawn position | corridor |

Four of these carry a lesson that cost real debugging time.

### Corridors, not springs

`surface` and `tether` are **unilateral corridors**: free inside a band, firm
outside. They began as ordinary springs, and that one choice made the entire
subsystem look broken.

In XPBD the compliance that enters a projection is `α̃ = α/h²` — with eight
substeps a factor of 64, so a tether at α = 1e-1 projects at `α̃ = 6.4` against a
unit-mass gradient and still corrects ~13% of its violation on every one of the
solve's sixteen projections. But the number was not the real problem. A spring —
however soft — has a preferred position for EVERY sample, so the equilibrium of
the whole solve is a weighted average between where the fabric wants to go and
where it was drawn; softening the spring moves the average, it never frees the
sample. The fabric settled 0.6% of a ring diameter and stopped, at equilibrium,
indistinguishable from a solver doing nothing.

The same mistake in `surface` pinned each sample's height above the surface,
freezing the one freedom a chain-mail ring needs in order to tilt.

As corridors, the two together took the effect from 0.6% to 20% of a ring
diameter.

**Corridor widths are measured in yarn diameters, not cells.** Tying them to cell
size handed every sample on a coarse mesh a licence to wander a whole cell, and
the fabric visibly tore itself around. A yarn is a yarn whatever mesh it was
drawn on; `driftBand` (default 4 diameters, capped by the cell) is the leash.

### Regularize means *even out* the curvature, not remove it

`regularize` blends each triple's bending rest value from its drawn curvature
toward **the strand's own mean curvature**.

The obvious alternative — target zero curvature, which is what the yarn-relaxation
literature does for a straight rod — is unsatisfiable here. Segment lengths are
hard constraints and a closed strand's total turning is fixed at 2π, so demanding
less curvature everywhere asks for a shape that does not exist. The solver's
least-bad answer is to flatten most of the strand and pile the leftover turning
into a few triples: the fabric stretches out flat and develops a **kink**.

Rings hid this completely, because the uniform-curvature shape of a closed loop
*is* a circle, which is where "straighter" converges anyway. Omega's tall arches
showed it on the first try.

Evening out the curvature asks only for a redistribution, which is always
achievable. Measured on omega (sharpest turn ÷ typical turn on the same strand):

| | drawn | regularize 0 | 0.7 |
|---|---|---|---|
| omega / plane | 3.6 | 3.4 | **2.2** |
| omega / cylinder | 17.9 | 5.6 | **2.7** |

### Thickness has two halves

*Between* strands, thickness is what `contact` enforces: centre-to-centre
distance ≥ r₁ + r₂, everywhere two strands approach.

*Within* a strand, it is the `curvature` ceiling. A tube of radius r swept along
a curve whose radius of curvature drops below r intersects itself on the inside
of the bend — the surface pinches through the centreline, and no amount of
strand-to-strand contact notices, because the strand is doing it to itself.
Discretely, for samples spaced h apart, `|p₀ − 2p₁ + p₂| ≈ h²κ`, so a limit on
that magnitude is a limit on curvature.

Each triple must use **its own** spacing. Reading it from the length-constraint
array by the bend-triple index works perfectly on a flat grid, where every
segment is the same length, and is out by up to 5.2× on a sphere.

---

## 3. The three regimes

Every standing constraint takes its rest value from the drawn curve unless
`regularize` or `slack` says otherwise. So with neither of those and nothing
touching, the drawn fabric is *already* the exact minimum, and the solve is
provably a no-op — which the driver detects and skips.

That gives three regimes, and knowing which one you are in explains almost every
"relaxation isn't doing anything" or "relaxation went mad":

| yarn / cell | what happens |
|---|---|
| below ~0.06 | nothing touches; only regularization moves anything |
| ~0.1 | genuine contact; the fabric settles against itself |
| above ~0.15 | more yarn than the pattern can hold; contacts cannot all be satisfied, the solver trades one overlap for another, and **the result is discarded** |

`demos/relax-lab/` exists to make this visible: the drawn fabric stays on screen as a
ghost, every contact is drawn as a red bar, and the solve steps one press at a
time. Yarn is specified as a fraction of cell size so the regimes sit at the same
slider positions on every model at every resolution.

---

## 4. Topology

**Is a topology change impossible?** No — and it is worth being precise about
why, because the informal argument is very nearly right.

Prevention rests on two things: strands cannot pass through each other while
contact holds them apart, and no particle may move further than 0.8 r in one
substep. In continuous time that would be a proof. Discretely it has three holes:

1. contacts are found between **samples**, so two strands can pass through each
   other *between* samples with no sample pair ever being close;
2. the contact set is rebuilt every few substeps, so a pair that comes into range
   mid-interval is unopposed until the next rebuild;
3. a substep is a finite jump; the displacement cap makes tunnelling unlikely,
   not impossible.

So the subsystem supplies the other half — **detection** — and the driver
discards any solve that fails it. Which invariant applies depends on the fabric.

### Rings: linking numbers (`linking.ts`)

For every pair of rings whose faces share an edge, the signed count of times one
ring passes through the other's spanning disk, before and after. Exact for the
roughly planar rings chain mail produces, and O(n) per pair.

### Everything else: crossing signs (`crossings.ts`)

A woven sheet has no linking number — nothing about it is knotted. What it has is
a **crossing sign** at every place two strands pass: for tangents tₐ, t_b and
separation s, the sign of `(tₐ × t_b) · s`. It is the quantity writhe sums, and it
can only change if the two curves pass through each other. They may slide,
stretch, rotate and swap ends, and it holds.

Two refinements were forced by measurement:

- **Sliding is not pulling through.** Watching fixed *sample pairs* reports a flip
  every time a crossing merely slides past a sample — and sliding is precisely
  what relaxation does. Witnesses are re-located before being re-read: the closest
  approach is searched for again in a window either side of where it was.

- **The check must decline to judge interlocked pairs.** Two linked rings cross
  each other *twice, with opposite signs, a few samples apart* — that is what
  being linked means — so relocation finds the wrong crossing and reads the
  opposite sign. On a chain-mail patch this reported 114,689 phantom flips while
  the linking numbers, which cannot be fooled this way, all held. Crossings are
  therefore only witnessed when **isolated**: no other crossing of the same strand
  pair within a few search windows. A weave's crossings are cells apart and sail
  through; a link's adjacent pair is skipped and left to `linking.ts`, which is
  the right invariant for it anyway.

### The full rejection list

A solve is discarded, and the drawn fabric returned untouched, if it:

- went non-finite;
- **increased** the deepest overlap (the too-fat-to-fit regime);
- changed any ring's linking number;
- flipped any witnessed crossing sign.

`SolveReport` carries all four, so the caller can say *why* nothing happened.

---

## 5. Performance

Measured on chain mail, 8 substeps, 2 iterations:

| points | contacts | time |
|---|---|---|
| 9k | 0 | 33 ms |
| 21k | 528 | 89 ms |
| 37k | 3,968 | 139 ms |
| 83k | 21k | 525 ms |

Getting there was 3.2× from 440 ms, and the profile was not where it looked:

- **Typed batches** removed the dispatch cost — but sweeping `contactRefresh`
  from 1 to 100 showed that each **contact rebuild** cost ~55 ms while *all* the
  projection cost ~50 ms. Optimising the projection alone would have been the
  wrong target.
- The **spatial query stopped taking a callback** and fills a caller-owned buffer.
  That closure ran a million-odd times per rebuild and cost more than the work
  inside it.
- The report **stopped rebuilding the contact set** to describe it — a full
  spatial-hash pass, a third of the solve, to learn what the live set knew.

Topology verification adds ~65 ms at 37k points and can be turned off
(`verifyLinks`, `verifyCrossings`).

---

## 6. Long solves without freezing the page

A long run is chunked across animation frames: one `session.step(substeps)` per
frame, with the browser given the gap between. The view keeps rendering, the
readout keeps counting, and Stop takes effect on the next frame. It is the Step
button pressed repeatedly, and it reuses exactly the code path that Step does.

**There was a Web Worker here, and it was removed.** Off-thread solving is the
textbook answer and it is the wrong trade at this size. A chunk costs a handful
of milliseconds, so yielding between chunks already keeps the page responsive,
while the worker cost a serialization boundary, a message protocol, a second
lifecycle to get right — and three separate bugs that all presented identically
as "it never finishes and Cancel does nothing":

1. stepping one substep at a time, when every `step()` rebuilds the contact set —
   2.7× *slower* off-thread than on it;
2. `options.substeps` meaning "chunk" on one side of the boundary and "how long
   to run" on the other, which collapsed the run into a single enormous call
   with no progress ticks, no cancellation checks (both happen only *between*
   chunks), and a substep size 50× smaller than intended;
3. no `onerror` handler, so a worker that failed to load left the caller waiting
   on a promise that would never settle.

Each was real and each was found by reading rather than running, because a
worker's failure modes are invisible from outside the browser. `payload.ts`
survives the removal: reducing the mesh to typed arrays decoupled the driver from
`Analysis` — `relaxStrands` accepts either — which is worth having on its own,
and is covered by a test asserting both paths give identical results.

If a solve ever genuinely needs to outlive the frame budget, the way back is not
to reinstate the message protocol but to make the worker run the *same* chunked
loop, and to test it in a browser before believing any of it.

---

## 7. Parameters

| option | default | meaning |
|---|---|---|
| `substeps` | 8 | stiffness comes from substeps, not iterations |
| `iterations` | 2 | projection sweeps per substep |
| `regularize` | 0.35 | how strongly curvature evens out along a strand |
| `surfacePull` | 0.5 | 0 = free within a cell, 1 = pinned to the drawn height |
| `driftBand` | 4 | leash radius, in yarn diameters |
| `slack` | 1 | rest-length scale; >1 is more yarn than the path needs |
| `minBendRadius` | 1.2 | tightest bend, in yarn radii; 0 disables |
| `radiusScale` | 1 | contact radius as a multiple of the yarn radius |
| `contactRefresh` | 4 | rebuild the contact set every N substeps |
| `pinnedStrands` | — | strand indices frozen as ground: infinite mass, no constraints of their own, one-sided contacts |
| `surfaceCorridor` | true | hold samples near their drawn height; a border solve turns it off |
| `maxPenetration` | ~0 | overlap the accept gate tolerates; a tensioned solve raises it |

### Relaxing the border

`relaxBorder(border, fabric, context)` is the first consumer of `pinnedStrands`:
the fabric is frozen, the cord's rest lengths are shortened a few percent
(`slack` 0.97 — a binding is *tensioned*), and the solve pulls the cord taut
until contact with the selvedge arches stops it. Drawing decides what the cord
threads; relaxation decides where it rests. Because pressing into the arches is
the point, the accept gate is given an overlap budget of 20% of the cord radius
instead of the float-noise default — and the crossing-sign verification still
rejects any solve that would un-thread an arch. The relax lab's Border + Pin
fabric toggles run exactly this solve, and the unpinned variant (the joint
solve, where a tight binding can compress its turns) one click away.

---

## 8. Testing

The tests are the design, and three of them earn their keep repeatedly:

1. **Finite-difference gradient checks** on every constraint. A wrong derivative
   does not fail loudly; it produces a solver that mostly works and occasionally
   explodes on a mesh you were not looking at.
2. **Batch/object equivalence**, so the fast path cannot drift from the spec.
3. **A genuine pull-through**, constructed by hand — two strands crossing, then
   the same two with one passing *under* instead of over, nothing else changed —
   asserting every witness catches it, and that a crossing which merely *slid* is
   not reported.

Plus: linking preserved through a chain-mail relaxation; no bend tighter than the
yarn's own tube; determinism; idempotence; regularization never leaving a strand
kinkier than drawn; and a deliberately **graded mesh**, which is the only thing
that catches per-strand indexing bugs — on a regular grid every spacing is the
same number and the wrong index gives the right answer.

---

## 9. Removing it

Delete `src/relax/`, `demos/relax-lab/` and `test/relax.test.ts`, then drop the
relax block in `src/pipeline.ts` and the relax sliders in
`scene/weaveStudio.ts`. Nothing else refers to it — no file outside `src/relax/`
is imported by anything inside it except `weave/types.ts` (for `WeaveResult`)
and `geometry/geometry.ts`.

---

## 10. Not done

- **A crossing-graph model.** Relaxation currently moves every rendered sample.
  The yarn-simulation literature (Cirio et al.) instead uses one node per
  *crossing* plus a sliding coordinate, which is ~100× fewer degrees of freedom
  and preserves topology by construction. The stitcher already knows every
  crossing, so the hard part is free; patterns would reconstruct their curves
  through relaxed crossings.
- **A single-cell driver.** The same solver on a one-face mesh with periodic
  boundary conditions, relaxing one tile that then stamps everywhere.
- **A strain-indexed cell database** (Sperl et al.), which is the above plus a
  lookup, and the only way to get full-garment relaxation at 60 fps.
- **Sliding** is in the DOF layout but locked at compliance 0.
