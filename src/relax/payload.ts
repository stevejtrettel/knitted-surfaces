/**
 * What relaxation actually needs, in a form that can cross a worker boundary.
 *
 * The driver used to take an `Analysis`, which is a half-edge mesh full of object
 * references — fine in one thread, impossible to post to another. It turns out to
 * use very little of it: the mean edge length, a face centroid and normal for the
 * surface constraint, and which rings are linked. All of that is numbers, so it
 * is extracted once into typed arrays that transfer without copying.
 *
 * The side benefit is that `src/relax` no longer depends on the weave layer for
 * anything but the `WeaveResult` shape it maps to and from.
 */

import { Vector3 } from 'three';
import type { Analysis, WeaveResult } from '../weave/types.ts';
import { faceCenter, faceNormal } from '../geometry/geometry.ts';
import { ringPairs } from './linking.ts';

/** The mesh, as far as relaxation is concerned. */
export interface SurfaceData {
  /** 3 floats per face. */
  centers: Float64Array;
  /** 3 floats per face. */
  normals: Float64Array;
  /** The scale everything spatial is measured against. */
  meanEdge: number;
  /** Strand index pairs expected to stay linked; 2 entries per pair. */
  ringPairs: Int32Array;
}

/** A whole relaxation job, ready to post to a worker. */
export interface RelaxJob {
  /** 3 floats per sample, strands laid end to end. */
  positions: Float64Array;
  /** One radius per sample. */
  radii: Float64Array;
  /** Sample count per strand. */
  lengths: Int32Array;
  closed: Uint8Array;
  families: Int32Array;
  surface: SurfaceData;
}

export function toSurfaceData(analysis: Analysis, result: WeaveResult): SurfaceData {
  const { mesh, positions } = analysis;
  const faces = mesh.faces;
  const centers = new Float64Array(faces.length * 3);
  const normals = new Float64Array(faces.length * 3);
  for (let f = 0; f < faces.length; f++) {
    const c = faceCenter(mesh, faces[f], positions);
    const n = faceNormal(mesh, faces[f], positions);
    centers[f * 3] = c.x; centers[f * 3 + 1] = c.y; centers[f * 3 + 2] = c.z;
    normals[f * 3] = n.x; normals[f * 3 + 1] = n.y; normals[f * 3 + 2] = n.z;
  }

  let total = 0;
  let count = 0;
  for (const he of mesh.halfEdges) {
    total += positions[he.origin.index].distanceTo(positions[he.next.origin.index]);
    count++;
  }

  const pairs = ringPairs(analysis, result);
  const flatPairs = new Int32Array(pairs.length * 2);
  for (let k = 0; k < pairs.length; k++) {
    flatPairs[k * 2] = pairs[k][0];
    flatPairs[k * 2 + 1] = pairs[k][1];
  }

  return { centers, normals, meanEdge: count > 0 ? total / count : 1, ringPairs: flatPairs };
}

/** Flatten the strands of a result into the job's typed arrays. */
export function toRelaxJob(result: WeaveResult, surface: SurfaceData): RelaxJob {
  let count = 0;
  for (const strand of result.strands) count += strand.length;

  const positions = new Float64Array(count * 3);
  const radii = new Float64Array(count);
  const lengths = new Int32Array(result.strands.length);
  const closed = new Uint8Array(result.strands.length);
  const families = new Int32Array(result.strands.length);

  let at = 0;
  for (let s = 0; s < result.strands.length; s++) {
    const points = result.strands[s];
    const perPoint = result.strandRadii[s];
    lengths[s] = points.length;
    closed[s] = result.strandClosed[s] ? 1 : 0;
    families[s] = result.strandFamilies[s];
    for (let k = 0; k < points.length; k++) {
      positions[at * 3] = points[k].x;
      positions[at * 3 + 1] = points[k].y;
      positions[at * 3 + 2] = points[k].z;
      const r = perPoint?.[k];
      radii[at] = Number.isFinite(r) ? (r as number) : 0.01;
      at++;
    }
  }
  return { positions, radii, lengths, closed, families, surface };
}

/** Rebuild a `WeaveResult` from a job and a set of positions. */
export function toWeaveResult(job: RelaxJob, positions: Float64Array): WeaveResult {
  const strands: Vector3[][] = [];
  const strandRadii: (number[] | null)[] = [];
  let at = 0;
  for (let s = 0; s < job.lengths.length; s++) {
    const points: Vector3[] = [];
    const radii: number[] = [];
    for (let k = 0; k < job.lengths[s]; k++) {
      points.push(new Vector3(positions[at * 3], positions[at * 3 + 1], positions[at * 3 + 2]));
      radii.push(job.radii[at]);
      at++;
    }
    strands.push(points);
    strandRadii.push(radii);
  }
  return {
    strands,
    strandRadii,
    strandFamilies: [...job.families] as WeaveResult['strandFamilies'],
    strandClosed: [...job.closed].map((c) => c === 1),
  };
}
