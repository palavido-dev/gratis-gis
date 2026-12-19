// SPDX-License-Identifier: AGPL-3.0-or-later
// A small uniform grid for "what is near this point" questions. Plenty fast
// for networks of a few hundred thousand pipes and keeps the package free of
// dependencies.

export class Grid {
  private readonly cells = new Map<string, number[]>();

  constructor(private readonly cell: number) {}

  private key(cx: number, cy: number): string {
    return `${cx},${cy}`;
  }

  /** Register `id` in every cell its bounding box touches. */
  addBox(id: number, minX: number, minY: number, maxX: number, maxY: number): void {
    const x0 = Math.floor(minX / this.cell);
    const x1 = Math.floor(maxX / this.cell);
    const y0 = Math.floor(minY / this.cell);
    const y1 = Math.floor(maxY / this.cell);
    for (let cx = x0; cx <= x1; cx += 1) {
      for (let cy = y0; cy <= y1; cy += 1) {
        const k = this.key(cx, cy);
        const list = this.cells.get(k);
        if (list) list.push(id);
        else this.cells.set(k, [id]);
      }
    }
  }

  addPoint(id: number, x: number, y: number): void {
    this.addBox(id, x, y, x, y);
  }

  /** Ids registered in any cell within `radius` of (x, y). May include ids that are farther than `radius`. */
  near(x: number, y: number, radius: number): number[] {
    const x0 = Math.floor((x - radius) / this.cell);
    const x1 = Math.floor((x + radius) / this.cell);
    const y0 = Math.floor((y - radius) / this.cell);
    const y1 = Math.floor((y + radius) / this.cell);
    const seen = new Set<number>();
    for (let cx = x0; cx <= x1; cx += 1) {
      for (let cy = y0; cy <= y1; cy += 1) {
        const list = this.cells.get(this.key(cx, cy));
        if (list) for (const id of list) seen.add(id);
      }
    }
    return [...seen];
  }
}

export class UnionFind {
  private readonly parent: Int32Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i += 1) this.parent[i] = i;
  }

  find(x: number): number {
    let root = x;
    while ((this.parent[root] as number) !== root) root = this.parent[root] as number;
    let cur = x;
    while ((this.parent[cur] as number) !== root) {
      const next = this.parent[cur] as number;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[ra] = rb;
  }
}
