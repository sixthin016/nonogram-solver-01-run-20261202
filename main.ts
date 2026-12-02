// Nonogram solver: exact DP line solving, dirty-line propagation, probing and
// line branching, depth-first. Fully deterministic: no clock, no randomness, no
// network. The search is bounded by a count of line solves, never by time, so
// two runs on the same set write byte-identical answers.
//
// A cell is 0 unknown, 1 filled, 2 empty. The grid is row-major.
//
// Usage (harness program/v1): node main.ts reads /input/<id>/puzzle.txt for
// every instance id and writes /output/<id>/solution.txt. Locally the kit
// starter's convention applies: MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budget, in line solves. One puzzle may spend at most this many; the
// whole set at most GLOBAL_BUDGET. A harder final set still finishes inside
// the 60 s wall because the count, not the clock, cuts the search off.
const PER_PUZZLE_BUDGET = 100000;
const GLOBAL_BUDGET = 380000;
// A line is only branched over when it has at most this many placements.
const BRANCH_CAP = 24;

let work = 0;
let workLimit = 0;

type Status = 'solved' | 'stuck' | 'contradiction' | 'budget';

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n').filter((l) => l.length > 0);
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (s: string): number[] => (s === '0' ? [] : s.split(' ').map(Number));
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let y = 0; y < height!; y++) rows.push(clue(lines[1 + y]!));
  for (let x = 0; x < width!; x++) cols.push(clue(lines[1 + height! + x]!));
  return { width: width!, height: height!, rows, cols };
}

/**
 * One line solved exactly. `line` holds the line's known cells, `clue` its
 * block lengths. Writes the cells every consistent placement agrees on into
 * `out` (cells already known keep their value) and answers true, or false
 * when no placement fits the known cells at all.
 *
 * Forward table fwd[j][i]: blocks 0..j-1 fit inside [0, i). Backward table
 * bwd[j][i]: blocks j..k-1 fit inside [i, L). Both tables are built fresh
 * inside this call, from this line's own length, so nothing stale from
 * another line can leak in.
 */
function solveLine(line: Int8Array, clue: number[], out: Int8Array): boolean {
  const L = line.length;
  const k = clue.length;
  const filledBefore = new Int32Array(L + 1);
  const emptyBefore = new Int32Array(L + 1);
  for (let i = 0; i < L; i++) {
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
  }
  const noFilled = (a: number, b: number): boolean => filledBefore[b] - filledBefore[a] === 0;
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b] - emptyBefore[a] === 0;

  const W1 = L + 1;
  const fwd = new Uint8Array((k + 1) * W1);
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let ok = false;
      if (fwd[base + i - 1] === 1 && line[i - 1] !== FILLED) ok = true;
      const s = i - len;
      if (!ok && s >= 0 && noEmpty(s, i)) {
        if (j === 1) ok = fwd[s] === 1;
        else if (s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1) ok = true;
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;

  const W2 = L + 1;
  const bwd = new Uint8Array((k + 1) * W2);
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = false;
      if (line[i] !== FILLED && bwd[base + i + 1] === 1) ok = true;
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        if (j === k - 1) ok = bwd[k * W2 + e] === 1;
        else if (e < L && line[e] !== FILLED && bwd[next + e + 1] === 1) ok = true;
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }

  // A cell may be empty when some split of the blocks leaves it out.
  const canEmpty = new Uint8Array(L);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // A cell may be filled when some block's placement covers it. Mark every
  // covered cell with a difference array over the block's span.
  const fillMark = new Int32Array(L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      let left: boolean;
      if (j === 0) left = fwd[s] === 1;
      else left = s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      let right: boolean;
      if (j === k - 1) right = bwd[k * W2 + e] === 1;
      else right = e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const canFill = run > 0;
    const canEmp = canEmpty[c] === 1;
    if (!canFill && !canEmp) return false;
    out[c] = canFill && canEmp ? UNKNOWN : canFill ? FILLED : EMPTY;
  }
  return true;
}

/** Whether a fully known line matches its clue exactly. */
function lineMatches(line: Int8Array, clue: number[]): boolean {
  let run = 0;
  let idx = 0;
  for (let c = 0; c < line.length; c++) {
    if (line[c] === FILLED) {
      run++;
    } else if (run > 0) {
      if (idx >= clue.length || clue[idx] !== run) return false;
      idx++;
      run = 0;
    }
  }
  if (run > 0) {
    if (idx >= clue.length || clue[idx] !== run) return false;
    idx++;
  }
  return idx === clue.length;
}

