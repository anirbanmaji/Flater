/*
 * Flater — flat-colour segmentation engine.
 *
 * Self-contained on purpose: the app builds a Web Worker from this function's
 * source text, and the same code can be loaded in Node for testing. Do not
 * reference anything outside FlatEngine from inside it.
 *
 * Pipeline (see segment()):
 *   1. Threshold the ink to pure black / white.
 *   2. Optionally drop thin lines (hatching, texture) from the "structural" ink.
 *   3. Add the user's gap lines (barriers) to the structural ink.
 *   4. Seeds: white areas farther than `gapRadius` from any ink (this closes
 *      gaps up to ~2*gapRadius wide), large solid-black blobs, user seed points.
 *   5. Grow seeds through white paper, deepest pixels first (watershed on the
 *      distance to ink) so two seeds meet at the narrowest point of a gap.
 *   6. Grow everything into the ink (and leftover pockets) ring by ring, so
 *      region borders fall in the middle of ink lines.
 *   7. Clean up: one connected piece per region, merge regions split across
 *      open paper, merge regions smaller than `minRegion`.
 *   8. Give every region a unique colour, distinct from its neighbours.
 */
function FlatEngine() {
  'use strict';
  var INF = 1e20;

  /* ------------------------------------------------------------------ */
  /* Exact squared Euclidean distance transform (Felzenszwalb–Huttenlocher) */
  /* ------------------------------------------------------------------ */
  function dt1d(f, n, d, v, z) {
    var k = 0, q, s;
    v[0] = 0; z[0] = -INF; z[1] = INF;
    for (q = 1; q < n; q++) {
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      var dq = q - v[k];
      d[q] = dq * dq + f[v[k]];
    }
  }

  function edt(f, w, h) {
    var n = Math.max(w, h);
    var g = new Float64Array(n), d = new Float64Array(n);
    var v = new Int32Array(n), z = new Float64Array(n + 1);
    var x, y, off;
    for (x = 0; x < w; x++) {
      for (y = 0; y < h; y++) g[y] = f[y * w + x];
      dt1d(g, h, d, v, z);
      for (y = 0; y < h; y++) f[y * w + x] = d[y];
    }
    for (y = 0; y < h; y++) {
      off = y * w;
      for (x = 0; x < w; x++) g[x] = f[off + x];
      dt1d(g, w, d, v, z);
      for (x = 0; x < w; x++) f[off + x] = d[x];
    }
  }

  /** Squared distance from every pixel to the nearest pixel where mask[i] === val. */
  function sqDistTo(mask, w, h, val) {
    var N = w * h, f = new Float32Array(N);
    for (var i = 0; i < N; i++) f[i] = mask[i] === val ? 0 : INF;
    edt(f, w, h);
    return f;
  }

  /* ------------------------------------------------------------------ */
  /* Connected components (4-connected) of mask==1, written into `out`   */
  /* where out is still 0. Returns sizes; component ids start at first.  */
  /* ------------------------------------------------------------------ */
  function components(mask, w, h, out, first, stack) {
    var N = w * h, sizes = [], id = first;
    for (var s = 0; s < N; s++) {
      if (!mask[s] || out[s]) continue;
      var sp = 0, size = 0;
      stack[sp++] = s; out[s] = id;
      while (sp) {
        var i = stack[--sp], x = i % w, j;
        size++;
        j = i - 1; if (x > 0 && mask[j] && !out[j]) { out[j] = id; stack[sp++] = j; }
        j = i + 1; if (x < w - 1 && mask[j] && !out[j]) { out[j] = id; stack[sp++] = j; }
        j = i - w; if (j >= 0 && mask[j] && !out[j]) { out[j] = id; stack[sp++] = j; }
        j = i + w; if (j < N && mask[j] && !out[j]) { out[j] = id; stack[sp++] = j; }
      }
      sizes.push(size);
      id++;
    }
    return sizes;
  }

  /* ------------------------------------------------------------------ */
  /* Make every label a single 4-connected piece. Stray pieces join the  */
  /* neighbouring region they share the most border with.               */
  /* ------------------------------------------------------------------ */
  function enforceConnectivity(labels, w, h, maxLabel) {
    var N = w * h, comp = new Int32Array(N), stack = new Int32Array(N);
    for (var round = 0; round < 8; round++) {
      comp.fill(0);
      var compLab = [0], compSize = [0], nc = 0, s, i, j, x;
      for (s = 0; s < N; s++) {
        if (comp[s]) continue;
        var L = labels[s], sp = 0, size = 0;
        nc++; comp[s] = nc; stack[sp++] = s;
        while (sp) {
          i = stack[--sp]; x = i % w; size++;
          j = i - 1; if (x > 0 && !comp[j] && labels[j] === L) { comp[j] = nc; stack[sp++] = j; }
          j = i + 1; if (x < w - 1 && !comp[j] && labels[j] === L) { comp[j] = nc; stack[sp++] = j; }
          j = i - w; if (j >= 0 && !comp[j] && labels[j] === L) { comp[j] = nc; stack[sp++] = j; }
          j = i + w; if (j < N && !comp[j] && labels[j] === L) { comp[j] = nc; stack[sp++] = j; }
        }
        compLab.push(L); compSize.push(size);
      }
      var best = new Int32Array(maxLabel + 1), c;
      for (c = 1; c <= nc; c++) {
        var lb = compLab[c];
        if (!best[lb] || compSize[c] > compSize[best[lb]]) best[lb] = c;
      }
      var isFrag = new Uint8Array(nc + 1), nfrag = 0;
      for (c = 1; c <= nc; c++) if (best[compLab[c]] !== c) { isFrag[c] = 1; nfrag++; }
      if (!nfrag) return maxLabel;

      var newLab = new Int32Array(nc + 1);
      if (round === 7) {
        // Give up merging: every leftover piece becomes its own region.
        for (c = 1; c <= nc; c++) if (isFrag[c]) newLab[c] = ++maxLabel;
      } else {
        var votes = new Map();
        var vote = function (a, b) {
          var m = votes.get(a);
          if (!m) { m = new Map(); votes.set(a, m); }
          var key = compLab[b];
          m.set(key, (m.get(key) || 0) + (isFrag[b] ? 1 : 1000));
        };
        for (i = 0; i < N; i++) {
          var ci = comp[i];
          if ((i % w) < w - 1) {
            var cj = comp[i + 1];
            if (ci !== cj) { if (isFrag[ci]) vote(ci, cj); if (isFrag[cj]) vote(cj, ci); }
          }
          if (i + w < N) {
            var ck = comp[i + w];
            if (ci !== ck) { if (isFrag[ci]) vote(ci, ck); if (isFrag[ck]) vote(ck, ci); }
          }
        }
        votes.forEach(function (m, a) {
          var bestL = 0, bestV = -1;
          m.forEach(function (v, k) { if (v > bestV) { bestV = v; bestL = k; } });
          newLab[a] = bestL;
        });
      }
      for (i = 0; i < N; i++) { c = comp[i]; if (isFrag[c] && newLab[c]) labels[i] = newLab[c]; }
    }
    return maxLabel;
  }

  /* ------------------------------------------------------------------ */
  /* Region adjacency graph. Edge = [border pixel pairs, pairs on paper]. */
  /* ------------------------------------------------------------------ */
  function buildGraph(labels, w, h, maxLabel, seg) {
    var N = w * h, area = new Float64Array(maxLabel + 1), nbr = new Array(maxLabel + 1);
    for (var l = 0; l <= maxLabel; l++) nbr[l] = new Map();
    function add(a, b, white) {
      var e = nbr[a].get(b);
      if (!e) { e = [0, 0]; nbr[a].set(b, e); nbr[b].set(a, e); }
      e[0]++; if (white) e[1]++;
    }
    for (var i = 0; i < N; i++) {
      var a = labels[i], b;
      area[a]++;
      if ((i % w) < w - 1) { b = labels[i + 1]; if (a !== b) add(a, b, seg && !seg[i] && !seg[i + 1]); }
      if (i + w < N) { b = labels[i + w]; if (a !== b) add(a, b, seg && !seg[i] && !seg[i + w]); }
    }
    return { area: area, nbr: nbr };
  }

  /* ------------------------------------------------------------------ */
  /* Merge passes + compaction. Returns { labels, K, area } with labels  */
  /* 1..K sorted by area (largest first).                                */
  /* ------------------------------------------------------------------ */
  function mergeAndCompact(labels, w, h, maxLabel, seg, opts) {
    var N = w * h, g = buildGraph(labels, w, h, maxLabel, seg), area = g.area, nbr = g.nbr;
    var parent = new Int32Array(maxLabel + 1), l;
    for (l = 0; l <= maxLabel; l++) parent[l] = l;
    function find(a) { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; }
    // merge root a into root b
    function union(a, b) {
      parent[a] = b; area[b] += area[a]; area[a] = 0;
      nbr[a].forEach(function (e, c) {
        if (c === b) return;
        var eb = nbr[b].get(c);
        nbr[c].delete(a);
        if (eb) { eb[0] += e[0]; eb[1] += e[1]; }
        else { nbr[b].set(c, e); nbr[c].set(b, e); }
      });
      nbr[b].delete(a);
      nbr[a] = new Map();
    }
    var changed, a;

    // 1. Paper that only narrows (a "neck") was cut in two by gap closing: rejoin it.
    //    A neck border is short and mostly on paper. A real gap in an outline is
    //    different: there the two regions also share a long stretch of ink line.
    var thr = opts.openMerge, maxNeck = 4 * Math.max(1, opts.gapRadius || 0) + 10;
    if (thr > 0) {
      changed = true;
      while (changed) {
        changed = false;
        for (a = 1; a <= maxLabel; a++) {
          if (parent[a] !== a || area[a] === 0) continue;
          var target = 0;
          nbr[a].forEach(function (e, b) {
            if (!target && e[1] >= 2 && e[0] <= maxNeck && e[1] >= thr * e[0]) target = b;
          });
          if (target) {
            if (opts.log) { var et = nbr[a].get(target); opts.log.push([a, target, et[0], et[1], area[a], area[target]]); }
            if (area[a] < area[target]) union(a, target); else union(target, a);
            changed = true;
          }
        }
      }
    }

    // 2. Regions smaller than minRegion join their longest-border neighbour.
    var minA = opts.minRegion;
    if (minA > 0) {
      changed = true;
      while (changed) {
        changed = false;
        var small = [];
        for (a = 1; a <= maxLabel; a++) if (parent[a] === a && area[a] > 0 && area[a] < minA) small.push(a);
        small.sort(function (p, q) { return area[p] - area[q]; });
        for (var s = 0; s < small.length; s++) {
          a = small[s];
          if (parent[a] !== a || area[a] >= minA) continue;
          var bestB = 0, bestN = -1;
          nbr[a].forEach(function (e, b) { if (e[0] > bestN) { bestN = e[0]; bestB = b; } });
          if (bestB) { union(a, bestB); changed = true; }
        }
      }
    }

    // 3. Compact: 1..K by area, largest first.
    var roots = [];
    for (a = 1; a <= maxLabel; a++) if (parent[a] === a && area[a] > 0) roots.push(a);
    roots.sort(function (p, q) { return area[q] - area[p]; });
    var map = new Int32Array(maxLabel + 1);
    for (var r = 0; r < roots.length; r++) map[roots[r]] = r + 1;
    for (a = 1; a <= maxLabel; a++) map[a] = map[find(a)];
    for (var i = 0; i < N; i++) labels[i] = map[labels[i]];
    var K = roots.length, outArea = new Float64Array(K + 1);
    for (r = 0; r < K; r++) outArea[r + 1] = area[roots[r]];
    return { labels: labels, K: K, area: outArea };
  }

  /* ------------------------------------------------------------------ */
  /* Colours                                                            */
  /* ------------------------------------------------------------------ */
  function hsv(hh, s, v) {
    var i = Math.floor(hh * 6), f = hh * 6 - i, p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s), r, g, b;
    switch (i % 6) {
      case 0: r = v; g = t; b = p; break;
      case 1: r = q; g = v; b = p; break;
      case 2: r = p; g = v; b = t; break;
      case 3: r = p; g = q; b = v; break;
      case 4: r = t; g = p; b = v; break;
      default: r = v; g = p; b = q;
    }
    return (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(b * 255);
  }
  var SAT = [0.62, 0.40, 0.82, 0.52, 0.72, 0.30];
  var VAL = [0.92, 0.76, 0.85, 0.66, 0.97, 0.72, 0.58];
  function candidate(i) {
    var hh = (i * 0.6180339887498949 + 0.11) % 1;
    return hsv(hh, SAT[i % SAT.length], VAL[Math.floor(i / SAT.length) % VAL.length]);
  }
  function colorDist(a, b) {
    var r1 = a >> 16 & 255, g1 = a >> 8 & 255, b1 = a & 255, r2 = b >> 16 & 255, g2 = b >> 8 & 255, b2 = b & 255;
    var rm = (r1 + r2) / 2, dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
    return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db);
  }

  /** Unique colour per region, kept visibly different from its neighbours. Returns Uint32Array of 0xRRGGBB. */
  function assignColors(labels, w, h, K) {
    var g = buildGraph(labels, w, h, K, null), nbr = g.nbr;
    var colors = new Uint32Array(K + 1), used = new Set(), cands = [], start = 0;
    function cand(k) { while (cands.length <= k) cands.push(candidate(cands.length)); return cands[k]; }
    for (var L = 1; L <= K; L++) {
      var nc = [];
      nbr[L].forEach(function (e, b) { if (b < L && b > 0) nc.push(colors[b]); });
      while (used.has(cand(start))) start++;
      var pick = -1, pickScore = -1;
      for (var k = start, tried = 0; tried < 160; k++) {
        var c = cand(k);
        if (used.has(c) || c === 0 || c === 0xffffff) continue;
        tried++;
        var md = Infinity;
        for (var t = 0; t < nc.length; t++) { var dd = colorDist(c, nc[t]); if (dd < md) md = dd; }
        if (md >= 260) { pick = c; break; }
        if (md > pickScore) { pickScore = md; pick = c; }
      }
      colors[L] = pick; used.add(pick);
    }
    return colors;
  }

  /* ------------------------------------------------------------------ */
  /* Otsu threshold on a grey histogram.                                 */
  /* ------------------------------------------------------------------ */
  function otsu(gray) {
    var hist = new Float64Array(256), N = gray.length, i;
    for (i = 0; i < N; i++) hist[gray[i]]++;
    var sum = 0; for (i = 0; i < 256; i++) sum += i * hist[i];
    var sumB = 0, wB = 0, best = 0, thr = 128;
    for (i = 0; i < 256; i++) {
      wB += hist[i]; if (!wB) continue;
      var wF = N - wB; if (!wF) break;
      sumB += i * hist[i];
      var mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = i + 1; }
    }
    return thr;
  }

  /* ------------------------------------------------------------------ */
  /* Main entry                                                         */
  /* ------------------------------------------------------------------ */
  /**
   * gray: Uint8Array (w*h), white paper = 255.
   * opts: { threshold, gapRadius, minRegion, solidThickness, thinLine, openMerge,
   *         barrier: Uint8Array|null, seeds: [[x,y],...] }
   */
  // The ink without lines thinner than thinLine (hatching, texture): what outlines are made of.
  function structuralInk(ink, w, h, thinLine) {
    var N = w * h, i, tr = thinLine / 2, depthT = sqDistTo(ink, w, h, 0), core = new Uint8Array(N);
    for (i = 0; i < N; i++) core[i] = depthT[i] > tr * tr ? 1 : 0;
    var dc = sqDistTo(core, w, h, 1), rr = (tr + 0.75) * (tr + 0.75), struct = new Uint8Array(N);
    for (i = 0; i < N; i++) struct[i] = ink[i] && dc[i] <= rr ? 1 : 0;
    return struct;
  }

  // Grow the labelled seeds through the paper (seg = 0), deepest pixels first (dW = squared distance
  // to ink), so two seeds meet at the narrowest point between them.
  function floodPaper(labels, seg, dW, w, h) {
    var N = w * h, i, j, x;
    var LMAX = 8191, head = new Int32Array(LMAX + 1).fill(-1), tail = new Int32Array(LMAX + 1).fill(-1), next = new Int32Array(N);
    var cur = 0, lv;
    for (i = 0; i < N; i++) {
      if (labels[i] && !seg[i]) {
        lv = Math.sqrt(dW[i]) * 2 | 0; if (lv > LMAX) lv = LMAX;
        next[i] = -1;
        if (tail[lv] < 0) head[lv] = i; else next[tail[lv]] = i;
        tail[lv] = i;
        if (lv > cur) cur = lv;
      }
    }
    while (cur >= 0) {
      i = head[cur];
      if (i < 0) { cur--; continue; }
      head[cur] = next[i]; if (head[cur] < 0) tail[cur] = -1;
      var lab = labels[i]; x = i % w;
      for (var k = 0; k < 4; k++) {
        if (k === 0) { if (x === 0) continue; j = i - 1; }
        else if (k === 1) { if (x === w - 1) continue; j = i + 1; }
        else if (k === 2) { j = i - w; if (j < 0) continue; }
        else { j = i + w; if (j >= N) continue; }
        if (labels[j] || seg[j]) continue;
        labels[j] = lab;
        lv = Math.sqrt(dW[j]) * 2 | 0; if (lv > cur) lv = cur;
        next[j] = -1;
        if (tail[lv] < 0) head[lv] = j; else next[tail[lv]] = j;
        tail[lv] = j;
      }
    }
    head = tail = next = null;
  }

  // Grow the labels ring by ring (alternating 4/8 neighbourhoods) into the unlabelled pixels, so areas
  // meet halfway under the ink lines; at most maxRings rings. onEmpty runs when nothing can grow at all.
  function growIntoInk(labels, w, h, fa, maxRings, onEmpty) {
    var N = w * h, i, x, fb = new Int32Array(N), fn = 0, nn, ring = 0;
    for (i = 0; i < N; i++) {
      if (!labels[i]) continue;
      x = i % w;
      if ((x > 0 && !labels[i - 1]) || (x < w - 1 && !labels[i + 1]) || (i >= w && !labels[i - w]) || (i + w < N && !labels[i + w])) fa[fn++] = i;
    }
    if (fn === 0 && onEmpty) onEmpty();
    while (fn && ring < maxRings) {
      nn = 0;
      var eight = (ring & 1) === 1;
      for (var f = 0; f < fn; f++) {
        i = fa[f]; var lab2 = labels[i]; x = i % w;
        var l = x > 0, rgt = x < w - 1, up = i >= w, dn = i + w < N;
        if (l && !labels[i - 1]) { labels[i - 1] = lab2; fb[nn++] = i - 1; }
        if (rgt && !labels[i + 1]) { labels[i + 1] = lab2; fb[nn++] = i + 1; }
        if (up && !labels[i - w]) { labels[i - w] = lab2; fb[nn++] = i - w; }
        if (dn && !labels[i + w]) { labels[i + w] = lab2; fb[nn++] = i + w; }
        if (eight) {
          if (l && up && !labels[i - w - 1]) { labels[i - w - 1] = lab2; fb[nn++] = i - w - 1; }
          if (rgt && up && !labels[i - w + 1]) { labels[i - w + 1] = lab2; fb[nn++] = i - w + 1; }
          if (l && dn && !labels[i + w - 1]) { labels[i + w - 1] = lab2; fb[nn++] = i + w - 1; }
          if (rgt && dn && !labels[i + w + 1]) { labels[i + w + 1] = lab2; fb[nn++] = i + w + 1; }
        }
      }
      var tmp = fa; fa = fb; fb = tmp; fn = nn; ring++;
    }
  }

  /* Enclosed areas, for the Fill tool: every patch of paper walled in by ink, gaps in the walls up to
     2 * gapRadius wide counting as closed, out to the middle of the ink lines around it. The same as
     segment() steps 1-6, but nothing is merged or dropped afterwards, and paper the flood never reached
     (a small area closed all round) is an area of its own. Lines are shared out up to solidThickness / 2
     deep, so solid blacks stay out of it. Returns { labels: pixel -> area (0 = none), n: number of
     areas, seg: pixel -> 1 on the ink and gap lines }. */
  function enclosedAreas(gray, w, h, opts) {
    var N = w * h, i;
    var ink = new Uint8Array(N), thrV = opts.threshold;
    for (i = 0; i < N; i++) ink[i] = gray[i] < thrV ? 1 : 0;
    var struct = opts.thinLine > 0 ? structuralInk(ink, w, h, opts.thinLine) : ink;
    var barrier = opts.barrier, seg = new Uint8Array(N);
    for (i = 0; i < N; i++) seg[i] = struct[i] | (barrier ? barrier[i] : 0);
    var dW = sqDistTo(seg, w, h, 1);
    var labels = new Int32Array(N), stack = new Int32Array(N);
    var r = Math.max(0, opts.gapRadius), r2 = r * r, mask = new Uint8Array(N);
    for (i = 0; i < N; i++) mask[i] = !seg[i] && dW[i] > r2 ? 1 : 0;
    var sizes = components(mask, w, h, labels, 1, stack);
    var minSeed = Math.max(4, opts.minSeed || Math.round(opts.minRegion * 0.08));
    for (i = 0; i < N; i++) if (labels[i] && sizes[labels[i] - 1] < minSeed) labels[i] = 0;
    floodPaper(labels, seg, dW, w, h);
    // paper the flood never reached is closed all round: each piece is an area of its own
    for (i = 0; i < N; i++) mask[i] = !labels[i] && !seg[i] ? 1 : 0;
    var n = sizes.length + components(mask, w, h, labels, sizes.length + 1, stack).length;
    var st = opts.solidThickness > 0 ? Math.ceil(opts.solidThickness / 2) + 1 : Infinity;
    growIntoInk(labels, w, h, stack, st, null);
    return { labels: labels, n: n, seg: seg };
  }

  function segment(gray, w, h, opts, progress) {
    var N = w * h, i, j, x, t0 = Date.now(), timings = {};
    var prog = progress || function () {};
    var mark = function (name) { timings[name] = Date.now() - t0; };

    // 1. ink
    prog('Cleaning ink', 0.02);
    var ink = new Uint8Array(N), thrV = opts.threshold;
    for (i = 0; i < N; i++) ink[i] = gray[i] < thrV ? 1 : 0;

    // 2. structural ink (optionally without thin lines)
    var struct = ink;
    if (opts.thinLine > 0) {
      prog('Ignoring thin lines', 0.06);
      struct = structuralInk(ink, w, h, opts.thinLine);
      mark('thin');
    }

    // 3. segmentation mask = structural ink + user gap lines
    var barrier = opts.barrier, seg = new Uint8Array(N);
    for (i = 0; i < N; i++) seg[i] = struct[i] | (barrier ? barrier[i] : 0);

    // 4. seeds
    prog('Measuring paper', 0.15);
    var dW = sqDistTo(seg, w, h, 1);
    mark('dist');
    var labels = new Int32Array(N), stack = new Int32Array(N);
    var r = Math.max(0, opts.gapRadius), r2 = r * r;
    var coreMask = new Uint8Array(N);
    for (i = 0; i < N; i++) coreMask[i] = !seg[i] && dW[i] > r2 ? 1 : 0;
    var sizes = components(coreMask, w, h, labels, 1, stack);
    var minSeed = Math.max(4, opts.minSeed || Math.round(opts.minRegion * 0.08));
    var maxLabel = sizes.length;
    var dropped = 0;
    for (i = 0; i < N; i++) {
      var lb = labels[i];
      if (lb && sizes[lb - 1] < minSeed) { labels[i] = 0; }
    }
    for (i = 0; i < sizes.length; i++) if (sizes[i] < minSeed) dropped++;
    mark('seeds');

    // solid black blobs become their own regions
    if (opts.solidThickness > 0) {
      prog('Finding solid blacks', 0.3);
      var st = opts.solidThickness / 2, depth = sqDistTo(struct, w, h, 0), bcore = new Uint8Array(N);
      for (i = 0; i < N; i++) bcore[i] = struct[i] && !(barrier && barrier[i]) && depth[i] > st * st ? 1 : 0;
      var bl = new Int32Array(N);
      var bsizes = components(bcore, w, h, bl, 1, stack);
      var minBlack = Math.max(minSeed, Math.round(opts.minRegion * 0.25));
      var bmap = new Int32Array(bsizes.length + 1);
      for (i = 0; i < bsizes.length; i++) if (bsizes[i] >= minBlack) bmap[i + 1] = ++maxLabel;
      for (i = 0; i < N; i++) if (bl[i] && bmap[bl[i]]) labels[i] = bmap[bl[i]];
      mark('solid');
    }

    // user seed points
    var seeds = opts.seeds || [];
    for (var s = 0; s < seeds.length; s++) {
      var sx = Math.round(seeds[s][0]), sy = Math.round(seeds[s][1]);
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
      var L = ++maxLabel;
      for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) {
        if (dx * dx + dy * dy > 5) continue;
        var px = sx + dx, py = sy + dy;
        if (px >= 0 && py >= 0 && px < w && py < h) labels[py * w + px] = L;
      }
    }

    // 5. watershed through the paper, deepest first
    prog('Flooding regions', 0.4);
    floodPaper(labels, seg, dW, w, h);
    mark('flood');

    // 6. fill under the ink.
    // Areas grow ring by ring into the ink (alternating 4/8 neighbourhoods) and meet halfway, under the line.
    // Pockets of paper the flood never reached (a thin strip between two close lines, a speck too small to
    // seed) are filled the same way, but must not be split halfway, or the border would sit on white paper.
    // Each pocket goes whole to the area that got most of it, so its border moves onto the edge of a line.
    prog('Filling under the ink', 0.6);
    var pk = new Int32Array(N), pmask = new Uint8Array(N);
    for (i = 0; i < N; i++) pmask[i] = !labels[i] && !seg[i] ? 1 : 0;
    var nPockets = components(pmask, w, h, pk, 1, stack).length;
    pmask = null;
    growIntoInk(labels, w, h, stack, Infinity, function () { if (maxLabel === 0) { labels.fill(1); maxLabel = 1; } });
    if (nPockets) {
      // count each pocket's pixels per area, then hand the whole pocket to the biggest share
      var share = new Array(nPockets + 1), owner = new Int32Array(nPockets + 1);
      for (i = 0; i < N; i++) {
        var pid = pk[i]; if (!pid) continue;
        var sm = share[pid] || (share[pid] = new Map());
        sm.set(labels[i], (sm.get(labels[i]) || 0) + 1);
      }
      for (var pi = 1; pi <= nPockets; pi++) {
        var bestN2 = 0;
        share[pi].forEach(function (v, lb2) { if (v > bestN2) { bestN2 = v; owner[pi] = lb2; } });
      }
      share = null;
      for (i = 0; i < N; i++) if (pk[i]) labels[i] = owner[pk[i]];
    }
    pk = null;
    mark('fill');

    // 7. clean-up
    prog('Cleaning up regions', 0.75);
    maxLabel = enforceConnectivity(labels, w, h, maxLabel);
    mark('connect');
    var res = mergeAndCompact(labels, w, h, maxLabel, seg, opts);
    // merging can't break connectivity (merged regions touch), but be safe
    var K2 = enforceConnectivity(res.labels, w, h, res.K);
    if (K2 !== res.K) res = mergeAndCompact(res.labels, w, h, K2, seg, { openMerge: 0, minRegion: 0 });
    mark('merge');

    // 8. colours
    prog('Choosing colours', 0.9);
    var colors = assignColors(res.labels, w, h, res.K);
    mark('colors');
    return { labels: res.labels, K: res.K, colors: colors, area: res.area, timings: timings, droppedSeeds: dropped };
  }

  return {
    VERSION: 2,           // bump when a change alters the areas or colours for the same input
    segment: segment,
    enclosedAreas: enclosedAreas,
    otsu: otsu,
    enforceConnectivity: enforceConnectivity,
    assignColors: assignColors,
    candidate: candidate,
    colorDist: colorDist
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = FlatEngine;
