// A fast drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own patch
// of input { old, new }, two texts, as one JSON string, exactly as makefun-diff
// 1.0.0 returns it. Written from the task rule alone, no vendor code is used.
//
// The rule, in short: lines are cut after every "\n" (a last line without one is
// a line too); the common prefix is kept, then the common suffix of what is
// left; between them Myers's greedy search keeps, on each diagonal, the path
// reaching furthest into the old text, a deletion winning over an insertion
// when both reach the same point, never moving past either text's end, and
// follows every run of equal lines as far as it goes; the first path to reach
// both ends is the script. The patch is headed "makefun-diff/1 old=N new=M
// hunks=H deleted=D inserted=I", each hunk headed "@ os ol ns nl" and showing
// up to 3 kept lines around each change run, runs at most 6 kept lines apart
// sharing a hunk, deletions before insertions, a line without a trailing
// newline written with one and followed by "%". Identical texts are the
// header line alone.
//
// Speed comes from two choices in the search itself. First, the lines of the
// middle part are interned once into small integer ids, so the search's inner
// loop compares integers instead of strings. Second, instead of one heap
// object per path step, the search keeps the furthest x reached on each
// diagonal in flat Int32Array storage (one row per edit distance, kept as a
// trace), and the script is rebuilt by walking that trace backwards.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(last + 1);
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') {
    lines[last] = parts[last];
    return lines;
  }
  lines.length = last;
  return lines;
}

/**
 * The merged edit runs of a[a0 .. a0+N) into b[b0 .. b0+M), as [kind, count]
 * pairs in order, kind one of KEEP, DELETE, INSERT. This is Myers's greedy
 * search with the makefun-diff rule: on each diagonal the furthest-reaching
 * path, deletion over insertion on a tie, no move past either text's end.
 * The search runs on integer ids, one per distinct line, so its inner loop
 * is integer compares; the trace it leaves behind is walked backwards to
 * rebuild the script.
 */
function myersRuns(a, b, a0, b0, N, M) {
  // Intern the middle lines: one id per distinct line string.
  const ids = new Map();
  let nextId = 0;
  const A = new Int32Array(N);
  const B = new Int32Array(M);
  for (let i = 0; i < N; i++) {
    const s = a[a0 + i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    A[i] = id;
  }
  for (let i = 0; i < M; i++) {
    const s = b[b0 + i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    B[i] = id;
  }

  // The trace: one flat Int32Array holding, for each edit distance d, the
  // furthest x (old lines consumed) reached on every diagonal k = -d..d.
  // offs[d] is where row d starts; row d holds d + 1 entries, index j for
  // k = 2j - d, value -1 where no path reaches that diagonal. Row d - 1 is
  // read as rem = row[j - 1] (deletion source, diagonal k - 1) and
  // add = row[j] (insertion source, diagonal k + 1).
  let cap = 1 << 23;
  let trace = new Int32Array(cap);
  let offs = new Int32Array(8192);
  let used = 0;

  // d = 0: the snake from the start.
  let x = 0;
  while (x < N && x < M && A[x] === B[x]) x++;
  offs[0] = 0;
  trace[0] = x;
  used = 1;

  let D = 0;
  let winK = 0;
  if (x < N || x < M) {
    let done = false;
    for (let d = 1; d <= N + M && !done; d++) {
      if (d >= offs.length) {
        const grown = new Int32Array(offs.length * 2);
        grown.set(offs);
        offs = grown;
      }
      const need = d + 1;
      if (used + need > cap) {
        let next = cap;
        while (next < used + need) next *= 2;
        const grown = new Int32Array(next);
        grown.set(trace.subarray(0, used));
        trace = grown;
        cap = next;
      }
      const base = used;
      offs[d] = base;
      used += need;
      const prev = offs[d - 1];
      for (let j = 0; j <= d; j++) {
        const k = 2 * j - d;
        const rem = j > 0 ? trace[prev + j - 1] : -1;
        const add = j < d ? trace[prev + j] : -1;
        const canRem = rem >= 0 && rem < N;
        const canAdd = add >= 0 && add - (k + 1) < M;
        if (!canRem && !canAdd) {
          trace[base + j] = -1;
          continue;
        }
        let xx = canRem && (!canAdd || rem + 1 >= add) ? rem + 1 : add;
        let y = xx - k;
        while (xx < N && y < M && A[xx] === B[y]) {
          xx++;
          y++;
        }
        trace[base + j] = xx;
        if (xx >= N && y >= M) {
          D = d;
          winK = k;
          done = true;
          break;
        }
      }
    }
    if (!done) throw new Error('makefun-diff: the search ended without reaching both ends');
  }

  // Walk the trace backwards from the winning (D, winK): each step gives one
  // edit and the snake of kept lines before it, in reverse order.
  const rev = [];
  x = trace[offs[D] + (winK + D) / 2];
  let y = x - winK;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const j = (k + d) / 2;
    const prev = offs[d - 1];
    const rem = j > 0 ? trace[prev + j - 1] : -1;
    const add = j < d ? trace[prev + j] : -1;
    const canRem = rem >= 0 && rem < N;
    const canAdd = add >= 0 && add - (k + 1) < M;
    const del = canRem && (!canAdd || rem + 1 >= add);
    const qx = del ? rem + 1 : add;
    const qy = qx - k;
    const snake = x - qx;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([del ? DELETE : INSERT, 1]);
    x = del ? rem : add;
    y = x - (del ? k - 1 : k + 1);
  }
  if (x > 0) rev.push([KEEP, x]);
  rev.reverse();

  // Merge neighbouring runs of one kind, as the forward search does.
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new (the header). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...myersRuns(a, b, prefix, prefix, n - prefix - suffix, m - prefix - suffix));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DELETE) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
