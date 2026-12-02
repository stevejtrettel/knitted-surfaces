/**
 * Uniform spatial hash over particles, for finding which yarn samples are close
 * enough to touch.
 *
 * A counting-sort layout (count per bucket → prefix sum → fill) rather than a
 * `Map` of arrays: with a hundred thousand samples rebuilt several times per
 * solve, the allocation traffic of the obvious implementation dominates
 * everything else. Two typed arrays, no garbage.
 *
 * Hash collisions are harmless — they only ever add candidates, which the caller
 * rejects on the real distance test.
 */

export class SpatialHash {
  private readonly cellSize: number;
  private readonly tableSize: number;
  private readonly starts: Int32Array;
  private readonly items: Int32Array;

  constructor(positions: Float64Array, count: number, cellSize: number) {
    this.cellSize = Math.max(1e-9, cellSize);
    this.tableSize = nextPowerOfTwo(Math.max(16, count * 2));
    this.starts = new Int32Array(this.tableSize + 1);
    this.items = new Int32Array(count);

    for (let i = 0; i < count; i++) this.starts[this.bucketOf(positions, i)]++;

    let running = 0;
    for (let b = 0; b < this.tableSize; b++) {
      const n = this.starts[b];
      this.starts[b] = running;
      running += n;
    }
    this.starts[this.tableSize] = running;

    const cursor = this.starts.slice(0, this.tableSize);
    for (let i = 0; i < count; i++) this.items[cursor[this.bucketOf(positions, i)]++] = i;
  }

  private hash(ix: number, iy: number, iz: number): number {
    return ((ix * 92837111) ^ (iy * 689287499) ^ (iz * 283923481)) & (this.tableSize - 1);
  }

  private bucketOf(positions: Float64Array, i: number): number {
    return this.hash(
      Math.floor(positions[i * 3] / this.cellSize),
      Math.floor(positions[i * 3 + 1] / this.cellSize),
      Math.floor(positions[i * 3 + 2] / this.cellSize),
    );
  }

  /**
   * Collect every particle in the 27 cells around a point into `out`, returning
   * how many. Candidates may repeat across hash collisions and may be far away;
   * the caller filters on the real distance.
   *
   * Fills a caller-owned buffer rather than taking a visitor callback: this runs
   * once per particle per contact rebuild — a million-odd invocations on a real
   * fabric — and the closure call was costing more than the work inside it.
   */
  query(x: number, y: number, z: number, out: Int32Array): number {
    const cx = Math.floor(x / this.cellSize);
    const cy = Math.floor(y / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    let n = 0;
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iy = cy - 1; iy <= cy + 1; iy++) {
        for (let iz = cz - 1; iz <= cz + 1; iz++) {
          const bucket = this.hash(ix, iy, iz);
          const end = this.starts[bucket + 1];
          for (let k = this.starts[bucket]; k < end; k++) {
            if (n >= out.length) return n; // buffer full; caller sizes generously
            out[n++] = this.items[k];
          }
        }
      }
    }
    return n;
  }
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}
