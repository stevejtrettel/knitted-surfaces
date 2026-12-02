/**
 * The path pipeline: geometry + pattern → finished strand paths.
 *
 * This is the whole library in one place, and it is deliberately blind to
 * rendering: everything here consumes and produces polylines with per-point radii
 * (`WeaveResult`), and nothing imports `src/output` or `src/scene`. Turning the
 * paths into something beautiful — a smooth swept tube, a plied yarn, an OBJ —
 * is `src/output`'s job, on top of what this returns.
 *
 *   width field → analyze → generate → smooth → selvedge → width
 *                                          → (relax → width) → clip
 *
 * The order carries the reasoning:
 *  - **selvedge before width**: a turn is drawn from the strands' own endpoints,
 *    and its points then pick up the width field like everything else;
 *  - **relax after width**: contact is sized by the yarn, so relaxation needs
 *    radii; and the points move, so width is re-evaluated on the settled curve;
 *  - **clip last**: a geometry that trims its fabric (`meta.clip`) trims the
 *    finished curves.
 *
 * This is the only file that composes `src/relax` into the pipeline; delete the
 * relax block here (and the sliders in `scene/weaveStudio.ts`) and the feature is
 * gone.
 */

import type { Geometry } from './geometry/types.ts';
import type { Analysis, Pattern, WeaveResult } from './weave/types.ts';
import { analyze } from './weave/routing/analyze.ts';
import { generateStrands } from './weave/generateStrands.ts';
import { smoothStrands } from './weave/smooth.ts';
import { joinSelvedges, type SelvedgeTurn } from './weave/selvedge.ts';
import { buildWidthField } from './weave/width.ts';
import { applyWidth } from './weave/radius.ts';
import { clipStrands, type ClipCan } from './weave/clip.ts';
import { buildBorder } from './weave/border.ts';
import { buildWovenBorder } from './weave/wovenBorder.ts';
import { relaxStrands, relaxBorder, type RelaxOptions, type SolveReport } from './relax/index.ts';

export interface FabricOptions {
  /** Options handed to the pattern's own `generateStrandCurve`. */
  patternOptions?: Record<string, number>;
  /** Base yarn radius. Default 0.012. */
  baseRadius?: number;
  /** 0 = constant width, 1 = fully proportional to local cell scale. Default 0. */
  conformal?: number;
  /** Crossing lift floor, as a fraction of the yarn width. Default 0.15. */
  clearance?: number;
  /** Laplacian smoothing rounds on the drawn curves. Default 0. */
  smoothing?: number;
  /** Selvedge turn bulge; 0 disables the pass. Default 0.6. */
  selvedge?: number;
  /** Let the fabric settle (`src/relax`). Omit or null to skip the pass. */
  relax?: { substeps: number; slack?: number; surfacePull?: number } | null;
}

/** The finished paths, plus everything a border or a renderer needs to know. */
export interface Fabric {
  geometry: Geometry;
  analysis: Analysis;
  result: WeaveResult;
  /** Where the selvedge turns landed — what a woven border threads through. */
  turns: SelvedgeTurn[];
  /** What the relax solve did, or null if the pass did not run. */
  relax: SolveReport | null;
}

/** Run the full path pipeline for one geometry + pattern. */
export function buildFabric(
  geometry: Geometry,
  pattern: Pattern<any>,
  opts: FabricOptions = {},
): Fabric {
  const width = buildWidthField(geometry, {
    baseRadius: opts.baseRadius ?? 0.012,
    conformal: opts.conformal ?? 0,
  });
  const analysis = analyze(geometry, pattern, { width, clearance: opts.clearance ?? 0.15 });
  let result = generateStrands(analysis, pattern, opts.patternOptions ?? {});
  result = smoothStrands(result, opts.smoothing ?? 0);

  const turns: SelvedgeTurn[] = [];
  const selvedge = opts.selvedge ?? 0.6;
  if (selvedge > 0) result = joinSelvedges(result, analysis, { bulge: selvedge, turns });
  result = applyWidth(result, width);

  let report: SolveReport | null = null;
  if (opts.relax && opts.relax.substeps > 0) {
    const relaxed = relaxStrands(result, analysis, opts.relax);
    report = relaxed.report;
    if (relaxed.applied) result = applyWidth(relaxed.result, width);
  }

  const clip = geometry.meta?.clip as ClipCan | undefined;
  if (clip) result = clipStrands(result, clip);

  return { geometry, analysis, result, turns, relax: report };
}

export interface FabricBorderOptions {
  /** 'plain': a smooth inset ring under the cloth. 'woven': a cord along the
   *  fabric's edge, weaving through the selvedge arches where they exist and
   *  running flat where they don't; it falls back to plain only when the mesh
   *  has no boundary at all (then both are null anyway). */
  style: 'plain' | 'woven';
  /** Tube radius the border will be drawn at. */
  railRadius: number;
  /** Plain ring: how far in from the true edge. Default 0.1. */
  inset?: number;
  /** Woven cord: swing as a multiple of the bare clearance. Default 1. */
  weave?: number;
  /**
   * Woven cord: settle it against the (pinned) fabric after drawing —
   * `relax/relaxBorder.ts`. The drawn cord fixes the topology; this tensions it
   * onto the arches it threads. Omit or null to keep the drawn cord.
   */
  relax?: RelaxOptions | null;
}

/**
 * The border that finishes the fabric's edge, as ordinary strands — so it renders
 * and exports through exactly the same path as the fabric. Null when the
 * geometry has no edge to bind.
 */
export function buildFabricBorder(fabric: Fabric, opts: FabricBorderOptions): WeaveResult | null {
  if (opts.style === 'woven') {
    const woven = buildWovenBorder(fabric.geometry, fabric.turns, {
      railRadius: opts.railRadius,
      weave: opts.weave,
      fabric: fabric.result,
    });
    if (woven) {
      if (!opts.relax) return woven;
      // Settled against the fabric as it actually is — including any relax the
      // fabric itself had — so the cord rests on the arches where they ended up,
      // not where the selvedge pass drew them.
      return relaxBorder(woven, fabric.result, fabric.analysis, opts.relax).result;
    }
  }
  return buildBorder(fabric.geometry, { inset: opts.inset ?? 0.1 });
}
