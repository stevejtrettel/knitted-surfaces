/**
 * The regular tiling {p,q} of the hyperbolic plane — p-gons, q around each
 * vertex — as a flat mesh in the Poincaré disk (the xz-plane, radius `scale`).
 *
 * Built in the hyperboloid model ⟨u,v⟩ = uₓvₓ + u_yv_y − u_zv_z. The central
 * p-gon has its vertices at hyperbolic distance ρ from the origin, where
 * cosh ρ = cot(π/p)·cot(π/q); every other tile is reached by reflecting a tile
 * across one of its own edges (each edge's geodesic is a mirror of the tiling),
 * breadth first, deduplicated by centroid. A tile is kept while its projected
 * edge is at least `minEdge` long, so the patch stops where the tiles would be
 * smaller than the strands drawn on them.
 *
 * Mesh cells are the tiles themselves, so p = 3 gives a triangle mesh and p = 4 a
 * quad mesh — the two cell types the weave pipeline knows. Edges are straight
 * chords between the projected vertices (the patterns draw within each cell).
 *
 * Same construction as src/geometry/tilings/triangleGroup.ts, for regular
 * polygons rather than Schwarz triangles.
 */
import { Vector3 } from 'three';
import type { ParsedMesh } from '../../src/geometry/types.ts';

const mdot = (a: Vector3, b: Vector3) => a.x * b.x + a.y * b.y - a.z * b.z;
const reflect = (v: Vector3, m: Vector3) => v.clone().addScaledVector(m, -2 * mdot(v, m));

/** Spacelike unit normal of the geodesic through hyperboloid points a, b. */
function mirror(a: Vector3, b: Vector3): Vector3 {
  const w = new Vector3().crossVectors(new Vector3(a.x, a.y, -a.z), new Vector3(b.x, b.y, -b.z));
  return w.multiplyScalar(1 / Math.sqrt(Math.abs(mdot(w, w))));
}

const onHyperboloid = (v: Vector3) => {
  const out = v.clone().multiplyScalar(1 / Math.sqrt(Math.abs(mdot(v, v))));
  return out.z < 0 ? out.negate() : out;
};

const toDisk = (v: Vector3, scale: number) => new Vector3((scale * v.x) / (1 + v.z), 0, (scale * v.y) / (1 + v.z));

const key = (v: Vector3) => `${Math.round(v.x * 1e5)},${Math.round(v.y * 1e5)},${Math.round(v.z * 1e5)}`;

export interface PQOptions {
  p: number;
  q: number;
  /** Disk radius. Default 2.4. */
  scale?: number;
  /** Smallest projected edge kept, as a fraction of the disk radius. Default 0.02. */
  minEdge?: number;
  /** Hard cap on the number of tiles. Default 6000. */
  maxTiles?: number;
  /**
   * Square tilings only: cut each tile into n×n cells, so the fabric is finer
   * than the tiling (the tile edges stay mesh edges, and the tile vertices keep
   * valence q). Points are interpolated on the hyperboloid. Default 1.
   */
  subdivide?: number;
}

export function makePQTiling(o: PQOptions): ParsedMesh {
  const { p, q } = o;
  const scale = o.scale ?? 2.4;
  const minEdge = (o.minEdge ?? 0.02) * scale;
  const maxTiles = o.maxTiles ?? 6000;
  if ((p - 2) * (q - 2) <= 4) throw new Error(`{${p},${q}} is not hyperbolic`);

  const rho = Math.acosh(1 / (Math.tan(Math.PI / p) * Math.tan(Math.PI / q)));
  // Rotate so a vertex points along +x for odd p, an edge for even — a calm opening.
  const phase = Math.PI / p;
  const first: Vector3[] = [];
  for (let k = 0; k < p; k++) {
    const t = phase + (2 * Math.PI * k) / p;
    first.push(new Vector3(Math.sinh(rho) * Math.cos(t), Math.sinh(rho) * Math.sin(t), Math.cosh(rho)));
  }

  const vertices: Vector3[] = [];
  const faces: number[][] = [];
  const ids = new Map<string, number>();
  const seen = new Set<string>();
  const vid = (v: Vector3) => {
    const k = key(v);
    let id = ids.get(k);
    if (id === undefined) { id = vertices.length; ids.set(k, id); vertices.push(toDisk(v, scale)); }
    return id;
  };
  const centroidKey = (poly: Vector3[]) => key(onHyperboloid(poly.reduce((c, v) => c.add(v), new Vector3())));
  const bigEnough = (poly: Vector3[]) => toDisk(poly[0], scale).distanceTo(toDisk(poly[1], scale)) >= minEdge;

  const n = p === 4 ? Math.max(1, Math.round(o.subdivide ?? 1)) : 1;
  let tiles = 0;
  const add = (poly: Vector3[]) => {
    const k = centroidKey(poly);
    if (seen.has(k) || !bigEnough(poly)) return false;
    seen.add(k);
    tiles++;
    if (n === 1) { faces.push(poly.map(vid)); return true; }
    // bilinear on the hyperboloid, then back onto it; edge points depend only on
    // the edge's two ends, so neighbouring tiles share them exactly (up to the key).
    const [a, b, c, d] = poly;
    const at = (i: number, j: number) => {
      const s = i / n, t = j / n;
      return onHyperboloid(new Vector3()
        .addScaledVector(a, (1 - s) * (1 - t)).addScaledVector(b, s * (1 - t))
        .addScaledVector(c, s * t).addScaledVector(d, (1 - s) * t));
    };
    const ids: number[][] = [];
    for (let i = 0; i <= n; i++) { ids.push([]); for (let j = 0; j <= n; j++) ids[i].push(vid(at(i, j))); }
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) faces.push([ids[i][j], ids[i + 1][j], ids[i + 1][j + 1], ids[i][j + 1]]);
    return true;
  };

  let frontier = [first];
  add(first);
  while (frontier.length && tiles < maxTiles) {
    const next: Vector3[][] = [];
    for (const poly of frontier) {
      for (let i = 0; i < p; i++) {
        const a = poly[i], b = poly[(i + 1) % p];
        const m = mirror(a, b);
        // reflect, then reverse so the winding (and so the twin half-edges) agree
        const img = poly.map((v) => onHyperboloid(reflect(v, m))).reverse();
        if (add(img)) next.push(img);
        if (tiles >= maxTiles) break;
      }
    }
    frontier = next;
  }
  return { vertices, faces };
}
