/**
 * Line-level diff for the Markdown review view. Pure Myers implementation;
 * the output groups adjacent edits into hunks the reviewer accepts or rejects.
 */

export type LineHunk = {
  /** Zero-based line index in the old text where this hunk starts. */
  oldStart: number;
  oldLines: string[];
  newLines: string[];
};

type EditOp = { op: 'keep' | 'insert' | 'delete'; aIdx: number; bIdx: number };

function myersDiff(a: string[], b: string[]): EditOp[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max === 0) return [];
  if (n === 0) return b.map((_, index) => ({ op: 'insert' as const, aIdx: 0, bIdx: index }));
  if (m === 0) return a.map((_, index) => ({ op: 'delete' as const, aIdx: index, bIdx: 0 }));

  const v: number[] = new Array(2 * max + 1).fill(0);
  const trace: number[][] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const ki = k + max;
      let x: number;
      if (k === -d || (k !== d && v[ki - 1]! < v[ki + 1]!)) {
        x = v[ki + 1]!;
      } else {
        x = v[ki - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[ki] = x;
      if (x >= n && y >= m) break outer;
    }
  }

  const ops: EditOp[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const vd = trace[d]!;
    const k = x - y;
    const ki = k + max;
    const insertStep = k === -d || (k !== d && vd[ki - 1]! < vd[ki + 1]!);
    const prevK = insertStep ? k + 1 : k - 1;
    const prevX = vd[prevK + max]!;
    const prevY = prevX - prevK;
    const snakeX = insertStep ? prevX : prevX + 1;
    const snakeY = insertStep ? prevY + 1 : prevY;
    while (x > snakeX && y > snakeY) {
      ops.push({ op: 'keep', aIdx: x - 1, bIdx: y - 1 });
      x--;
      y--;
    }
    if (insertStep) {
      ops.push({ op: 'insert', aIdx: x, bIdx: y - 1 });
      y--;
    } else {
      ops.push({ op: 'delete', aIdx: x - 1, bIdx: y });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ op: 'keep', aIdx: x - 1, bIdx: y - 1 });
    x--;
    y--;
  }
  ops.reverse();
  return ops;
}

export function diffLineHunks(oldText: string, newText: string): LineHunk[] {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const ops = myersDiff(oldLines, newLines);
  const hunks: LineHunk[] = [];
  let current: LineHunk | null = null;
  for (const op of ops) {
    if (op.op === 'keep') {
      if (current) {
        hunks.push(current);
        current = null;
      }
      continue;
    }
    if (!current) {
      current = { oldStart: op.aIdx, oldLines: [], newLines: [] };
    }
    if (op.op === 'delete') current.oldLines.push(oldLines[op.aIdx]!);
    else current.newLines.push(newLines[op.bIdx]!);
  }
  if (current) hunks.push(current);
  return hunks;
}

export function hunkOldText(hunk: LineHunk): string {
  return hunk.oldLines.join('\n');
}

export function hunkNewText(hunk: LineHunk): string {
  return hunk.newLines.join('\n');
}

/** Line index where this hunk sits after earlier accepted hunks shifted it. */
export function hunkCurrentStart(hunk: LineHunk, accepted: readonly LineHunk[]): number {
  const delta = accepted
    .filter((entry) => entry.oldStart < hunk.oldStart)
    .reduce((sum, entry) => sum + entry.newLines.length - entry.oldLines.length, 0);
  return hunk.oldStart + delta;
}