function verify(puzzle: Puzzle, grid: Int8Array): boolean {
  const { width: W, height: H } = puzzle;
  const buf = new Int8Array(Math.max(W, H));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) buf[x] = grid[y * W + x];
    if (!lineMatches(buf.subarray(0, W), puzzle.rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + x];
    if (!lineMatches(buf.subarray(0, H), puzzle.cols[x])) return false;
  }
  return true;
}

/**
 * Line solving to a fixed point. `dirtyRows` / `dirtyCols` mark the lines
 * that may have changed; solved lines mark their crossing lines dirty. The
 * queue holds each dirty line at most once. Lines with no unknown cell are
 * skipped (they were consistent when their last cell was set); a grid with
 * no unknown cell left is checked by verify() instead.
 */
function propagate(
  puzzle: Puzzle,
  grid: Int8Array,
  dirtyRows: Uint8Array,
  dirtyCols: Uint8Array,
): Status {
  const { width: W, height: H } = puzzle;
  const rowBuf = new Int8Array(W);
  const rowOut = new Int8Array(W);
  const colBuf = new Int8Array(H);
  const colOut = new Int8Array(H);
  const queue: number[] = [];
  const inQueue = new Uint8Array(H + W);
  const push = (id: number): void => {
    if (inQueue[id] === 0) {
      inQueue[id] = 1;
      queue.push(id);
    }
  };
  for (let y = 0; y < H; y++) if (dirtyRows[y] === 1) push(y);
  for (let x = 0; x < W; x++) if (dirtyCols[x] === 1) push(H + x);
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]!;
    inQueue[id] = 0;
    if (id < H) {
      const y = id;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++work > workLimit) return 'budget';
      if (!solveLine(rowBuf, puzzle.rows[y], rowOut)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          push(H + x);
        }
      }
    } else {
      const x = id - H;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++work > workLimit) return 'budget';
      if (!solveLine(colBuf, puzzle.cols[x], colOut)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          push(y);
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

function allDirty(puzzle: Puzzle): [Uint8Array, Uint8Array] {
  return [new Uint8Array(puzzle.height).fill(1), new Uint8Array(puzzle.width).fill(1)];
}

/** One trial: the grid with `cell` set to `value`, propagated from that cell's own row and column only. */
function trial(
  puzzle: Puzzle,
  grid: Int8Array,
  cell: number,
  value: number,
): { status: Status; grid: Int8Array } {
  const g = grid.slice();
  g[cell] = value;
  const dr = new Uint8Array(puzzle.height);
  const dc = new Uint8Array(puzzle.width);
  dr[(cell / puzzle.width) | 0] = 1;
  dc[cell % puzzle.width] = 1;
  return { status: propagate(puzzle, g, dr, dc), grid: g };
}

/**
 * Probing: after propagation stalls, try every unknown cell filled and
 * empty. A value that contradicts is ruled out, so the other value is set
 * (with everything its propagation settled); cells both trials agree on are
 * set too. Repeats until a full pass over the grid moves nothing.
 */
function probe(puzzle: Puzzle, grid: Int8Array): Status {
  const [dr0, dc0] = allDirty(puzzle);
  let status = propagate(puzzle, grid, dr0, dc0);
  if (status !== 'stuck') return status;
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (work > workLimit) return 'budget';
      const a = trial(puzzle, grid, cell, FILLED);
      if (a.status === 'solved') {
        grid.set(a.grid);
        return 'solved';
      }
      if (a.status === 'budget') return 'budget';
      const b = trial(puzzle, grid, cell, EMPTY);
      if (b.status === 'solved') {
        grid.set(b.grid);
        return 'solved';
      }
      if (b.status === 'budget') return 'budget';
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      let changed = false;
      if (a.status === 'contradiction') {
        grid.set(b.grid);
        changed = true;
      } else if (b.status === 'contradiction') {
        grid.set(a.grid);
        changed = true;
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i];
            changed = true;
          }
        }
        if (changed) {
          const [dr, dc] = allDirty(puzzle);
          status = propagate(puzzle, grid, dr, dc);
          if (status !== 'stuck') return status;
        }
      }
      if (changed) moved = true;
    }
  }
  return 'stuck';
}

/**
 * Every placement of one line's blocks that fits its known cells, as grids
 * of 0 empty / 1 filled over the line's own length. Answers null when there
 * are more than `cap` of them (the caller only branches over short lists).
 */
