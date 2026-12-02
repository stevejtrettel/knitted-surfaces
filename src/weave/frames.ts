/**
 * Rotation-minimizing frames along a polyline — curve math, not rendering.
 *
 * A Frenet frame twists wildly at inflections (the normal flips wherever the
 * curvature changes sign), so everything that needs a cross-section frame — the
 * tube sweep, the ply helices — uses parallel transport instead: start with any
 * normal perpendicular to the first tangent and rotate it by exactly the rotation
 * that carries each tangent to the next. For a closed curve the frame does not
 * generally meet itself after a full lap; the residual angle is distributed
 * evenly over the points, so the frame — and anything phased against it, like a
 * ply helix — closes at the seam.
 */

import { Vector3 } from 'three';

const _axis = new Vector3();
const _cross = new Vector3();

/** Unit tangent at point i of a polyline (central differences; wraps if closed). */
function tangentAt(points: Vector3[], i: number, closed: boolean, out: Vector3): Vector3 {
  const n = points.length;
  if (closed) {
    out.subVectors(points[(i + 1) % n], points[(i - 1 + n) % n]);
  } else if (i === 0) {
    out.subVectors(points[1], points[0]);
  } else if (i === n - 1) {
    out.subVectors(points[n - 1], points[n - 2]);
  } else {
    out.subVectors(points[i + 1], points[i - 1]);
  }
  if (out.lengthSq() < 1e-20) out.set(0, 0, 1);
  return out.normalize();
}

/** Rotate `normal` from tangent `a` to tangent `b` (parallel transport step). */
function transport(normal: Vector3, a: Vector3, b: Vector3): void {
  _axis.crossVectors(a, b);
  const sin = _axis.length();
  if (sin > 1e-6) {
    _axis.divideScalar(sin);
    normal.applyAxisAngle(_axis, Math.atan2(sin, a.dot(b)));
  }
  normal.addScaledVector(b, -normal.dot(b)).normalize(); // re-orthogonalize
}

export interface Frames {
  tangents: Vector3[];
  normals: Vector3[];
  binormals: Vector3[];
}

/**
 * Rotation-minimizing frame along a polyline. For a closed curve the residual
 * twist left after going all the way round is distributed evenly over the points,
 * so the frame — and anything phased against it, like a ply helix — meets itself
 * at the seam.
 */
export function transportFrames(points: Vector3[], closed: boolean): Frames {
  const n = points.length;
  const tangents: Vector3[] = [];
  for (let i = 0; i < n; i++) tangents.push(tangentAt(points, i, closed, new Vector3()));

  const normals: Vector3[] = [];
  const normal = new Vector3(1, 0, 0);
  if (Math.abs(tangents[0].x) > 0.9) normal.set(0, 1, 0);
  normal.crossVectors(tangents[0], normal).normalize();
  normals.push(normal.clone());
  for (let i = 1; i < n; i++) {
    transport(normal, tangents[i - 1], tangents[i]);
    normals.push(normal.clone());
  }

  if (closed && n > 1) {
    const pred = normals[n - 1].clone();
    transport(pred, tangents[n - 1], tangents[0]);
    const angle = Math.atan2(
      _cross.crossVectors(pred, normals[0]).dot(tangents[0]),
      pred.dot(normals[0]),
    );
    for (let i = 0; i < n; i++) normals[i].applyAxisAngle(tangents[i], (angle * i) / n);
  }

  const binormals = tangents.map((t, i) => new Vector3().crossVectors(t, normals[i]));
  return { tangents, normals, binormals };
}
