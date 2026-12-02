/**
 * Every geometry source, knitted with every pattern of its cell type.
 *
 * The demos are a matrix — dozens of surfaces × seven stitches — and a change in
 * the shared pipeline can break one corner of it (a non-orientable seam, a mesh
 * with degenerate polar faces, a tiling with the wrong valences) while the demo
 * you happen to have open still looks perfect. This walks the whole matrix
 * head-first at low resolution and demands only that nothing throws and every
 * point that comes out is a real number.
 *
 * It runs the REAL pipeline — `buildFabric` / `buildFabricBorder`, the same two
 * calls the studio makes — rather than re-composing the stages by hand, so a
 * pipeline reordering is exercised here and not just in the browser.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sources } from '../src/geometry/sources/index.ts';
import { patternsFor } from '../src/weave/patterns/index.ts';
import { defaultParams } from '../src/params.ts';
import { buildFabric, buildFabricBorder } from '../src/pipeline.ts';
import { makeStrandTubes } from '../src/output/tubes.ts';
import { MeshBasicMaterial } from 'three';

/** Source resolution sliders, clamped small so the matrix runs quickly. */
function coarseOptions(params: ReturnType<typeof defaultParams>): Record<string, number> {
  const out = { ...params };
  for (const key of Object.keys(out)) out[key] = Math.min(out[key], key === 'n' ? 6 : 10);
  return out;
}

for (const source of sources) {
  for (const pattern of patternsFor(source.cellType)) {
    test(`${source.id} × ${pattern.id}`, () => {
      const geometry = source.build(coarseOptions(defaultParams(source.params)));
      assert.ok(geometry.mesh.faces.length > 0, 'source builds a mesh');

      const fabric = buildFabric(geometry, pattern, {
        patternOptions: defaultParams(pattern.params),
        baseRadius: 0.02, conformal: 0.5, clearance: 0.15,
        smoothing: 2, selvedge: 0.6,
      });
      const result = fabric.result;

      for (let i = 0; i < result.strands.length; i++) {
        for (const p of result.strands[i]) {
          assert.ok(Number.isFinite(p.x + p.y + p.z), `finite point in strand ${i}`);
        }
        for (const r of result.strandRadii[i] ?? []) {
          assert.ok(Number.isFinite(r) && r > 0, `positive radius in strand ${i}`);
        }
      }

      // And it must survive being turned into geometry, plies and all.
      const group = makeStrandTubes(result, { materials: new MeshBasicMaterial(), tubeRadius: 0.02, plies: 3 });
      for (const child of group.children) {
        const position = (child as { geometry?: { getAttribute(name: string): { count: number } | undefined } })
          .geometry?.getAttribute('position');
        assert.ok(position && position.count > 0, 'tubes have vertices');
      }

      // Both border finishes must not throw for any source — and every point of
      // whatever they produce has to be real (the woven cord leans on
      // nearest-point projection onto the boundary loops, which is where a
      // degenerate mesh would show up).
      for (const style of ['plain', 'woven'] as const) {
        const border = buildFabricBorder(fabric, { style, railRadius: 0.02, inset: 0.05 });
        for (const strand of border?.strands ?? []) {
          for (const p of strand) assert.ok(Number.isFinite(p.x + p.y + p.z), `finite ${style} border point`);
        }
      }
    });
  }
}