function enumeratePlacements(line: Int8Array, clue: number[], cap: number): Int8Array[] | null {
  const L = line.length;
  const k = clue.length;
  const placements: Int8Array[] = [];
  const cur = new Int8Array(L);
  const rec = (j: number, pos: number): boolean => {
    if (placements.length > cap) return false;
    if (j === k) {
      for (let i = pos; i < L; i++) if (line[i] === FILLED) return true;
      for (let i = 0; i < L; i++) {
        if (line[i] === FILLED && cur[i] !== FILLED) return true;
        if (line[i] === EMPTY && cur[i] === FILLED) return true;
      }
      placements.push(cur.slice());
      return true;
    }
    const len = clue[j];
    let rest = 0;
    for (let t = j + 1; t < k; t++) rest += clue[t] + 1;
    const last = L - len - rest;
    for (let s = pos; s <= last; s++) {
      let blocked = false;
      for (let i = pos; i < s; i++) {
        if (line[i] === FILLED) {
          blocked = true;
          break;
        }
      }
      if (blocked) break;
      if (s > 0 && line[s - 1] === FILLED) continue;
      let bad = false;
      for (let i = s; i < s + len; i++) {
        if (line[i] === EMPTY) {
          bad = true;
          break;
        }
      }
      if (bad) continue;
      if (j < k - 1 && s + len < L && line[s + len] === FILLED) continue;
      for (let i = s; i < s + len; i++) cur[i] = FILLED;
      const ok = rec(j + 1, s + len + 1);
      for (let i = s; i < s + len; i++) cur[i] = 0;
      if (!ok) return false;
      if (placements.length > cap) return false;
    }
    return true;
  };
  rec(0, 0);
  if (placements.length > cap) return null;
  return placements;
}

interface LineBranch {
  isRow: boolean;
  index: number;
  placements: Int8Array[];
}

/** The line with the fewest consistent placements greater than one. */
function bestLineBranch(puzzle: Puzzle, grid: Int8Array): LineBranch | null {
  const { width: W, height: H } = puzzle;
  let best: LineBranch | null = null;
  let bestCount = Infinity;
  const lineBuf = new Int8Array(Math.max(W, H));
  const consider = (isRow: boolean, index: number, len: number): void => {
    let unknown = 0;
    for (let c = 0; c < len; c++) {
      lineBuf[c] = isRow ? grid[index * W + c] : grid[c * W + index];
      if (lineBuf[c] === UNKNOWN) unknown++;
    }
    if (unknown === 0) return;
    const placements = enumeratePlacements(
      lineBuf.subarray(0, len),
      isRow ? puzzle.rows[index] : puzzle.cols[index],
      BRANCH_CAP,
    );
    if (placements === null) return;
    if (placements.length > 1 && placements.length < bestCount) {
      bestCount = placements.length;
      best = { isRow, index, placements };
    }
  };
  for (let y = 0; y < H; y++) consider(true, y, W);
  for (let x = 0; x < W; x++) consider(false, x, H);
  return best;
}

/** The first unknown cell of the line with the fewest unknown cells. */
function branchCell(puzzle: Puzzle, grid: Int8Array): number {
  const { width: W, height: H } = puzzle;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

let solution: Int8Array | null = null;

/** Depth-first search: probe at every node, then branch over a line's placements, else over one cell. */
function dfs(puzzle: Puzzle, grid: Int8Array): Status {
  if (solution !== null) return 'solved';
  const status = probe(puzzle, grid);
  if (status !== 'stuck') {
    if (status === 'solved') solution = grid.slice();
    return status;
  }
  const branch = bestLineBranch(puzzle, grid);
  if (branch !== null) {
    const { width: W } = puzzle;
    for (const placement of branch.placements) {
      const g = grid.slice();
      if (branch.isRow) {
        for (let x = 0; x < W; x++) g[branch.index * W + x] = placement[x] === FILLED ? FILLED : EMPTY;
      } else {
        for (let y = 0; y < puzzle.height; y++) g[y * W + branch.index] = placement[y] === FILLED ? FILLED : EMPTY;
      }
      const r = dfs(puzzle, g);
      if (r === 'solved' || r === 'budget') return r;
    }
    return 'contradiction';
  }
  const cell = branchCell(puzzle, grid);
  if (cell < 0) return 'contradiction';
  for (const v of [FILLED, EMPTY]) {
    const g = grid.slice();
    g[cell] = v;
    const r = dfs(puzzle, g);
    if (r === 'solved' || r === 'budget') return r;
  }
  return 'contradiction';
}

function solvePuzzle(puzzle: Puzzle): Int8Array {
  workLimit = Math.min(work + PER_PUZZLE_BUDGET, GLOBAL_BUDGET);
  const grid = new Int8Array(puzzle.width * puzzle.height);
  solution = null;
  dfs(puzzle, grid);
  if (solution !== null) return solution;
  return grid;
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8'));
  const grid = solvePuzzle(puzzle);
  const rows: string[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    let line = '';
    for (let x = 0; x < puzzle.width; x++) {
      line += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    rows.push(line);
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), rows.join('\n') + '\n');
}
