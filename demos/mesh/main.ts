/**
 * Your Mesh
 *
 * Load any OBJ and knit it. The cell type is read off the mesh itself — all
 * quads knits as a quad fabric, all triangles as a triangle fabric — and the
 * pattern picker follows, so there is one demo for both arities where there
 * used to be two. Starts on a bundled torus.
 */

import { createWeaveStudio } from '@/scene/weaveStudio.ts';
import { Tab } from '@/scene/panel.ts';
import { buildPatternControls, type PatternControls } from '@/weave/patterns/index.ts';
import { loadOBJFile } from '@/io.ts';
import { parseOBJ } from '@/geometry/parseOBJ.ts';
import type { CellType, Geometry, ParsedMesh } from '@/geometry/types.ts';

const studio = createWeaveStudio({ border: true });
let geometry: Geometry | null = null;

/** 'quad' or 'tri' if the mesh is homogeneous, null if it is mixed. */
function arityOf(mesh: ParsedMesh): CellType | null {
  let quads = 0, tris = 0;
  for (const f of mesh.faces) {
    if (f.length === 4) quads++;
    else if (f.length === 3) tris++;
    else return null;
  }
  if (quads > 0 && tris === 0) return 'quad';
  if (tris > 0 && quads === 0) return 'tri';
  return null;
}

// The pattern picker is rebuilt whenever the arity changes, exactly as the
// source-driven demos rebuild it when the cell type control flips.
const patternBox = document.createElement('div');
patternBox.style.cssText = 'display:flex;flex-direction:column;gap:9px;';
studio.lookTab.page.prepend(patternBox);
const patternTab = new Tab(patternBox);
let patternControls: PatternControls | null = null;
let patternArity: CellType | null = null;

function setMesh(mesh: ParsedMesh): void {
  const cellType = arityOf(mesh);
  if (!cellType) {
    alert('Mesh must be all quads or all triangles.');
    return;
  }
  geometry = { cellType, mesh };
  if (patternArity !== cellType) {
    patternArity = cellType;
    patternBox.innerHTML = '';
    patternControls = buildPatternControls(patternTab, cellType, {
      value: cellType === 'quad' ? 'loop' : 'chainmail',
      onChange: studio.rebuild,
    });
  }
  studio.rebuild();
}

studio.geometryTab.button('Load OBJ…', async () => {
  const parsed = await loadOBJFile();
  if (parsed) setMesh(parsed);
});

studio.start({
  geometry: () => geometry,
  pattern: () => patternControls!.pattern,
  options: () => patternControls!.options,
});

fetch(`${import.meta.env.BASE_URL}meshes/torus.obj`)
  .then((r) => r.text())
  .then((text) => setMesh(parseOBJ(text)))
  .catch((e) => console.error('Failed to load default mesh:', e));
