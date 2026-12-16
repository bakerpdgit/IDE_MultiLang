/**
 * Laying out a step's objects beside its frames, so arrows cross as little as can cheaply be had:
 * each object goes in a column by how many references it is from a frame variable, each column is
 * ordered by the average row of whatever points into it (a few barycentre sweeps, then swaps of
 * neighbours while that lowers the counted crossings), and the boxes are stacked down their
 * columns, stepping around any box the viewer has pinned in place by dragging it.
 */
import type { HeapObject, TraceStep, Value } from './format';

/** Where references start: a frame variable (`f` is its row among all frames' variables) or an object. */
type Source = { kind: 'var'; row: number } | { kind: 'obj'; id: number };

export interface Columns {
  /** Object ids per column, in order from the top. */
  cols: number[][];
  /** For each object, what refers to it. */
  from: Map<number, Source[]>;
}

function refsOf(o: HeapObject): number[] {
  const out: number[] = [];
  const add = (v: Value) => {
    if (v.k === 'r') out.push(v.id);
  };
  o.items?.forEach(add);
  o.entries?.forEach(([a, b]) => (add(a), add(b)));
  o.attrs?.forEach(([, b]) => add(b));
  return out;
}

/**
 * The objects reachable from the frames, in columns by how few references they are from a variable
 * (the nearest variable's objects first), ordered to cut crossings. Shortest distance rather than
 * longest chain keeps the diagram narrow: the trace shares its pane with the output, and a chain
 * spread across many columns had to be scrolled sideways, with longer arrows crossing more.
 */
export function columns(step: Pick<TraceStep, 'frames' | 'heap'>): Columns {
  const from = new Map<number, Source[]>();
  const col = new Map<number, number>();
  const cols: number[][] = [];
  const note = (id: number, s: Source) => {
    const list = from.get(id);
    if (list) list.push(s);
    else from.set(id, [s]);
  };
  let frontier: number[] = [];
  let row = 0;
  for (const f of step.frames) {
    for (const [, v] of f.vars) {
      if (v.k === 'r' && step.heap[v.id]) {
        note(v.id, { kind: 'var', row });
        if (!col.has(v.id)) {
          col.set(v.id, 0);
          frontier.push(v.id);
        }
      }
      row++;
    }
  }
  while (frontier.length) {
    const c = col.get(frontier[0]!)!;
    cols[c] = frontier;
    const next: number[] = [];
    for (const id of frontier) {
      for (const r of refsOf(step.heap[id]!)) {
        if (!step.heap[r]) continue;
        note(r, { kind: 'obj', id });
        if (!col.has(r)) {
          col.set(r, c + 1);
          next.push(r);
        }
      }
    }
    frontier = next;
  }
  order(cols, from, col);
  return { cols, from };
}

/** Where a source sits, as a fraction of its column's height, for the barycentre. */
function position(s: Source, rank: Map<number, number>, varRows: number): number {
  return s.kind === 'var' ? (s.row + 0.5) / Math.max(1, varRows) : rank.get(s.id) ?? 0.5;
}

function ranks(cols: number[][]): Map<number, number> {
  const r = new Map<number, number>();
  for (const c of cols) c.forEach((id, i) => r.set(id, (i + 0.5) / c.length));
  return r;
}

function order(cols: number[][], from: Map<number, Source[]>, col: Map<number, number>) {
  let varRows = 0;
  for (const list of from.values()) for (const s of list) if (s.kind === 'var') varRows = Math.max(varRows, s.row + 1);
  // Only sources from earlier columns pull an object (later ones are back references).
  const earlier = (id: number) => (from.get(id) ?? []).filter((s) => s.kind === 'var' || (col.get(s.id) ?? 0) < (col.get(id) ?? 0));
  for (let sweep = 0; sweep < 4; sweep++) {
    const rank = ranks(cols);
    for (const c of cols) {
      const bary = new Map<number, number>();
      for (const id of c) {
        const src = earlier(id);
        bary.set(id, src.length ? src.reduce((a, s) => a + position(s, rank, varRows), 0) / src.length : rank.get(id)!);
      }
      c.sort((a, b) => bary.get(a)! - bary.get(b)!);
    }
  }
  // Swap neighbours while that lowers the crossings between a column and the ones before it.
  for (let pass = 0; pass < 3; pass++) {
    let better = false;
    for (const c of cols) {
      for (let i = 0; i + 1 < c.length; i++) {
        const before = crossings(cols, from, varRows);
        [c[i], c[i + 1]] = [c[i + 1]!, c[i]!];
        if (crossings(cols, from, varRows) < before) better = true;
        else [c[i], c[i + 1]] = [c[i + 1]!, c[i]!];
      }
    }
    if (!better) break;
  }
}

/** How many pairs of arrows between neighbouring columns cross (for ordering, and for tests). */
export function crossings(cols: number[][], from: Map<number, Source[]>, varRows?: number): number {
  if (varRows === undefined) {
    varRows = 0;
    for (const list of from.values()) for (const s of list) if (s.kind === 'var') varRows = Math.max(varRows, s.row + 1);
  }
  const rank = ranks(cols);
  const colOf = new Map<number, number>();
  cols.forEach((c, i) => c.forEach((id) => colOf.set(id, i)));
  // Edges grouped by the gap they span: [source position, target position].
  const gaps = new Map<number, [number, number][]>();
  for (const [id, list] of from) {
    const c = colOf.get(id);
    if (c === undefined) continue;
    for (const s of list) {
      const sc = s.kind === 'var' ? -1 : colOf.get(s.id)!;
      if (sc !== c - 1) continue;
      const g = gaps.get(c) ?? [];
      g.push([position(s, rank, varRows), rank.get(id)!]);
      gaps.set(c, g);
    }
  }
  let n = 0;
  for (const edges of gaps.values()) {
    for (let i = 0; i < edges.length; i++) {
      for (let j = i + 1; j < edges.length; j++) {
        const [a1, b1] = edges[i]!;
        const [a2, b2] = edges[j]!;
        if ((a1 - a2) * (b1 - b2) < 0) n++;
      }
    }
  }
  return n;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Places every object: pinned ones where they were put, the rest down their columns (a column as
 * wide as its widest box), each pushed below anything it would overlap.
 */
export function place(cols: number[][], size: (id: number) => { w: number; h: number }, pins: ReadonlyMap<number, { x: number; y: number }>, gapX = 36, gapY = 12): Map<number, Box> {
  const out = new Map<number, Box>();
  const placed: Box[] = [];
  for (const c of cols) {
    for (const id of c) {
      const p = pins.get(id);
      if (!p) continue;
      const b = { ...p, ...size(id) };
      out.set(id, b);
      placed.push(b);
    }
  }
  let x = 0;
  for (const c of cols) {
    let width = 0;
    let y = 0;
    for (const id of c) {
      if (pins.has(id)) continue;
      const { w, h } = size(id);
      width = Math.max(width, w);
      const b = { x, y, w, h };
      for (let moved = true; moved; ) {
        moved = false;
        for (const o of placed) {
          if (b.x < o.x + o.w + 4 && o.x < b.x + b.w + 4 && b.y < o.y + o.h + 4 && o.y < b.y + b.h + 4) {
            b.y = o.y + o.h + gapY;
            moved = true;
          }
        }
      }
      out.set(id, b);
      placed.push(b);
      y = b.y + h + gapY;
    }
    x += width + gapX;
  }
  return out;
}
