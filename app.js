/* Flater — UI. The heavy lifting is in engine.js (run in a Web Worker). */
(function () {
  'use strict';

  var E = FlatEngine();
  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  var vp = $('#viewport'), stage = $('#stage'), svg = $('#overlay');
  var cOrig = $('#cOrig'), cFlat = $('#cFlat'), cInk = $('#cInk'), cHi = $('#cHi'), cGuide = $('#cGuide');
  var SVGNS = 'http://www.w3.org/2000/svg';

  var S = {
    name: '', w: 0, h: 0, N: 0,
    gray: null,              // Uint8Array, paper = 255
    ink: null,               // Uint8Array 0/1 at current threshold
    params: { threshold: 128, gap: 4, minRegion: 300, solid: 8, thin: 0, openMerge: true },
    edits: { strokes: [], seeds: [], merges: [], lassos: [], locks: [], groups: [] },
    masks: new Map(),        // lock id -> pixel mask (run lengths: start, length, ...); never changed once made
    lockLo: 0, lockHi: 0,    // labels lockLo+1 .. lockHi in S.labels are locked areas
    lockIds: [],             // lock id of each of those labels
    lockOf: null,            // Int32Array pixel -> 1 + index in lockIds (0 = not locked)
    pendingRelock: null,     // { ids, key }: locked areas a gap line / seed touched, re-flatted with the next flat
    K: 0,                    // labels after lassos, merges and splits (S.base.K and up)
    colors: null,            // Uint32Array label -> 0xRRGGBB for S.labels
    lassoLabels: [],         // label of each lasso area in S.labels
    undo: [], redo: [],
    base: null,              // { labels, K, colors } from the worker
    labels: null,            // after the user's merges
    regions: [],             // [{ label, area, color, bbox }]
    regionByLabel: null,     // Int32Array label -> index in regions, -1 if gone
    sel: [],                 // selected area labels; the first keeps its colour when merged
    selG: [],                // groups picked as a whole; every area in them is in sel too
    closed: new Set(),       // groups shown closed in the colour list
    tool: 'pick', brush: 3,
    view: { z: 1, tx: 0, ty: 0 },
    viewMode: 'both',
    barrier: null,           // Uint8Array, rasterised gap lines
    src: null,               // { bytes, type, name } of the opened ink file, kept for project files
    baseKey: null,           // inputsSig() the current S.base was made from
    baseEngine: 0,           // engine version that made S.base
    dirty: false,            // changes since the last project save
    fileHandle: null         // where Ctrl+S writes the project (Chrome / Edge only)
  };

  /* ------------------------------------------------------------------ */
  /* Worker                                                             */
  /* ------------------------------------------------------------------ */
  var WORKER_BOOT = '\nvar E = FlatEngine();\n' +
    'self.onmessage = function (ev) {\n' +
    '  var m = ev.data;\n' +
    '  try {\n' +
    '    var r = E.segment(m.gray, m.w, m.h, m.opts, function (stage, p) { self.postMessage({ type: "progress", id: m.id, stage: stage, p: p }); });\n' +
    '    self.postMessage({ type: "result", id: m.id, labels: r.labels, K: r.K, colors: r.colors, timings: r.timings }, [r.labels.buffer, r.colors.buffer]);\n' +
    '  } catch (e) { self.postMessage({ type: "error", id: m.id, message: String(e && e.stack || e) }); }\n' +
    '};\n';
  var workerUrl = URL.createObjectURL(new Blob([FlatEngine.toString() + WORKER_BOOT], { type: 'text/javascript' }));
  var worker = null, jobId = 0, busy = false, jobStart = 0, jobKey = null;
  var afterFlatNote = '';   // shown with the next "N areas" message

  function startWorker() {
    worker = new Worker(workerUrl);
    worker.onmessage = function (ev) {
      var m = ev.data;
      if (m.id !== jobId) return;
      if (m.type === 'progress') { setBusy(m.stage + '…'); return; }
      busy = false;
      if (m.type === 'error') { setBusy(null); status('Error: ' + m.message.split('\n')[0]); console.error(m.message); return; }
      S.base = { labels: m.labels, K: m.K, colors: m.colors };
      S.baseKey = jobKey; S.baseEngine = E.VERSION;
      S.sel = [];
      applyMerges();
      setBusy(null);
      status(m.K + ' areas in ' + ((Date.now() - jobStart) / 1000).toFixed(1) + ' s' + (afterFlatNote ? '. ' + afterFlatNote : ''));
      afterFlatNote = '';
      flatReady(true);
    };
    worker.onerror = function (e) { busy = false; setBusy(null); status('Worker error: ' + e.message); };
  }

  function engineOpts() {
    var p = S.params;
    return {
      threshold: p.threshold,
      gapRadius: p.gap / 2,
      minRegion: p.minRegion,
      solidThickness: p.solid,
      thinLine: p.thin,
      openMerge: p.openMerge ? 0.5 : 0,
      barrier: hasBarrier() ? S.barrier : null,
      seeds: S.edits.seeds.slice()
    };
  }

  function regenerate() {
    if (!S.gray) return;
    if (busy && worker) { worker.terminate(); worker = null; }
    if (!worker) startWorker();
    rasterizeBarrier();
    busy = true; jobStart = Date.now(); jobKey = inputsSig();
    jobId++;
    setBusy('Starting…');
    worker.postMessage({ id: jobId, gray: S.gray, w: S.w, h: S.h, opts: engineOpts() });
  }

  var genTimer = 0;
  function scheduleRegenerate(delay) {
    clearTimeout(genTimer);
    if (!$('#autoGen').checked) { status('Settings changed — press Generate flats'); return; }
    genTimer = setTimeout(regenerate, delay == null ? 350 : delay);
  }

  /* ------------------------------------------------------------------ */
  /* Loading                                                            */
  /* ------------------------------------------------------------------ */
  function detectDpi(b) {
    try {
      if (b[0] === 0x89 && b[1] === 0x50) { // PNG
        var p = 8;
        while (p + 8 < b.length) {
          var len = (b[p] << 24 | b[p + 1] << 16 | b[p + 2] << 8 | b[p + 3]) >>> 0;
          var type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
          if (type === 'pHYs') {
            var ppu = (b[p + 8] << 24 | b[p + 9] << 16 | b[p + 10] << 8 | b[p + 11]) >>> 0;
            if (b[p + 16] === 1) return Math.round(ppu * 0.0254);
            return null;
          }
          if (type === 'IDAT' || type === 'IEND') return null;
          p += 12 + len;
        }
      } else if (b[0] === 0xFF && b[1] === 0xD8) { // JPEG
        var q = 2, jfif = null, exif = null;
        while (q + 4 < b.length && b[q] === 0xFF) {
          var marker = b[q + 1], slen = b[q + 2] << 8 | b[q + 3];
          if (marker === 0xDA || marker === 0xD9) break;
          if (marker === 0xE0 && b[q + 4] === 0x4A && b[q + 5] === 0x46 && b[q + 6] === 0x49 && b[q + 7] === 0x46) {
            var units = b[q + 11], xd = b[q + 12] << 8 | b[q + 13];
            if (units === 1 && xd > 1) jfif = xd; else if (units === 2 && xd > 1) jfif = Math.round(xd * 2.54);
          }
          if (marker === 0xE1 && b[q + 4] === 0x45 && b[q + 5] === 0x78 && b[q + 6] === 0x69 && b[q + 7] === 0x66) {
            exif = exifDpi(b, q + 10);
          }
          q += 2 + slen;
        }
        return exif || jfif;
      }
    } catch (e) { /* unreadable header: no DPI */ }
    return null;
  }
  function exifDpi(b, t) {
    var le = b[t] === 0x49;
    var u16 = function (o) { return le ? b[t + o] | b[t + o + 1] << 8 : b[t + o] << 8 | b[t + o + 1]; };
    var u32 = function (o) { return (le ? (b[t + o] | b[t + o + 1] << 8 | b[t + o + 2] << 16 | b[t + o + 3] << 24) : (b[t + o] << 24 | b[t + o + 1] << 16 | b[t + o + 2] << 8 | b[t + o + 3])) >>> 0; };
    var ifd = u32(4), n = u16(ifd), xres = null, unit = 2;
    for (var i = 0; i < n; i++) {
      var e = ifd + 2 + i * 12, tag = u16(e);
      if (tag === 0x011A) { var off = u32(e + 8), num = u32(off), den = u32(off + 4); if (den) xres = num / den; }
      if (tag === 0x0128) unit = u16(e + 8);
    }
    if (!xres || xres <= 1) return null;
    return Math.round(unit === 3 ? xres * 2.54 : xres);
  }

  // handle: optional FileSystemFileHandle (or a promise of one), so Ctrl+S can write back to a project file
  function loadFile(file, handle) {
    if (!file) return;
    if (!confirmDiscard()) return;
    status('Opening ' + file.name + '…');
    var reader = file.arrayBuffer ? file.arrayBuffer() : Promise.reject();
    reader.then(function (buf) {
      var bytes = new Uint8Array(buf);
      if (/\.flater$/i.test(file.name) || bytes[0] === 0x7B) {
        return Promise.resolve(handle).catch(function () { return null; }).then(function (h) {
          return openProject(parseProject(new TextDecoder().decode(bytes)), h && h.kind === 'file' ? h : null);
        });
      }
      var dpi = detectDpi(bytes);
      return decode(file).then(function (src) {
        setImage(src, file.name, dpi, { bytes: bytes, type: file.type || sniffType(bytes), name: file.name });
        S.fileHandle = null;
      });
    }).catch(function (err) {
      console.error(err);
      status('Could not open ' + file.name + '. ' + (err && err.flater ? err.message : 'Use PNG, JPG, WebP, BMP or a .flater project.'));
    });
  }
  function sniffType(b) {
    if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
    if (b[0] === 0xFF && b[1] === 0xD8) return 'image/jpeg';
    if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return 'image/webp';
    if (b[0] === 0x42 && b[1] === 0x4D) return 'image/bmp';
    if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
    return 'application/octet-stream';
  }

  function decode(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
        .catch(function () { return decodeWithImg(file); });
    }
    return decodeWithImg(file);
  }
  function decodeWithImg(file) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () { res(img); };
      img.onerror = rej;
      img.src = url;
    });
  }

  // proj (optional): { P: parsed project, base: decoded snapshot or null } to restore instead of starting fresh
  function setImage(src, name, dpi, srcInfo, proj) {
    closeRecolor(true);
    var P = proj && proj.P;
    var w = src.width, h = src.height, N = w * h;
    var tmp = document.createElement('canvas');
    tmp.width = w; tmp.height = h;
    var tctx = tmp.getContext('2d', { willReadFrequently: true });
    tctx.drawImage(src, 0, 0);
    var d = tctx.getImageData(0, 0, w, h).data;
    var gray = new Uint8Array(N);
    for (var i = 0, p = 0; i < N; i++, p += 4) {
      var a = d[p + 3] / 255, lum = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
      gray[i] = Math.round(lum * a + 255 * (1 - a));
    }
    S.name = P ? P.name : name.replace(/\.[^.]+$/, '');
    S.src = srcInfo;
    S.w = w; S.h = h; S.N = N; S.gray = gray;
    S.edits = P ? P.edits : fullEdits();
    S.masks = new Map();
    if (P && P.masks) Object.keys(P.masks).forEach(function (id) { S.masks.set(id, P.masks[id]); });
    S.lockLo = S.lockHi = 0; S.lockIds = []; S.lockOf = null; S.pendingRelock = null;
    S.selG = []; S.closed = new Set((P && P.closedGroups) || []);
    S.undo = P ? P.undo : []; S.redo = P ? P.redo : [];
    // what undo also brings back, while the page is open: the selection, and the lasso a step closed
    S.undoX = S.undo.map(function () { return null; }); S.redoX = S.redo.map(function () { return null; });
    if (region) { clearSvg('region'); region = null; }
    hp = null; clearSvg('piece'); pieceG = null;
    S.base = null; S.labels = null; S.regions = []; S.sel = []; S.baseKey = null;
    dropLasso();
    S.barrier = new Uint8Array(N);

    // defaults scaled to the page size (tuned on ~1 megapixel pages)
    var s = Math.sqrt(N / 1e6);
    S.params.threshold = clamp(E.otsu(gray), 40, 230);
    S.params.gap = Math.max(2, Math.round(4 * s));
    S.params.minRegion = Math.round(300 * s * s / 10) * 10;
    S.params.solid = Math.max(4, Math.round(8 * s));
    S.params.thin = 0;
    if (P) Object.keys(S.params).forEach(function (k) { if (k in P.params) S.params[k] = P.params[k]; });
    syncParamInputs();

    [cOrig, cFlat, cInk, cHi, cGuide].forEach(function (c) { c.width = w; c.height = h; });
    svg.setAttribute('width', w); svg.setAttribute('height', h);
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    var octx = cOrig.getContext('2d');
    octx.fillStyle = '#fff'; octx.fillRect(0, 0, w, h);
    octx.drawImage(src, 0, 0);
    cFlat.getContext('2d').clearRect(0, 0, w, h);
    cHi.getContext('2d').clearRect(0, 0, w, h);
    cGuide.getContext('2d').clearRect(0, 0, w, h);

    $('#dpi').value = dpi || '';
    $('#fileInfo').textContent = (P ? S.name + '.flater (' + name + ')' : name) + ' — ' + w + ' × ' + h + ' px' + (dpi ? ', ' + dpi + ' dpi' : '');
    $('#empty').hidden = true;
    stage.style.display = 'block';
    stage.style.width = w + 'px'; stage.style.height = h + 'px';
    ['#btnGenerate', '#btnExportInk', '#btnSaveProject'].forEach(function (s) { $(s).disabled = false; });
    flatReady(false);
    if (P) {
      S.viewMode = P.viewMode || 'both';
      if (P.inkOpacity != null) { $('#inkOpacity').value = P.inkOpacity; $('#inkOpacityOut').textContent = P.inkOpacity + '%'; }
      if (P.showGuides != null) $('#showGuides').checked = !!P.showGuides;
      if (P.autoGen != null) $('#autoGen').checked = !!P.autoGen;
    }
    updateInk();
    renderPalette();
    renderGuides();
    updateUndoButtons();
    if (P && P.view && P.view.z > 0) { S.view = { z: +P.view.z, tx: +P.view.tx || 0, ty: +P.view.ty || 0 }; applyView(); }
    else fit();
    applyViewMode();
    S.dirty = false;
    if (proj && proj.base) {
      // show the saved result as it was; only re-flat when something changes
      rasterizeBarrier();
      S.base = proj.base.base;
      S.baseKey = inputsSig(); S.baseEngine = proj.base.engine;
      applyMerges();
      flatReady(true);
      status(proj.base.engine === E.VERSION ? 'Opened project ' + S.name + ' (' + S.regions.length + ' colours)'
        : 'Opened project ' + S.name + '. It was flatted by an older version of Flater: press Generate flats to re-flat with the current one.');
    } else {
      regenerate();
    }
    updateTitle();
  }

  /* ------------------------------------------------------------------ */
  /* Ink                                                                */
  /* ------------------------------------------------------------------ */
  function updateInk() {
    var N = S.N, g = S.gray, t = S.params.threshold;
    if (!S.ink || S.ink.length !== N) S.ink = new Uint8Array(N);
    var ink = S.ink;
    var ctx = cInk.getContext('2d'), img = ctx.createImageData(S.w, S.h), u = new Uint32Array(img.data.buffer);
    for (var i = 0; i < N; i++) {
      var k = g[i] < t ? 1 : 0;
      ink[i] = k;
      u[i] = k ? 0xFF000000 : 0;
    }
    ctx.putImageData(img, 0, 0);
  }

  /* ------------------------------------------------------------------ */
  /* Merges & regions                                                   */
  /* ------------------------------------------------------------------ */
  function fullEdits(ed) {
    ed = ed || {};
    return { strokes: ed.strokes || [], seeds: ed.seeds || [], merges: ed.merges || [], lassos: ed.lassos || [], locks: ed.locks || [], groups: ed.groups || [] };
  }

  // Turn the worker's labels into what the user sees, replaying their edits in the order they were made:
  // each lasso paints a new area over the flat (lasso.at = how many merges came before it), each merge
  // joins the areas under its points. A lasso can cut an area in two: before the merges are joined up,
  // the smaller pieces get their own colour, or join a neighbour when below Smallest area. (Areas the user
  // merged on purpose may stay in several pieces.)
  function applyMerges() {
    if (!S.base) return;
    var base = S.base.labels, K0 = S.base.K, N = S.N, w = S.w, h = S.h, i, l;
    var lassos = S.edits.lassos, merges = S.edits.merges, K = K0 + lassos.length;
    if (!S.labels || S.labels.length !== N) S.labels = new Int32Array(N);
    var lab = S.labels;
    lab.set(base);
    var parent = new Int32Array(K + 1);
    for (l = 0; l <= K; l++) parent[l] = l;
    var find = function (a) { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
    var li = 0;
    var paintLassosUpTo = function (m) {
      for (; li < lassos.length && (lassos[li].at || 0) <= m; li++) {
        var L = K0 + 1 + li;
        fillPolygon(lassos[li].pts, function (p) { lab[p] = L; });
      }
    };
    merges.forEach(function (pts, m) {
      paintLassosUpTo(m);
      var root = 0;
      pts.forEach(function (pt) {
        var x = pt[0] | 0, y = pt[1] | 0;
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        var L = find(lab[y * w + x]);
        if (!root) root = L; else if (L !== root) parent[L] = root;
      });
    });
    paintLassosUpTo(Infinity);

    // a gap line, seed or eraser was used inside locked areas: work just those areas out again from
    // this flat (merges included) and lock the result
    var rl = S.pendingRelock;
    if (rl && S.baseKey === inputsSig() && rl.key === strokesKey()) { S.pendingRelock = null; relock(rl.ids, lab, find); }

    // colours per unit (worker area or lasso), then per locked area. Locked colours never change: a unit
    // that has one gets a new colour, and so does a lasso whose colour the flat now uses.
    var locks = S.edits.locks.filter(function (lk) { return S.masks.has(lk.id); }), nL = locks.length;
    var colors = new Uint32Array(K + nL + 1);
    colors.set(S.base.colors.subarray(0, K0 + 1));
    var lockSet = new Set();
    locks.forEach(function (lk, k) { colors[K + 1 + k] = lk.c >>> 0; lockSet.add(lk.c >>> 0); });
    for (l = 1; l <= K0; l++) if (lockSet.has(colors[l])) colors[l] = freshColor(colors, []);
    var used = new Set(Array.prototype.slice.call(colors, 1));
    lassos.forEach(function (ls, k) {
      var c = ls.c >>> 0;
      if (!c || used.has(c)) c = freshColor(colors, []);
      colors[K0 + 1 + k] = c; used.add(c);
    });

    // locked areas go on top, exactly as they were locked
    if (!S.lockOf || S.lockOf.length !== N) S.lockOf = new Int32Array(N); else S.lockOf.fill(0);
    var lockOf = S.lockOf, cut = new Uint8Array(K + 1);
    locks.forEach(function (lk, k) {
      var L = K + 1 + k;
      eachRun(S.masks.get(lk.id), function (p) { if (lab[p] <= K) cut[lab[p]] = 1; lab[p] = L; lockOf[p] = k + 1; });
    });
    var Ku = K;
    K += nL;
    if (lassos.length || nL) {
      var res = splitPieces(lab, K, colors, Ku, Ku + nL, cut);
      K = res.K; colors = res.colors;
    }
    var map = new Int32Array(K + 1);
    for (l = 1; l <= K; l++) map[l] = l <= Ku ? find(l) : l;
    for (i = 0; i < N; i++) lab[i] = map[lab[i]];
    S.lassoLabels = lassos.map(function (ls, k) { return map[K0 + 1 + k]; });
    S.lockLo = Ku; S.lockHi = Ku + nL;
    S.lockIds = locks.map(function (lk) { return lk.id; });
    S.K = K; S.colors = colors;
    S.labVer = (S.labVer || 0) + 1;
    computeRegions();
    renderFlat();
    renderPalette();
    renderHighlight();
    if (S.tool === 'fill') updateFillNote();
    updateRecolor();
  }

  // Even-odd fill of a polygon (flat [x0, y0, x1, y1, ...] in image pixels), by pixel centres.
  function fillPolygon(pts, cb) {
    var n = pts.length / 2, w = S.w, h = S.h;
    if (n < 3) return;
    var ymin = Infinity, ymax = -Infinity, k;
    for (k = 1; k < pts.length; k += 2) { if (pts[k] < ymin) ymin = pts[k]; if (pts[k] > ymax) ymax = pts[k]; }
    var y0 = Math.max(0, Math.ceil(ymin - 0.5)), y1 = Math.min(h - 1, Math.floor(ymax - 0.5)), xs = [];
    for (var y = y0; y <= y1; y++) {
      var yc = y + 0.5;
      xs.length = 0;
      for (k = 0; k < n; k++) {
        var ax = pts[2 * k], ay = pts[2 * k + 1], bx = pts[(2 * k + 2) % (2 * n)], by = pts[(2 * k + 3) % (2 * n)];
        if ((ay <= yc) !== (by <= yc)) xs.push(ax + (yc - ay) * (bx - ax) / (by - ay));
      }
      xs.sort(function (a, b) { return a - b; });
      for (k = 0; k + 1 < xs.length; k += 2) {
        var xa = Math.max(0, Math.ceil(xs[k] - 0.5)), xb = Math.min(w - 1, Math.ceil(xs[k + 1] - 0.5) - 1);
        for (var x = xa, p = y * w + xa; x <= xb; x++, p++) cb(p);
      }
    }
  }

  // Make each label one 4-connected piece: its largest piece keeps the label; other pieces of at least
  // Smallest area get a new label and colour, smaller ones join the neighbour they share most border with.
  // Labels lo+1 .. hi are locked areas: never split or changed, though what is left of an area a locked
  // one cut into (cut[label]), when smaller than Smallest area and only touching locked areas, joins
  // them: slivers left in the ink when the page is re-flatted.
  function splitPieces(lab, K, colors, lo, hi, cut) {
    lo = lo || 0; hi = hi || 0;
    var N = S.N, w = S.w, comp = new Int32Array(N), stack = new Int32Array(N), sizes = [0], owner = [0], best = new Int32Array(K + 1);
    var nc = 0, i;
    for (var s = 0; s < N; s++) {
      if (comp[s]) continue;
      var L = lab[s], sp = 0, size = 0; nc++;
      comp[s] = nc; stack[sp++] = s;
      while (sp) {
        var q = stack[--sp], x = q % w, j;
        size++;
        j = q - 1; if (x > 0 && !comp[j] && lab[j] === L) { comp[j] = nc; stack[sp++] = j; }
        j = q + 1; if (x < w - 1 && !comp[j] && lab[j] === L) { comp[j] = nc; stack[sp++] = j; }
        j = q - w; if (j >= 0 && !comp[j] && lab[j] === L) { comp[j] = nc; stack[sp++] = j; }
        j = q + w; if (j < N && !comp[j] && lab[j] === L) { comp[j] = nc; stack[sp++] = j; }
      }
      sizes.push(size); owner.push(L);
      if (!best[L] || size > sizes[best[L]]) best[L] = nc;
    }
    if (hi <= lo && nc === countLabels(best)) return { K: K, colors: colors };
    var minR = S.params.minRegion, newLab = new Int32Array(nc + 1), extra = [], tiny = new Uint8Array(nc + 1);
    var locked = function (L) { return L > lo && L <= hi; };
    for (var c = 1; c <= nc; c++) {
      if (locked(owner[c])) newLab[c] = owner[c];
      else if (best[owner[c]] === c) { newLab[c] = owner[c]; if (cut && cut[owner[c]] && sizes[c] < minR) tiny[c] = 1; }
      else if (sizes[c] >= minR) { newLab[c] = K + 1 + extra.length; extra.push(c); }
      else newLab[c] = -1; // decided below, by border vote
    }
    var votes = new Map();
    for (i = 0; i < N; i++) {
      var ci = comp[i]; if (newLab[ci] !== -1 && !tiny[ci]) continue;
      var xi = i % w;
      [xi > 0 ? i - 1 : -1, xi < w - 1 ? i + 1 : -1, i - w, i + w].forEach(function (j2) {
        if (j2 < 0 || j2 >= N || comp[j2] === ci) return;
        var m = votes.get(ci) || new Map(); votes.set(ci, m);
        m.set(comp[j2], (m.get(comp[j2]) || 0) + 1);
      });
    }
    // a small piece joins its biggest neighbour that is not itself a small piece being moved, preferring
    // areas that are not locked; a small area that only touches locked areas joins one of them
    votes.forEach(function (m, ci2) {
      var bestU = 0, toU = 0, bestL = 0, toL = 0;
      m.forEach(function (v, cj) {
        var t = newLab[cj];
        if (t === -1 || tiny[cj]) return;
        if (locked(owner[cj])) { if (v > bestL) { bestL = v; toL = t; } }
        else if (v > bestU) { bestU = v; toU = t; }
      });
      if (tiny[ci2]) { if (!toU && toL) newLab[ci2] = toL; }
      else newLab[ci2] = toU || toL || owner[ci2];
    });
    for (c = 1; c <= nc; c++) if (newLab[c] === -1) newLab[c] = owner[c];
    for (i = 0; i < N; i++) lab[i] = newLab[comp[i]];
    var K2 = K + extra.length, colors2 = new Uint32Array(K2 + 1);
    colors2.set(colors);
    for (var e = 0; e < extra.length; e++) colors2[K + 1 + e] = freshColor(colors2, neighbourColors(lab, K + 1 + e, colors2));
    return { K: K2, colors: colors2 };
  }
  function countLabels(best) { var n = 0; for (var l = 1; l < best.length; l++) if (best[l]) n++; return n; }

  // Colours of the areas touching label L (or, with a polygon, the areas under and around it).
  function neighbourColors(lab, L, colors) {
    var w = S.w, N = S.N, seen = new Set(), out = [];
    for (var i = 0; i < N; i++) {
      if (lab[i] !== L) continue;
      var x = i % w;
      [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w].forEach(function (j) {
        if (j < 0 || j >= N) return;
        var M = lab[j];
        if (M !== L && !seen.has(M)) { seen.add(M); out.push(colors[M]); }
      });
    }
    return out;
  }
  // A colour no area uses, never black or white, as far as possible from the given nearby colours.
  function freshColor(colors, near) {
    var used = new Set();
    for (var l = 1; l < colors.length; l++) if (colors[l]) used.add(colors[l] >>> 0);
    var pick = -1, pickScore = -1;
    for (var k = colors.length, tried = 0; tried < 200; k++) {
      var c = E.candidate(k) >>> 0;
      if (used.has(c) || c === 0 || c === 0xFFFFFF) continue;
      tried++;
      var md = Infinity;
      for (var t = 0; t < near.length; t++) { var dd = E.colorDist(c, near[t]); if (dd < md) md = dd; }
      if (md >= 260) return c;
      if (md > pickScore) { pickScore = md; pick = c; }
    }
    return pick;
  }

  /* ------------------------------------------------------------------ */
  /* Locked areas                                                       */
  /* ------------------------------------------------------------------ */
  // A locked area is a pixel mask with a fixed colour. It is painted over the flat as it is, so sliders,
  // re-flatting and reopening the project never change it. Masks are kept apart from the edits (which
  // only name them by id) so undo snapshots stay small; a mask is never changed, only replaced.
  var maskSeq = 0;
  function addMask(rle) {
    var id = 'm' + Date.now().toString(36) + (++maskSeq).toString(36) + Math.random().toString(36).slice(2, 5);
    S.masks.set(id, rle);
    return id;
  }
  function nameOfLabel(L) { var e = lockEntry(lockIdOf(L)); return (e && e.n) || ''; }
  function esc(t) { return String(t).replace(/[&<>"]/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]; }); }
  function lockEntry(id) { for (var k = 0; k < S.edits.locks.length; k++) if (S.edits.locks[k].id === id) return S.edits.locks[k]; return null; }
  function eachRun(rle, cb) {
    for (var k = 0; k < rle.length; k += 2) for (var p = rle[k], e = p + rle[k + 1]; p < e; p++) cb(p);
  }
  // Run-length masks for every key keyOf(pixel) returns (0 = none), in one pass over the page.
  function masksBy(keyOf) {
    var out = new Map(), N = S.N, cur = 0, st = 0;
    for (var p = 0; p <= N; p++) {
      var k = p < N ? keyOf(p) : 0;
      if (k === cur) continue;
      if (cur) { var a = out.get(cur); if (!a) out.set(cur, a = []); a.push(st, p - st); }
      cur = k; st = p;
    }
    out.forEach(function (a, k) { out.set(k, Uint32Array.from(a)); });
    return out;
  }
  function isLockLabel(L) { return L > S.lockLo && L <= S.lockHi; }
  function lockIdOf(L) { return isLockLabel(L) ? S.lockIds[L - S.lockLo - 1] : null; }
  function labelOfLock(id) { var k = S.lockIds.indexOf(id); return k >= 0 ? S.lockLo + 1 + k : 0; }
  function lockAt(p) { var k = S.lockOf ? S.lockOf[p] : 0; return k ? S.lockIds[k - 1] : null; }
  function allColors() {
    var a = Array.prototype.slice.call(S.colors || []);
    S.edits.locks.forEach(function (lk) { a.push(lk.c >>> 0); });
    return Uint32Array.from(a);
  }
  function selectLocks(ids) {
    S.sel = ids.map(labelOfLock).filter(function (L) { return L && S.regionByLabel[L] >= 0; });
    updateSelectionUi();
    renderHighlight();
  }
  function strokesKey() { return JSON.stringify([S.edits.strokes, S.edits.seeds]); }

  // Entries that lock these generated areas as they are now, for the list of locks.
  function newLocks(labs) {
    var on = new Uint8Array(S.K + 1), lab = S.labels, add = [];
    labs = labs.filter(function (L) { return !isLockLabel(L); });
    if (!labs.length) return add;
    labs.forEach(function (L) { on[L] = 1; });
    var ms = masksBy(function (p) { return on[lab[p]] ? lab[p] : 0; });
    labs.forEach(function (L) { var m = ms.get(L); if (m) add.push({ id: addMask(m), c: S.colors[L] >>> 0 }); });
    return add;
  }
  // Lock the selected areas, each on its own with its own colour (K or the Lock button).
  function lockSelected() {
    var labs = S.sel.filter(function (L) { return !isLockLabel(L); });
    if (!labs.length || !S.labels) return false;
    var keepIds = S.sel.map(lockIdOf).filter(Boolean), add = newLocks(labs);
    commit(function (ed) { add.forEach(function (e) { ed.locks.push(e); }); }, false);
    selectLocks(keepIds.concat(add.map(function (e) { return e.id; })));
    status(add.length === 1 ? 'Locked ' + hex(add[0].c) : 'Locked ' + add.length + ' areas');
    return true;
  }
  // Unlock the selected locked areas. They go back to the generated flat, without the merges and
  // lassos that made them, so they are worked out from scratch.
  function unlockSelected() {
    var ids = S.sel.map(lockIdOf).filter(Boolean);
    if (!ids.length) return false;
    var N = S.N, w = S.w, h = S.h, inM = new Uint8Array(N);
    ids.forEach(function (id) { eachRun(S.masks.get(id), function (p) { inM[p] = 1; }); });
    var inside = function (pt) { var x = pt[0] | 0, y = pt[1] | 0; return x >= 0 && y >= 0 && x < w && y < h && inM[y * w + x]; };
    var dropped = 0;
    commit(function (ed) {
      var keep = ed.merges.map(function (pts) { return !pts.some(inside); });
      var before = [0];
      keep.forEach(function (k, i) { before[i + 1] = before[i] + (k ? 1 : 0); });
      var lassos = ed.lassos.filter(function (ls) {
        var n = 0, t = 0;
        fillPolygon(ls.pts, function (p) { t++; if (inM[p]) n++; });
        return !(t && n * 2 > t);
      }).map(function (ls) {
        var o = { pts: ls.pts, at: before[Math.min(ls.at || 0, keep.length)], c: ls.c };
        if (ls.sg) o.sg = ls.sg;
        return o;
      });
      dropped = (ed.merges.length - before[keep.length]) + (ed.lassos.length - lassos.length);
      ed.merges = ed.merges.filter(function (pts, i) { return keep[i]; });
      ed.lassos = lassos;
      ed.locks = ed.locks.filter(function (lk) { return ids.indexOf(lk.id) < 0; });
    }, false);
    select(0);
    status('Unlocked ' + (ids.length === 1 ? 'one area' : ids.length + ' areas') + (dropped ? ', dropping the merges and lassos that made ' + (ids.length === 1 ? 'it' : 'them') : ''));
    return true;
  }
  // Give a locked area a name, or take it away with an empty one.
  function nameLock(L, name) {
    var id = lockIdOf(L), cur = lockEntry(id);
    name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!cur || (cur.n || '') === name) return false;
    commit(function (ed) {
      ed.locks.forEach(function (lk) { if (lk.id === id) { if (name) lk.n = name; else delete lk.n; } });
    }, false);
    selectLocks([id]);
    status(name ? 'Named ' + hex(cur.c >>> 0) + ' "' + name + '"' : 'Removed the name of ' + hex(cur.c >>> 0));
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Groups                                                             */
  /* ------------------------------------------------------------------ */
  // S.edits.groups = [{ id, n: name, p: the group it is in }]; a locked area names its group in lk.g.
  // Only locked areas can be in a group, since flatting makes the generated ones anew each time.
  function groupById(id) { return S.edits.groups.filter(function (g) { return g.id === id; })[0] || null; }
  // The group and those around it, innermost first; empty when there is no such group.
  function groupChain(id) {
    var out = [];
    for (var g = id && groupById(id); g; g = g.p && groupById(g.p)) out.push(g.id);
    return out;
  }
  function groupOfLock(id) { var e = id && lockEntry(id); return e && e.g && groupById(e.g) ? e.g : ''; }
  function inGroup(e, g) { if (g) e.g = g; else delete e.g; return e; }
  // kids: group ('' = top level) -> groups in it; areas: group -> labels right in it; all: group -> labels
  // in it and in its sub-groups. Labels go from the biggest area to the smallest, as in the list.
  function groupTree() {
    var T = { kids: new Map(), areas: new Map(), all: new Map() }, gs = S.edits.groups;
    var put = function (m, k, v) { var a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
    gs.forEach(function (g) { put(T.kids, g.p && groupById(g.p) ? g.p : '', g); });
    if (gs.length && S.regionByLabel) S.regions.forEach(function (r) {
      var g = groupOfLock(lockIdOf(r.label));
      if (!g) return;
      put(T.areas, g, r.label);
      groupChain(g).forEach(function (id) { put(T.all, id, r.label); });
    });
    return T;
  }
  // The group a new area cut out of `mark` belongs to: the innermost one that has all of it. A lasso
  // drawn along the ink strays a little into the areas beside it, so 2% outside is let pass.
  function groupUnder(mark) {
    if (!S.edits.groups.length || !S.lockOf) return '';
    var lo = S.lockOf, cnt = new Float64Array(S.lockIds.length + 1), n = 0, sums = new Map(), best = '', depth = 0;
    for (var p = 0; p < S.N; p++) if (mark[p]) { n++; cnt[lo[p]]++; }
    S.lockIds.forEach(function (id, k) {
      if (cnt[k + 1]) groupChain(groupOfLock(id)).forEach(function (g) { sums.set(g, (sums.get(g) || 0) + cnt[k + 1]); });
    });
    sums.forEach(function (v, g) { var d = groupChain(g).length; if (v >= n * 0.98 && d > depth) { depth = d; best = g; } });
    return best;
  }
  // Picked groups that are not inside another picked one.
  function topGroups(ids) {
    return ids.filter(function (id) { return !groupChain(id).slice(1).some(function (up) { return ids.indexOf(up) >= 0; }); });
  }
  // The selection as { gids: groups picked as a whole, labs: the areas outside those }.
  function selectionParts() {
    var T = groupTree(), top = topGroups(S.selG), covered = new Set();
    top.forEach(function (id) { T.all.get(id).forEach(function (L) { covered.add(L); }); });
    return { gids: top, labs: S.sel.filter(function (L) { return !covered.has(L); }) };
  }
  // The one group that is the whole selection, or null.
  function pickedGroup() {
    if (!S.selG.length) return null;
    var top = topGroups(S.selG), all = top.length === 1 && groupTree().all.get(top[0]);
    return all && all.length === S.sel.length ? groupById(top[0]) : null;
  }
  // One undo step that only changes groups: nothing on the page moves, so only the list is redrawn.
  // heavy: areas are locked too.
  function commitGroups(mutate, heavy) {
    if (heavy) { commit(mutate, false); return; }
    pushUndo(JSON.stringify(S.edits), { rg: region ? region.rle : null });
    S.redo = []; S.redoX = [];
    mutate(S.edits);
    markDirty();
    updateUndoButtons();
    renderPalette();
  }
  function selectGroup(id, add) {
    var all = groupTree().all.get(id) || [], g = groupById(id);
    if (!all.length) { if (!add) select(0); status('"' + g.n + '" is empty: drag areas onto it, or remove it with the button on its row'); return; }
    if (add) {
      var on = new Set(S.sel);
      if (all.every(function (L) { return on.has(L); })) { var out = new Set(all); S.sel = S.sel.filter(function (L) { return !out.has(L); }); }
      else { all.forEach(function (L) { if (!on.has(L)) S.sel.push(L); }); S.selG.push(id); }
    } else {
      var only = pickedGroup(), again = only && only.id === id;
      S.sel = again ? [] : all.slice(); S.selG = again ? [] : [id];
    }
    updateSelectionUi();
    renderHighlight();
  }
  // Ctrl+G: the selected areas and groups go into a new group, inside the innermost group they share.
  function groupSelected() {
    if (!S.labels || !S.sel.length) { status(region ? 'Groups hold whole areas: fill the lasso selection first' : 'Select areas or groups first, then press Ctrl+G to group them'); return; }
    var q = selectionParts(), top = q.gids, labs = q.labs, ids = labs.map(lockIdOf).filter(Boolean);
    var paths = top.map(function (id) { return groupChain(id).slice(1).reverse(); })
      .concat(ids.map(function (id) { return groupChain(groupOfLock(id)).reverse(); }));
    var shared = paths.length ? paths[0].filter(function (g, k) { return paths.every(function (p) { return p[k] === g; }); }) : [];
    var up = shared[shared.length - 1] || '', k = 1;
    var taken = new Set(S.edits.groups.map(function (g) { return g.n; }));
    while (taken.has('Group ' + k)) k++;
    var gid = 'g' + Date.now().toString(36) + (++maskSeq).toString(36) + Math.random().toString(36).slice(2, 5);
    var add = newLocks(labs), n = labs.length;
    commitGroups(function (ed) {
      ed.locks.forEach(function (lk) { if (ids.indexOf(lk.id) >= 0) lk.g = gid; });
      add.forEach(function (e) { ed.locks.push(inGroup(e, gid)); });
      ed.groups.forEach(function (g) { if (top.indexOf(g.id) >= 0) g.p = gid; });
      var g = { id: gid, n: 'Group ' + k };
      if (up) g.p = up;
      ed.groups.push(g);
    }, add.length > 0);
    openGroups(up);
    S.sel = []; S.selG = [];
    selectGroup(gid);
    status('Grouped ' + [n ? n + (n === 1 ? ' area' : ' areas') : '', top.length ? top.length + (top.length === 1 ? ' group' : ' groups') : ''].filter(Boolean).join(' and ') +
      (add.length ? ' (' + add.length + ' newly locked)' : '') + '. Type a name for the group');
    if (!document.body.classList.contains('full')) renameGroup(gid, true);
  }
  // Remove groups: what is in them moves up one level and stays locked.
  function ungroup(ids) {
    ids = topGroups(ids);
    var names = ids.map(function (id) { return '"' + groupById(id).n + '"'; });
    commitGroups(function (ed) {
      ids.forEach(function (id) {
        var up = (groupById(id) || {}).p;
        ed.locks.forEach(function (lk) { if (lk.g === id) inGroup(lk, up); });
        ed.groups.forEach(function (g) { if (g.p === id) { if (up) g.p = up; else delete g.p; } });
        ed.groups = ed.groups.filter(function (g) { return g.id !== id; });
      });
    });
    status('Ungrouped ' + (names.length === 1 ? names[0] : names.length + ' groups') + ': what was inside moved up one level');
  }
  // Ctrl+Shift+G
  function ungroupSelected() {
    if (S.selG.length) ungroup(S.selG);
    else status('Click a group in the colour list first, then press Ctrl+Shift+G to ungroup it');
  }
  // Put areas (labels) and groups into group `to` ('' = out of every group). Generated areas get locked.
  function moveToGroup(labs, gids, to) {
    gids = topGroups(gids);
    if (gids.some(function (id) { return groupChain(to).indexOf(id) >= 0; })) { status('A group can\'t go inside itself'); return; }
    gids = gids.filter(function (id) { var g = groupById(id); return (g.p && groupById(g.p) ? g.p : '') !== to; });
    var ids = labs.map(lockIdOf).filter(function (id) { return id && groupOfLock(id) !== to; }), add = newLocks(labs), kept = labs.map(lockIdOf).filter(Boolean);
    var n = ids.length + add.length;
    if (!n && !gids.length) return;
    commitGroups(function (ed) {
      ed.locks.forEach(function (lk) { if (ids.indexOf(lk.id) >= 0) inGroup(lk, to); });
      add.forEach(function (e) { ed.locks.push(inGroup(e, to)); });
      ed.groups.forEach(function (g) { if (gids.indexOf(g.id) >= 0) { if (to) g.p = to; else delete g.p; } });
    }, add.length > 0);
    if (add.length) { S.selG = []; selectLocks(kept.concat(add.map(function (e) { return e.id; }))); }
    status('Moved ' + [n ? n + (n === 1 ? ' area' : ' areas') : '', gids.length ? gids.length + (gids.length === 1 ? ' group' : ' groups') : ''].filter(Boolean).join(' and ') +
      (to ? ' into "' + groupById(to).n + '"' : gids.length ? ' to the top level' : ' out of the groups') + (add.length ? ' and locked ' + (n === 1 ? 'it' : 'the new ones') : ''));
  }
  function toggleGroup(id) {
    if (!S.closed.delete(id)) S.closed.add(id);
    renderPalette();
  }
  // Open a group and those around it, so what is in it shows in the list.
  function openGroups(id) {
    var shut = groupChain(id).filter(function (g) { return S.closed.delete(g); });
    if (shut.length) renderPalette();
  }
  // fresh: the group was just made, so its name belongs to the same undo step
  function renameGroup(id, fresh) {
    var g = groupById(id);
    openGroups(g && g.p);
    var li = $('#palette li[data-g="' + id + '"]');
    if (!li || li.querySelector('.nm-edit')) return;
    editName(li, li.querySelector('.gn'), li, g.n, function (v) {
      v = String(v).replace(/\s+/g, ' ').trim().slice(0, 60);
      var cur = groupById(id);
      if (!cur || !v || v === cur.n) return false;   // a group always has a name
      var was = cur.n, set = function () { groupById(id).n = v; };
      if (fresh) { set(); markDirty(); renderPalette(); } else commitGroups(set);
      status(fresh ? 'Named the group "' + v + '"' : 'Renamed "' + was + '" to "' + v + '"');
      return true;
    });
    if (!fresh) status('Type a name and press Enter; Esc leaves it as it was');
  }

  /* Alt+G: a menu at the cursor with the groups the selection can move to, indented as in the list. The
     group it is in is left out, or shown greyed out when groups inside it are listed. A picked group is
     left out with everything in it, since it can't go inside itself. */
  var mouseAt = null, groupMenu = $('#groupMenu');
  ['pointermove', 'pointerdown'].forEach(function (t) { window.addEventListener(t, function (e) { mouseAt = { x: e.clientX, y: e.clientY }; }, true); });
  function openGroupMenu() {
    if (!S.sel.length) { status(region ? 'Groups hold whole areas: fill the lasso selection first' : 'Select areas or groups first, then press Alt+G to move them to a group'); return; }
    if (!S.edits.groups.length) { status('There are no groups yet: press Ctrl+G to put the selection in a new one'); return; }
    var q = selectionParts(), T = groupTree(), html = [];
    var homes = new Set(q.labs.map(function (L) { return groupOfLock(lockIdOf(L)); }).concat(q.gids.map(function (id) { return groupChain(id)[1] || ''; })));
    var home = homes.size === 1 ? Array.from(homes)[0] : null;   // where all of it is already
    // rows of a group and what is inside; '' when there is nowhere to go in it
    var branch = function (g, depth) {
      if (q.gids.indexOf(g.id) >= 0) return '';
      var inner = (T.kids.get(g.id) || []).map(function (k) { return branch(k, depth + 1); }).join('');
      if (g.id === home && !inner) return '';
      return '<button type="button" role="menuitem" data-to="' + esc(g.id) + '" title="' + esc(g.n) + '" style="padding-left:' + (9 + Math.min(depth, 8) * 14) + 'px"' + (g.id === home ? ' disabled' : '') + '>' +
        esc(g.n) + (g.id === home ? ' <i>(already here)</i>' : '') + '</button>' + inner;
    };
    (T.kids.get('') || []).forEach(function (g) { html.push(branch(g, 0)); });
    if (!html.join('')) { status('There is no other group to move it to: press Ctrl+G to make a new one'); return; }
    var n = S.sel.length, g1 = pickedGroup();
    $('#groupMenuHead').textContent = (home === '' && !q.gids.length ? 'Add ' : 'Move ') + (g1 ? '"' + g1.n + '"' : n === 1 ? nameOfLabel(S.sel[0]) || hex(S.colors[S.sel[0]]) : n + ' areas') + ' to';
    $('#groupMenuList').innerHTML = html.join('');
    groupMenu.hidden = false;
    var r = vp.getBoundingClientRect(), at = mouseAt || { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    groupMenu.style.left = clamp(at.x + 4, 8, Math.max(8, window.innerWidth - groupMenu.offsetWidth - 8)) + 'px';
    groupMenu.style.top = clamp(at.y + 4, 8, Math.max(8, window.innerHeight - groupMenu.offsetHeight - 8)) + 'px';
    groupMenu.querySelector('button:not(:disabled)').focus();
  }
  function closeGroupMenu() {
    if (groupMenu.hidden) return;
    groupMenu.hidden = true;
    vp.focus();   // so the page's keys work again
  }
  groupMenu.addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    closeGroupMenu();
    if (!groupById(b.dataset.to)) return;
    var q = selectionParts();
    moveToGroup(q.labs, q.gids, b.dataset.to);
  });
  groupMenu.addEventListener('keydown', function (e) {
    if (e.ctrlKey || e.metaKey) { closeGroupMenu(); return; }
    e.stopPropagation();   // these keys mean something else on the page
    var items = $$('#groupMenuList button:not(:disabled)'), i = items.indexOf(document.activeElement), k = e.key;
    if (k === 'Escape' || k === 'Tab' || (e.altKey && e.code === 'KeyG')) { e.preventDefault(); if (!e.repeat) closeGroupMenu(); }
    else if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); items[(i + (k === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus(); }
    else if (k === 'Home' || k === 'End') { e.preventDefault(); items[k === 'Home' ? 0 : items.length - 1].focus(); }
  });
  document.addEventListener('pointerdown', function (e) { if (!e.target.closest('#groupMenu')) closeGroupMenu(); }, true);
  window.addEventListener('resize', closeGroupMenu);

  /* Dragging rows of the list: onto a group (or an area in it) puts them in it, onto the Locked part takes
     areas out of their group, onto the Groups heading takes a group to the top level. Dragging a selected
     row takes the whole selection along. */
  (function () {
    var ul = $('#palette'), d = null;
    // where a drop here would go: { to: group or '', row: the row to light up }, or null
    var target = function (e) {
      var li = e.target.closest && e.target.closest('li');
      if (!d || !li) return null;
      var to = li.dataset.g || li.dataset.in || '';
      if (to) return { to: to, row: $('#palette li[data-g="' + to + '"]') || li };
      if (li.dataset.sec === 'groups') return d.gids.length ? { to: '', row: li } : null;
      if (li.dataset.sec === 'locked' || (li.dataset.l && isLockLabel(+li.dataset.l))) return { to: '', row: $('#palette li[data-sec="locked"]') };
      return null;
    };
    var light = function (row) { $$('#palette li.drop').forEach(function (n) { if (n !== row) n.classList.remove('drop'); }); if (row) row.classList.add('drop'); };
    ul.addEventListener('dragstart', function (e) {
      var li = e.target.closest && e.target.closest('li');
      if (!li || !(li.dataset.g || li.dataset.l) || (recol && recol.picking)) { e.preventDefault(); return; }
      var g = li.dataset.g, L = +li.dataset.l;
      if (g ? S.selG.indexOf(g) >= 0 : S.sel.indexOf(L) >= 0) {
        d = selectionParts();
        // an area inside a picked group: its row goes on its own
        if (!g && d.labs.indexOf(L) < 0) d = { gids: [], labs: [L] };
      } else d = g ? { gids: [g], labs: [] } : { gids: [], labs: [L] };
      d.ver = S.labVer;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-flater', '1');   // Firefox needs some data to drag
    });
    ul.addEventListener('dragover', function (e) {
      if (!d) return;
      var t = target(e);
      light(t && t.row);
      if (t) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }
    });
    ul.addEventListener('dragleave', function (e) { if (d && !ul.contains(e.relatedTarget)) light(null); });
    ul.addEventListener('drop', function (e) {
      var t = target(e), q = d;
      if (!q) return;
      e.preventDefault(); light(null); d = null;
      if (t && q.ver === S.labVer) moveToGroup(q.labs, q.gids, t.to);   // not if the page was re-flatted meanwhile
    });
    ul.addEventListener('dragend', function () { d = null; light(null); });
  })();

  // K: lock the selection, or unlock it when everything selected is already locked.
  function toggleLock() {
    if (!S.sel.length) { status('Select areas first, then press K to lock them'); return; }
    if (!lockSelected()) unlockSelected();
  }

  // Merging always locks the result: one undo step for the merge, one for the lock, so Ctrl+Z first
  // moves the merged area back to the generated colours.
  // select: leave the merged area selected (a merge of selected areas); the Merge tool leaves nothing selected
  function mergeAndLock(labs, pts, select) {
    var keep = labs[0], c = S.colors[keep] >>> 0, n = labs.length;
    var on = new Uint8Array(S.K + 1), lab = S.labels;
    labs.forEach(function (L) { on[L] = 1; });
    var mask = masksBy(function (p) { return on[lab[p]]; }).get(1);
    var oldIds = labs.map(lockIdOf).filter(Boolean);
    var fx = oldIds.some(function (id) { var e = lockEntry(id); return e && e.fx; });
    // a merged area keeps a locked area's name, whatever order the areas were picked in; with
    // several named ones, the first picked wins
    var nm = oldIds.map(function (id) { var e = lockEntry(id); return (e && e.n) || ''; }).filter(Boolean)[0];
    var gr = oldIds.map(groupOfLock).filter(Boolean)[0];   // and the first group, the same way
    selectLocks([]);
    commit(function (ed) { ed.merges.push(pts); }, false);
    if (!mask) return;
    var id = addMask(mask);
    commit(function (ed) {
      ed.locks = ed.locks.filter(function (lk) { return oldIds.indexOf(lk.id) < 0; });
      var e = { id: id, c: c };
      if (fx) e.fx = 1;
      if (nm) e.n = nm;
      if (gr) e.g = gr;
      ed.locks.push(e);
    }, false);
    if (select) selectLocks([id]);
    status('Merged ' + n + ' areas into ' + hex(c) + ' and locked it');
  }

  // Cut the `mark` pixels out of the locked areas under them (all but keepId). Nothing is worked out
  // again in a locked area: whatever is left of it stays one locked area with its colour and name, even
  // when the cut leaves it in several pieces. Returns { swap: lock id -> what replaces it (null when
  // nothing is left) }; put it into a list of locks with swapLocks.
  function carveLocks(mark, keepId) {
    var N = S.N, hit = new Set(), swap = new Map(), p;
    for (p = 0; p < N; p++) if (mark[p]) { var id0 = lockAt(p); if (id0 && id0 !== keepId) hit.add(id0); }
    hit.forEach(function (id) {
      var old = lockEntry(id) || {}, runs = [];
      eachRun(S.masks.get(id), function (q) {
        if (mark[q]) return;
        var n = runs.length;
        if (n && runs[n - 2] + runs[n - 1] === q) runs[n - 1]++; else runs.push(q, 1);
      });
      if (!runs.length) { swap.set(id, null); return; }
      var e = { id: addMask(Uint32Array.from(runs)), c: old.c >>> 0 };
      if (old.fx) e.fx = 1;
      if (old.n) e.n = old.n;
      if (old.g) e.g = old.g;
      swap.set(id, e);
    });
    return { swap: swap };
  }
  // The locks with the carved ones replaced in place (so the Locked list keeps its order); drop: an id to leave out.
  function swapLocks(locks, cv, drop) {
    var out = [];
    locks.forEach(function (lk) {
      if (lk.id === drop) return;
      if (!cv.swap.has(lk.id)) { out.push(lk); return; }
      var r = cv.swap.get(lk.id);
      if (r) out.push(r);
    });
    return out;
  }

  // Locked areas under a gap line or eraser stroke (or at a seed) are re-flatted when the new flat comes.
  function locksUnderStroke(st) {
    var ids = new Set();
    if (!S.lockOf) return [];
    stampStroke(st, function (p) { var id = lockAt(p); if (id) ids.add(id); });
    return Array.from(ids);
  }
  function relockLater(ids) {
    ids = ids.filter(function (id) { var e = lockEntry(id); return e && !e.fx; });   // lasso-made areas keep their shape
    if (ids.length) S.pendingRelock = { ids: ids, key: strokesKey() };
  }

  // Work locked areas out again inside their own outline from the new flat (merges and lassos included):
  // pieces smaller than Smallest area join a neighbouring piece, each piece is locked again, and the
  // piece that covers most of an old locked area keeps its colour. Not an undo step of its own: it
  // belongs to the gap line or seed that caused it.
  function relock(ids, lab, find) {
    var locks = S.edits.locks, N = S.N, w = S.w, idx = [];
    ids.forEach(function (id) { for (var k = 0; k < locks.length; k++) if (locks[k].id === id && S.masks.has(id)) idx.push(k); });
    if (!idx.length) return;
    var inR = new Int32Array(N);
    idx.forEach(function (k, j) { eachRun(S.masks.get(locks[k].id), function (p) { inR[p] = j + 1; }); });
    // a piece is what one area of the new flat covers of one old locked area, islands and all: a merge
    // of areas that do not touch stays one piece, and separate locked areas are never joined
    var comp = new Int32Array(N), sizes = [0], nc = 0, keyOf = new Map();
    for (var s0 = 0; s0 < N; s0++) {
      if (!inR[s0]) continue;
      var key0 = find(lab[s0]) * 65536 + inR[s0], g = keyOf.get(key0);
      if (!g) { g = ++nc; keyOf.set(key0, g); sizes.push(0); }
      comp[s0] = g; sizes[g]++;
    }
    var minR = S.params.minRegion, big = new Uint8Array(nc + 1), largest = 1, c;
    for (c = 1; c <= nc; c++) { if (sizes[c] >= minR) big[c] = 1; if (sizes[c] > sizes[largest]) largest = c; }
    big[largest] = 1;
    var votes = new Map();
    for (var i = 0; i < N; i++) {
      var ci = comp[i]; if (!ci || big[ci]) continue;
      var xi = i % w;
      [xi > 0 ? i - 1 : -1, xi < w - 1 ? i + 1 : -1, i - w, i + w].forEach(function (j2) {
        if (j2 < 0 || j2 >= N || !comp[j2] || !big[comp[j2]]) return;
        var m = votes.get(ci) || new Map(); votes.set(ci, m);
        m.set(comp[j2], (m.get(comp[j2]) || 0) + 1);
      });
    }
    var to = new Int32Array(nc + 1);
    for (c = 1; c <= nc; c++) to[c] = big[c] ? c : largest;
    votes.forEach(function (m, ci2) { var bn = 0; m.forEach(function (v, cj) { if (v > bn) { bn = v; to[ci2] = cj; } }); });
    // which old locked area each final piece overlaps most: that one hands over its colour
    var over = new Map();
    for (i = 0; i < N; i++) {
      if (!comp[i]) continue;
      var key = to[comp[i]] * 65536 + inR[i];
      over.set(key, (over.get(key) || 0) + 1);
    }
    var pairs = [];
    over.forEach(function (n, key) { pairs.push([n, Math.floor(key / 65536), key % 65536]); });
    pairs.sort(function (a, b) { return b[0] - a[0]; });
    var colOf = new Map(), nameOf = new Map(), grpOf = new Map(), usedOld = new Set();
    pairs.forEach(function (pr) {
      if (!grpOf.has(pr[1])) grpOf.set(pr[1], locks[idx[pr[2] - 1]].g);   // every piece stays in the group
      if (colOf.has(pr[1]) || usedOld.has(pr[2])) return;
      var old = locks[idx[pr[2] - 1]];
      colOf.set(pr[1], old.c >>> 0); usedOld.add(pr[2]);
      if (old.n) nameOf.set(pr[1], old.n);
    });
    var pal = allColors();
    var ms = masksBy(function (p) { return comp[p] ? to[comp[p]] : 0; }), fresh = [];
    ms.forEach(function (rle, piece) {
      var cc = colOf.get(piece);
      if (cc == null) { cc = freshColor(pal, []); pal = Uint32Array.from(Array.prototype.slice.call(pal).concat([cc])); }
      var e = { id: addMask(rle), c: cc };
      if (nameOf.has(piece)) e.n = nameOf.get(piece);
      if (grpOf.get(piece)) e.g = grpOf.get(piece);
      fresh.push(e);
    });
    var first = Math.min.apply(null, idx), out = [];
    locks.forEach(function (lk, k) {
      if (k === first) fresh.forEach(function (e) { out.push(e); });
      if (idx.indexOf(k) < 0) out.push(lk);
    });
    S.edits.locks = out;
    afterFlatNote = 'Re-flatted ' + (idx.length === 1 ? 'a locked area' : idx.length + ' locked areas') + ' and locked ' + (fresh.length === 1 ? 'it' : 'the ' + fresh.length + ' pieces') + ' again';
  }

  function computeRegions() {
    var K = S.K, lab = S.labels, w = S.w, h = S.h;
    var area = new Float64Array(K + 1), x0 = new Int32Array(K + 1).fill(w), y0 = new Int32Array(K + 1).fill(h), x1 = new Int32Array(K + 1).fill(-1), y1 = new Int32Array(K + 1).fill(-1);
    for (var y = 0, i = 0; y < h; y++) {
      for (var x = 0; x < w; x++, i++) {
        var L = lab[i];
        area[L]++;
        if (x < x0[L]) x0[L] = x;
        if (x > x1[L]) x1[L] = x;
        if (y < y0[L]) y0[L] = y;
        y1[L] = y;
      }
    }
    var regs = [];
    for (var L2 = 1; L2 <= K; L2++) {
      if (!area[L2]) continue;
      regs.push({ label: L2, area: area[L2], color: S.colors[L2], bbox: [x0[L2], y0[L2], x1[L2], y1[L2]] });
    }
    regs.sort(function (a, b) { return b.area - a.area; });
    S.regions = regs;
    S.regionByLabel = new Int32Array(K + 1).fill(-1);
    regs.forEach(function (r, idx) { S.regionByLabel[r.label] = idx; });
    S.sel = S.sel.filter(function (L) { return L <= K && S.regionByLabel[L] >= 0; });
  }

  function labelAt(x, y) {
    if (!S.labels) return 0;
    x = Math.floor(x); y = Math.floor(y);
    if (x < 0 || y < 0 || x >= S.w || y >= S.h) return 0;
    return S.labels[y * S.w + x];
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                          */
  /* ------------------------------------------------------------------ */
  function abgr(c) { return (0xFF000000 | (c & 255) << 16 | (c & 0xFF00) | (c >> 16 & 255)) >>> 0; }
  function hex(c) { return '#' + (c >>> 0).toString(16).padStart(6, '0').toUpperCase(); }

  function renderFlat() {
    var ctx = cFlat.getContext('2d');
    if (!S.labels) { ctx.clearRect(0, 0, S.w, S.h); return; }
    var K = S.K, lut = new Uint32Array(K + 1);
    for (var l = 1; l <= K; l++) lut[l] = abgr(S.colors[l]);
    var img = ctx.createImageData(S.w, S.h), u = new Uint32Array(img.data.buffer), lab = S.labels;
    for (var i = 0; i < S.N; i++) u[i] = lut[lab[i]];
    ctx.putImageData(img, 0, 0);
  }

  function renderHighlight() {
    var ctx = cHi.getContext('2d');
    clearSvg('bbox');
    if (!S.sel.length || !S.labels) { ctx.clearRect(0, 0, S.w, S.h); cHi.style.display = 'none'; return; }
    var img = ctx.createImageData(S.w, S.h), u = new Uint32Array(img.data.buffer), lab = S.labels;
    var on = new Uint8Array(S.K + 1);
    S.sel.forEach(function (L) { on[L] = 1; });
    var DIM = 0xD8282828; // dark grey veil over every other area
    for (var i = 0; i < S.N; i++) u[i] = on[lab[i]] ? 0 : DIM;
    ctx.putImageData(img, 0, 0);
    cHi.style.display = '';
    // one outline around the whole selection: touching areas share it, separate ones get their own
    var bb = [S.w, S.h, -1, -1];
    S.sel.forEach(function (L) {
      var r = S.regions[S.regionByLabel[L]]; if (!r) return;
      bb[0] = Math.min(bb[0], r.bbox[0]); bb[1] = Math.min(bb[1], r.bbox[1]);
      bb[2] = Math.max(bb[2], r.bbox[2]); bb[3] = Math.max(bb[3], r.bbox[3]);
    });
    var d = bb[2] >= 0 ? outlinePath(on, bb) : '';
    if (d) {
      ['ants-base', 'ants'].forEach(function (cls) {
        var path = document.createElementNS(SVGNS, 'path');
        path.setAttribute('class', cls + ' svg-bbox');
        path.setAttribute('d', d);
        svg.appendChild(path);
      });
      scaleSvg();
      if (!antsRaf) antsRaf = requestAnimationFrame(animateAnts);
    }
  }

  // Outline along pixel edges of the areas marked in `on` (indexed by label), as an SVG path:
  // outer edges and holes of every separate piece, but no lines between selected areas that touch.
  function outlinePath(on, b) {
    var lab = S.labels;
    return outlineWhere(function (i) { return on[lab[i]]; }, b);
  }
  // Outline of the pixels inside(i) says are in, within the box b = [x0, y0, x1, y1].
  function outlineWhere(inside, b) {
    var w = S.w, h = S.h, W1 = w + 1, out = new Map();
    var add = function (a, c) {
      var e = out.get(a);
      if (e === undefined) out.set(a, c);
      else if (typeof e === 'number') out.set(a, [e, c]);
      else e.push(c);
    };
    for (var y = b[1]; y <= b[3]; y++) {
      for (var x = b[0], i = y * w + x; x <= b[2]; x++, i++) {
        if (!inside(i)) continue;
        if (y === 0 || !inside(i - w)) add(y * W1 + x, y * W1 + x + 1);
        if (x === w - 1 || !inside(i + 1)) add(y * W1 + x + 1, (y + 1) * W1 + x + 1);
        if (y === h - 1 || !inside(i + w)) add((y + 1) * W1 + x + 1, (y + 1) * W1 + x);
        if (x === 0 || !inside(i - 1)) add((y + 1) * W1 + x, y * W1 + x);
      }
    }
    var take = function (v) {
      var e = out.get(v);
      if (typeof e === 'number') { out.delete(v); return e; }
      var n = e.pop();
      if (e.length === 1) out.set(v, e[0]);
      return n;
    };
    var parts = [], starts = Array.from(out.keys());
    for (var s = 0; s < starts.length; s++) {
      var start = starts[s];
      while (out.has(start)) {
        var v = start, px = v % W1, py = (v - px) / W1, seg = ['M' + px + ' ' + py], pdx = 0, pdy = 0;
        do {
          var n = take(v), nx = n % W1, ny = (n - nx) / W1, dx = nx - px, dy = ny - py;
          if (dx === pdx && dy === pdy) seg[seg.length - 1] = 'L' + nx + ' ' + ny; // extend straight run
          else seg.push('L' + nx + ' ' + ny);
          pdx = dx; pdy = dy; px = nx; py = ny; v = n;
        } while (v !== start);
        parts.push(seg.join('') + 'Z');
      }
    }
    return parts.join('');
  }

  var antsRaf = 0;
  function animateAnts(t) {
    var ants = $$('#overlay .ants');
    if (!ants.length) { antsRaf = 0; return; }
    ants.forEach(function (a) { a.style.strokeDashoffset = -((t / 60) % 8) / S.view.z; }); // 8 screen px per cycle
    antsRaf = requestAnimationFrame(animateAnts);
  }

  function clearSvg(kind) {
    $$('#overlay .svg-' + kind).forEach(function (n) { n.remove(); });
  }

  function hasBarrier() {
    for (var i = 0; i < S.edits.strokes.length; i++) if (S.edits.strokes[i].kind === 'barrier') return true;
    return false;
  }

  // Rasterise the gap-line strokes into S.barrier (hard-edged discs, no anti-aliasing).
  function rasterizeBarrier() {
    var m = S.barrier;
    m.fill(0);
    S.edits.strokes.forEach(function (st) {
      var val = st.kind === 'barrier' ? 1 : 0;
      stampStroke(st, function (p) { m[p] = val; });
    });
  }
  // Every pixel a stroke covers (hard-edged discs along it).
  function stampStroke(st, cb) {
    var w = S.w, h = S.h, r = st.size / 2, pts = st.pts, offs = disc(r);
    var stamp = function (cx, cy) {
      cx = Math.round(cx); cy = Math.round(cy);
      for (var k = 0; k < offs.length; k += 2) {
        var x = cx + offs[k], y = cy + offs[k + 1];
        if (x >= 0 && y >= 0 && x < w && y < h) cb(y * w + x);
      }
    };
    if (pts.length === 2) stamp(pts[0], pts[1]);
    for (var i = 2; i < pts.length; i += 2) {
      var ax = pts[i - 2], ay = pts[i - 1], bx = pts[i], by = pts[i + 1];
      var n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / Math.max(0.5, r * 0.5)));
      for (var t = 0; t <= n; t++) stamp(ax + (bx - ax) * t / n, ay + (by - ay) * t / n);
    }
  }
  function disc(r) {
    var out = [], R = Math.ceil(r);
    if (r <= 0.5) return [0, 0];
    for (var dy = -R; dy <= R; dy++) for (var dx = -R; dx <= R; dx++) if (dx * dx + dy * dy <= r * r + 0.25) out.push(dx, dy);
    return out;
  }

  function renderGuides() {
    var ctx = cGuide.getContext('2d');
    if (!S.N) return;
    rasterizeBarrier();
    var img = ctx.createImageData(S.w, S.h), u = new Uint32Array(img.data.buffer), m = S.barrier;
    var RED = abgr(0xFF2E4D);
    for (var i = 0; i < S.N; i++) if (m[i]) u[i] = RED;
    ctx.putImageData(img, 0, 0);
    clearSvg('seed');
    S.edits.seeds.forEach(function (p) {
      var c = document.createElementNS(SVGNS, 'circle');
      c.setAttribute('class', 'seedmark svg-seed');
      c.setAttribute('cx', p[0] + 0.5); c.setAttribute('cy', p[1] + 0.5);
      svg.appendChild(c);
    });
    scaleSvg();
  }

  function scaleSvg() {
    var z = S.view.z;
    $$('#overlay .svg-bbox').forEach(function (n) {
      n.style.strokeWidth = 1.5 / z;
      if (n.classList.contains('ants')) n.style.strokeDasharray = (4 / z) + ' ' + (4 / z);
    });
    $$('#overlay .seedmark').forEach(function (n) { n.setAttribute('r', 5 / z); n.style.strokeWidth = 1.5 / z; });
    $$('#overlay .mergepath').forEach(function (n) { n.style.strokeWidth = 3 / z; });
    $$('#overlay .svg-fillprev').forEach(function (n) {
      n.style.strokeWidth = 1.5 / z;
      if (n.classList.contains('ants')) n.style.strokeDasharray = (4 / z) + ' ' + (4 / z);
    });
    scaleLasso();
    var bc = $('#overlay .brushcur'); if (bc) { bc.style.strokeWidth = 1 / z; if (bc.classList.contains('erase')) bc.style.strokeDasharray = (3 / z) + ' ' + (2 / z); }
  }

  /* ------------------------------------------------------------------ */
  /* Palette                                                            */
  /* ------------------------------------------------------------------ */
  function renderPalette() {
    var ul = $('#palette');
    var regs = S.regions;
    $('#palCount').textContent = regs.length ? regs.length + ' colours' : '0';
    if (!regs.length) { ul.innerHTML = ''; $('#palStats').textContent = S.gray ? 'Generating…' : 'Open an ink page to start.'; return; }
    var smallest = regs[regs.length - 1].area;
    $('#palStats').textContent = 'Every colour is used by exactly one area. Smallest area: ' + fmt(smallest) + ' px². Click to highlight, Shift-click to select several, double-click to zoom. Click a lock to lock or unlock; click a locked colour square to change the colour; double-click a locked code (or press F2) to name it. Ctrl+G groups the selection; Alt+G moves it to an existing group.';
    var html = [], locked = [], free = [], T = groupTree();
    regs.forEach(function (r) { if (!isLockLabel(r.label)) free.push(r); else if (!groupOfLock(lockIdOf(r.label))) locked.push(r); });
    var pad = function (depth) { return ' style="padding-left:' + (8 + Math.min(depth, 8) * 14) + 'px"'; };
    var row = function (r, lk, g, depth) {
      var hx = hex(r.color), nm = lk ? nameOfLabel(r.label) : '';
      var btn = lk ? '<button type="button" class="lk-btn" data-act="unlock" title="Unlock ' + hx + (g ? ' and take it out of its group' : '') + '">' + LOCK_ICON + '</button>'
        : '<button type="button" class="lk-btn ghost" data-act="lock" title="Lock ' + hx + '">' + LOCK_ICON + '</button>';
      html.push('<li draggable="true" data-l="' + r.label + '"' + (g ? ' data-in="' + g + '"' + pad(depth) : '') + (nm ? ' title="' + esc(nm) + '"' : '') + '>' + (lk ? '<button type="button" class="sw" data-act="recolor" title="Change ' + hx + '" aria-label="Change ' + hx + '" style="background:' + hx + '"></button>' : '<span class="sw" style="background:' + hx + '"></span>') + '<span class="hex">' + hx + btn + (nm ? '<span class="nm">' + esc(nm) + '</span>' : '') + '</span><span class="px">' + fmt(r.area) + ' px²</span></li>');
    };
    var branch = function (g, depth) {
      var shut = S.closed.has(g.id), n = (T.all.get(g.id) || []).length, nm = esc(g.n);
      html.push('<li class="grp" draggable="true" data-g="' + esc(g.id) + '"' + pad(depth) + ' title="' + nm + '">' +
        '<button type="button" class="tw' + (shut ? '' : ' open') + '" aria-expanded="' + !shut + '" aria-label="' + (shut ? 'Open ' : 'Close ') + nm + '"><svg viewBox="0 0 8 8" width="8" height="8" aria-hidden="true"><path d="M2 0.5l4 3.5-4 3.5z" fill="currentColor"/></svg></button>' +
        '<span class="gn">' + nm + '</span>' +
        '<button type="button" class="ungrp" title="Ungroup: what is inside moves up one level" aria-label="Ungroup ' + nm + '"><svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true"><path d="M1 1l8 8M9 1L1 9" stroke="currentColor" stroke-width="1.5"/></svg></button>' +
        '<span class="px">' + (n ? fmt(n) + (n === 1 ? ' area' : ' areas') : 'empty') + '</span></li>');
      if (shut) return;
      (T.kids.get(g.id) || []).forEach(function (k) { branch(k, depth + 1); });
      (T.areas.get(g.id) || []).forEach(function (L) { row(regs[S.regionByLabel[L]], true, g.id, depth + 1); });
    };
    var top = T.kids.get('') || [];
    if (top.length) {
      html.push('<li class="pal-sec" data-sec="groups">Groups<span>' + S.edits.groups.length + '</span></li>');
      top.forEach(function (g) { branch(g, 0); });
    }
    html.push('<li class="pal-sec" data-sec="locked">' + LOCK_ICON + (top.length ? 'Locked, no group' : 'Locked') + '<span>' + locked.length + '</span></li>');
    if (!locked.length && !top.length) html.push('<li class="pal-empty">Nothing locked yet. Point at a colour below and click its lock, or select areas and press <kbd>K</kbd>; merges and lassos lock themselves.</li>');
    locked.forEach(function (r) { row(r, true); });
    html.push('<li class="pal-sec">Generated<span>' + free.length + '</span></li>');
    free.forEach(function (r) { row(r, false); });
    ul.innerHTML = html.join('');
    updateSelectionUi();
  }
  function fmt(n) { return Math.round(n).toLocaleString(); }
  var LOCK_ICON = '<svg class="lk" viewBox="0 0 10 12" aria-label="locked"><path d="M2.5 5V3.5a2.5 2.5 0 0 1 5 0V5" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="1" y="5" width="8" height="6.5" rx="1.2" fill="currentColor"/></svg>';

  // L = 0 clears. add (Shift-click) toggles L in a multi-selection; otherwise L becomes the only selection
  // (clicking the only selected area again deselects it).
  function select(L, scrollList, add) {
    var i = S.sel.indexOf(L);
    if (!add) S.selG = [];
    if (!L) S.sel = [];
    else if (add) { if (i >= 0) S.sel.splice(i, 1); else S.sel.push(L); }
    else S.sel = (i >= 0 && S.sel.length === 1) ? [] : [L];
    updateSelectionUi();
    if (L && S.sel.indexOf(L) >= 0 && scrollList) {
      openGroups(groupOfLock(lockIdOf(L)));   // its row shows even when its group was closed
      var li = $('#palette li[data-l="' + L + '"]');
      if (li) li.scrollIntoView({ block: 'nearest' });
    }
    renderHighlight();
  }
  function updateSelectionUi() {
    hp = null;
    var T = groupTree(), on = new Set(S.sel);
    var whole = function (id) { var a = T.all.get(id); return !!a && a.length > 0 && a.every(function (L) { return on.has(L); }); };
    S.selG = S.selG.filter(whole);
    $$('#palette li.sel').forEach(function (li) { li.classList.remove('sel'); });
    S.sel.forEach(function (L) { var li = $('#palette li[data-l="' + L + '"]'); if (li) li.classList.add('sel'); });
    $$('#palette li[data-g]').forEach(function (li) { if (whole(li.dataset.g)) li.classList.add('sel'); });
    updateSelWidget();
  }

  /* The selection panel: floats over the page while areas are selected, with the selection's size,
     Merge (two or more), Lock or Unlock, Deselect, and their keys. Drag it by its top line; it stays
     inside the page area, and its place is remembered in this browser. */
  var SELW_KEY = 'flater.selWidget';
  var selWPos = (function () { try { var p = JSON.parse(localStorage.getItem(SELW_KEY)); return p && isFinite(p.x) && isFinite(p.y) ? p : null; } catch (e) { return null; } })();
  function updateSelWidget() {
    var w = $('#selWidget'), n = S.sel.length;
    if (!n) { w.hidden = true; return; }
    var area = 0, nLocked = 0;
    S.sel.forEach(function (L) { var r = S.regions[S.regionByLabel[L]]; if (r) area += r.area; if (isLockLabel(L)) nLocked++; });
    // one area: its name, or its colour code; several: how many
    var one = n === 1 ? S.regions[S.regionByLabel[S.sel[0]]] : null;
    var g1 = pickedGroup();
    $('#selWCount').textContent = g1 ? g1.n : one ? (nameOfLabel(S.sel[0]) || hex(one.color)) : n + ' areas';
    $('#selWInfo').textContent = (g1 ? n + (n === 1 ? ' area · ' : ' areas · ') : '') + fmt(area) + ' px²' + (nLocked ? ' · ' + (n === 1 ? 'locked' : nLocked === n ? 'all locked' : nLocked + ' locked') : '');
    $('#selWMerge').hidden = n < 2;
    // the same as K: Lock while any is unlocked, Unlock once all are locked
    $('#selWLock').hidden = nLocked === n;
    $('#selWUnlock').hidden = nLocked < n;
    $('#selWUngroup').hidden = !S.selG.length;
    w.hidden = false;
    placeSelWidget(selWPos);   // its width changes with what it shows, so keep it inside
  }
  // Put the panel at p (px from the page area's top-left corner), kept inside the page area.
  // Without p it goes to the top-right corner.
  function placeSelWidget(p) {
    var w = $('#selWidget'); if (w.hidden) return null;
    var vr = vp.getBoundingClientRect(), ow = w.offsetWidth, oh = w.offsetHeight;
    if (!p) p = { x: vr.width - ow - 12, y: 12 };
    var x = clamp(p.x, 0, Math.max(0, vr.width - ow)), y = clamp(p.y, 0, Math.max(0, vr.height - oh));
    w.style.left = (vr.left + x) + 'px';
    w.style.top = (vr.top + y) + 'px';
    return { x: x, y: y };
  }
  (function () {
    var w = $('#selWidget'), head = $('#selWHead'), d = null;
    head.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || e.target.closest('button')) return;
      var r = w.getBoundingClientRect(), vr = vp.getBoundingClientRect();
      d = { sx: e.clientX, sy: e.clientY, x: r.left - vr.left, y: r.top - vr.top, at: null };
      head.setPointerCapture(e.pointerId);
      w.classList.add('dragging');
      e.preventDefault();
    });
    head.addEventListener('pointermove', function (e) {
      if (d) d.at = placeSelWidget({ x: d.x + e.clientX - d.sx, y: d.y + e.clientY - d.sy });
    });
    var end = function () {
      if (!d) return;
      if (d.at) { selWPos = d.at; try { localStorage.setItem(SELW_KEY, JSON.stringify(selWPos)); } catch (e) {} }
      d = null;
      w.classList.remove('dragging');
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
    window.addEventListener('resize', function () { placeSelWidget(selWPos); });
    var act = function (id, fn) { $(id).addEventListener('click', function () { fn(); this.blur(); }); };
    act('#selWMerge', mergeSelected);
    act('#selWLock', lockSelected);
    act('#selWUnlock', unlockSelected);
    act('#selWGroup', groupSelected);
    act('#selWUngroup', ungroupSelected);
    act('#selWClose', deselectAll);
  })();
  /* Naming: double-click a locked colour in the list, or press F2 with one locked area selected.
     The name is typed in place: Enter or a click elsewhere keeps it, Esc leaves it as it was, and an
     empty box removes the name. */
  function startRename(L) {
    var li = $('#palette li[data-l="' + L + '"]');
    if (!li || !isLockLabel(L)) return;
    if (li.querySelector('.nm-edit')) { li.querySelector('.nm-edit').focus(); return; }
    editName(li, li.querySelector('.nm'), li.querySelector('.hex'), nameOfLabel(L), function (v) { return nameLock(L, v); });
    status('Type a name and press Enter; Esc leaves it as it was, an empty name removes it');
  }
  // Type a name in place of nmEl (or at the end of `into`). keep(name) returns true when it redrew the list.
  function editName(li, nmEl, into, value, keepIt) {
    li.scrollIntoView({ block: 'nearest' });
    var box = document.createElement('input');
    box.className = 'nm-edit';
    box.type = 'text';
    box.maxLength = 60;
    box.placeholder = 'Name';
    box.spellcheck = false;
    box.autocomplete = 'off';
    box.value = value;
    li.draggable = false;   // so the mouse can select text in the box
    if (nmEl) nmEl.replaceWith(box); else into.appendChild(box);
    var done = false;
    var finish = function (keep) {
      if (done) return;
      done = true;
      if (!(keep && keepIt(box.value))) renderPalette();   // a new name redraws the list itself
    };
    box.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    });
    box.addEventListener('blur', function () { finish(true); });
    box.focus(); box.select();
  }
  function focusName() {
    var g = pickedGroup();
    if (g) { renameGroup(g.id); return; }
    if (S.sel.length !== 1 || !isLockLabel(S.sel[0])) { status(S.sel.length === 1 ? 'Lock the area first (K, or the lock in the colour list), then name it' : 'Select one locked area to name it'); return; }
    startRename(S.sel[0]);
  }

  // A pixel deep inside area L: the middle of its longest horizontal run. Merges are stored as points,
  // so a central point keeps finding the same area after the page is re-flatted.
  function innerPoint(L) {
    var r = S.regions[S.regionByLabel[L]], b = r.bbox, lab = S.labels, w = S.w, best = -1, pt = null;
    for (var y = b[1]; y <= b[3]; y++) {
      var run = 0;
      for (var x = b[0], i = y * w + x; x <= b[2] + 1; x++, i++) {
        if (x <= b[2] && lab[i] === L) { run++; continue; }
        if (run > best) { best = run; pt = [x - 1 - (run >> 1), y]; }
        run = 0;
      }
    }
    return pt;
  }
  function mergeSelected() {
    if (S.sel.length < 2 || !S.labels) return;
    var labs = S.sel.slice();
    mergeAndLock(labs, labs.map(innerPoint).filter(Boolean), true);
  }
  $('#palette').addEventListener('click', function (e) {
    var li = e.target.closest('li'); if (!li) return;
    if (e.target.closest('.nm-edit')) return;
    if (li.dataset.g) {
      if (recol && recol.picking) return;
      if (e.target.closest('.tw')) toggleGroup(li.dataset.g);
      else if (e.target.closest('.ungrp')) { if (e.detail < 2) ungroup([li.dataset.g]); }
      else selectGroup(li.dataset.g, e.shiftKey);
      return;
    }
    if (!li.dataset.l) return;
    var L = +li.dataset.l, act = e.target.closest('.lk-btn'), sw = e.target.closest('button.sw');
    if (recol && recol.picking) { takeRecolor(L); return; }
    if (sw) { if (e.detail < 2) openRecolor(L, sw); return; }
    if (act) {
      // the lock on a row locks or unlocks just that colour (a second click of a double-click is ignored)
      if (e.detail > 1) return;
      S.sel = [L]; S.selG = []; updateSelectionUi();
      if (act.dataset.act === 'lock') lockSelected(); else unlockSelected();
      return;
    }
    select(L, false, e.shiftKey);
  });
  $('#palette').addEventListener('dblclick', function (e) {
    var li = e.target.closest('li'); if (!li) return;
    if (e.target.closest('.lk-btn, .nm-edit, button.sw, .tw, .ungrp')) return;
    if (li.dataset.g) {
      if (S.selG.indexOf(li.dataset.g) < 0) selectGroup(li.dataset.g);
      if (e.target.closest('.gn')) renameGroup(li.dataset.g); else if (S.sel.length) zoomToSelection();
      return;
    }
    if (!li.dataset.l) return;
    var L = +li.dataset.l;
    // double-click the colour code or name of a locked colour to name it; elsewhere it zooms
    if (isLockLabel(L) && e.target.closest('.hex')) { if (S.sel.indexOf(L) < 0) select(L, false); startRename(L); return; }
    if (S.sel.indexOf(L) < 0) select(L, false);
    zoomToRegion(L);
  });

  function zoomToRegion(L) {
    var r = S.regions[S.regionByLabel[L]]; if (r) zoomToBox(r.bbox);
  }
  function zoomToSelection() {
    var b = [S.w, S.h, -1, -1];
    S.sel.forEach(function (L) {
      var q = S.regions[S.regionByLabel[L]].bbox;
      b = [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])];
    });
    zoomToBox(b);
  }
  function zoomToBox(b) {
    var bw = b[2] - b[0] + 1, bh = b[3] - b[1] + 1;
    var vw = vp.clientWidth, vh = vp.clientHeight;
    var z = clamp(Math.min(vw / (bw * 2.2), vh / (bh * 2.2)), 0.05, 16);
    S.view.z = z;
    S.view.tx = vw / 2 - (b[0] + bw / 2) * z;
    S.view.ty = vh / 2 - (b[1] + bh / 2) * z;
    applyView();
  }

  /* ------------------------------------------------------------------ */
  /* View                                                               */
  /* ------------------------------------------------------------------ */
  function applyView() {
    var v = S.view;
    stage.style.transform = 'translate(' + v.tx + 'px,' + v.ty + 'px) scale(' + v.z + ')';
    $('#zoomOut').textContent = Math.round(v.z * 1000) / 10 + '%';
    scaleSvg();
  }
  function fit() {
    if (!S.w) return;
    S.view = fitted();
    applyView();
  }
  function fitted() {
    var vw = vp.clientWidth, vh = vp.clientHeight;
    var z = Math.max(0.03, Math.min((vw - 40) / S.w, (vh - 40) / S.h));
    return { z: z, tx: (vw - S.w * z) / 2, ty: (vh - S.h * z) / 2 };
  }
  /* Full screen (Tab): hides the panels and bars. The page stays where it is on the screen, or is
     fitted again when it was fitted. Esc is left alone, since it cancels a lasso. */
  function toggleFull() {
    if (!S.w) return;
    var a = vp.getBoundingClientRect(), f = fitted(), v = S.view;
    var wasFit = Math.abs(f.z - v.z) < 1e-6 && Math.abs(f.tx - v.tx) < 1 && Math.abs(f.ty - v.ty) < 1;
    closeHelp(); closeRecolor(true);
    vp.focus();   // also finishes a name being typed
    var on = document.body.classList.toggle('full'), b = vp.getBoundingClientRect();
    if (wasFit) fit();
    else { v.tx += a.left - b.left; v.ty += a.top - b.top; applyView(); }
    placeSelWidget(selWPos);
    if (!on) hideToast();
    status(on ? 'Full screen: press Tab to bring the panels back' : 'Panels back');
  }
  $('#btnFull').addEventListener('click', toggleFull);
  function zoomAt(factor, cx, cy) {
    var v = S.view, nz = clamp(v.z * factor, 0.03, 40);
    factor = nz / v.z;
    v.tx = cx - (cx - v.tx) * factor;
    v.ty = cy - (cy - v.ty) * factor;
    v.z = nz;
    applyView();
  }
  function applyViewMode() {
    var m = S.viewMode;
    // "both" = flat with the original, uncleaned ink multiplied on top
    cOrig.style.visibility = (m === 'orig' || m === 'both') ? 'visible' : 'hidden';
    cOrig.classList.toggle('over-flat', m === 'both');
    cOrig.style.opacity = m === 'both' ? $('#inkOpacity').value / 100 : 1;
    cFlat.style.visibility = (m === 'both' || m === 'flat') ? 'visible' : 'hidden';
    cInk.style.visibility = m === 'ink' ? 'visible' : 'hidden';
    cInk.style.opacity = 1;
    var g = $('#showGuides').checked;
    cGuide.style.visibility = g ? 'visible' : 'hidden';
    $$('#overlay .seedmark').forEach(function (n) { n.style.display = g ? '' : 'none'; });
    $$('#viewMode button').forEach(function (b) { b.classList.toggle('on', b.dataset.view === m); });
  }
  $$('#viewMode button').forEach(function (b) {
    b.addEventListener('click', function () { S.viewMode = b.dataset.view; applyViewMode(); });
  });
  var VIEW_NAMES = { both: 'Flat + original ink', flat: 'Flat', ink: 'Clean ink', orig: 'Original' };
  function setView(m) {
    if (S.viewMode === m) return;
    S.viewMode = m; applyViewMode();
    status('View: ' + VIEW_NAMES[m]);
  }
  /* A view key tapped switches the view. Held for HOLD_MS or longer, the view lasts only while
     the key is down: letting go brings back the view from before. Nothing else changes, so any
     tool, a lasso being drawn and a waiting selection carry on as they were. */
  var HOLD_MS = 300;
  var peek = null;   // { back: view to go back to, held: [{ code, key, view, t }] }
  function viewKeyDown(e, view) {
    if (e.repeat) return;
    if (!peek) peek = { back: S.viewMode, held: [] };
    var code = e.code || e.key;
    peek.held = peek.held.filter(function (h) { return h.code !== code; });
    var h = { code: code, key: e.key.toUpperCase(), view: view, t: Date.now() };
    peek.held.push(h);
    setView(view);
    setTimeout(function () {
      if (!peek || peek.held.indexOf(h) < 0 || peek.back === view) return;
      markBackView(peek.back);
      status(VIEW_NAMES[view] + ' while ' + h.key + ' is held: let go to go back to ' + VIEW_NAMES[peek.back]);
    }, HOLD_MS);
  }
  function viewKeyUp(code, all) {
    if (!peek) return;
    var h = null;
    peek.held = peek.held.filter(function (x) { if (x.code === code || all) { h = x; return false; } return true; });
    if (!h) return;
    if (peek.held.length) { setView(peek.held[peek.held.length - 1].view); return; }
    var back = peek.back;
    peek = null;
    markBackView(null);
    if (Date.now() - h.t >= HOLD_MS) setView(back);   // held: go back; tapped: the new view stays
  }
  function markBackView(m) { $$('#viewMode button').forEach(function (b) { b.classList.toggle('back', b.dataset.view === m); }); }
  $('#inkOpacity').addEventListener('input', function () {
    $('#inkOpacityOut').textContent = this.value + '%';
    applyViewMode();
  });
  $('#showGuides').addEventListener('change', applyViewMode);
  window.addEventListener('resize', function () { if (S.w) applyView(); });

  /* ------------------------------------------------------------------ */
  /* Tools & pointer                                                    */
  /* ------------------------------------------------------------------ */
  var TOOL_HINTS = {
    pick: 'Click an area to highlight its colour in the list. Shift-click more areas, then press Enter or Ctrl+E to make them one colour; merged areas are locked. K locks or unlocks the selection (or click the lock beside a colour in the list): locked areas keep their shape and colour whatever the sliders do. Ctrl+G puts the selection in a new group (and locks it), Alt+G in an existing one; click a group in the list to select everything in it. Ctrl+D deselects, Ctrl+I inverts the selection. Drag, middle-drag or hold Space to pan. Scroll to move up and down, Shift + scroll to move sideways, Ctrl + scroll to zoom.',
    merge: 'Drag across areas that should be one colour. Every area the stroke touches is merged into the first one.',
    barrier: 'Draw over a break in an outline. Areas re-split along the line. The line is a guide only; it is not exported.',
    erase: 'Drag over gap lines to remove them.',
    fill: 'Click on the paper inside an outline to fill the area it encloses, out to the middle of its lines. Gaps in the outline up to Close gaps up to count as closed, so pointing shows what a click would fill. The fill uses the colour in the box under the tools: if an area already has that colour, the fill joins it; otherwise it makes a new area. New picks a colour no area uses, and Alt-click takes an area\'s colour. Filled areas are locked. Drag to pan; if a fill leaks through a wider gap, Ctrl+Z and draw a gap line over it.',
    lasso: 'Click to add straight lines; hold and drag to draw freehand; Alt+drag to draw a curve (the drag pulls out its handle). Click the start point when it lights up (or press Enter, or double-click) to close it: it becomes the selection. To add to, subtract from or intersect with the selection instead, pick the mode in the bar under the tools, or hold Shift, Ctrl or Ctrl+Shift at the first click; selected areas count too. Then, in New mode, click a part inside it to fill just that part, drag from an area to extend it over the colours you cross (every piece of them inside the selection), or Alt+drag to make the colours you cross one new area. Alt+click a part to fill all of it with that part\'s colour. Right-click inside fills it all with a new colour, in any mode. With no lasso being drawn, Alt+drag anywhere else merges areas, as the Merge tool does, and keeps the selection. Enter or Esc when done; Ctrl+Z steps back.'
  };
  /* Canvas cursors: a crosshair (or, for the brush tools, a small centre mark inside the brush ring)
     with a badge for the tool, so every tool looks different on the page. */
  var CUR = (function () {
    // a white outline under each shape, so it shows on dark and light colours alike
    var halo = function (shape) {
      return shape.replace(/ (fill|fill-opacity|stroke|stroke-width)="[^"]*"/g, '').replace('/>', ' fill="none" stroke="#fff" stroke-width="3.5" stroke-linejoin="round"/>') + shape;
    };
    var cross = halo('<path d="M10 1v6M10 13v6M1 10h6M13 10h6" stroke="#000" stroke-width="1.2"/>');
    var dot = halo('<path d="M10 7v6M7 10h6" stroke="#000" stroke-width="1.2"/>');
    var loop = halo('<ellipse cx="24.5" cy="20.5" rx="6.5" ry="4.2" fill="none" stroke="#000" stroke-width="1.6"/>') + halo('<path d="M19.5 23.5c-1.5 3 .5 5.5 3.5 6.5" fill="none" stroke="#000" stroke-width="1.6"/>');
    var sign = function (d) { return halo('<path d="' + d + '" stroke="#000" stroke-width="2.2" stroke-linecap="round"/>'); };
    var make = function (base, badge, fallback) {
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' + base + badge + '</svg>';
      return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '") 10 10, ' + fallback;
    };
    return {
      // two overlapping areas
      merge: make(cross, halo('<circle cx="20.5" cy="24" r="5" fill="#ffd400" stroke="#000"/>') + halo('<circle cx="26" cy="24" r="5" fill="#ffd400" fill-opacity=".55" stroke="#000"/>'), 'crosshair'),
      // an eyedropper: Alt-click with the Fill tool takes an area's colour
      dropper: make(cross, halo('<path d="M16 30.5l1-3 8-8 2 2-8 8z" fill="#fff" stroke="#000"/>') + halo('<path d="M23.5 18.5l2-2 1.5 1.5 2-2a1.8 1.8 0 0 1 2.5 2.5l-2 2 1.5 1.5-2 2z" fill="#000" stroke="#000"/>'), 'crosshair'),
      // a rope loop; with + (add), − (subtract) or × (intersect) for the lasso modes
      lasso_add: make(cross, sign('M26 2v9M21.5 6.5h9') + loop, 'crosshair'),
      lasso_sub: make(cross, sign('M21.5 6.5h9') + loop, 'crosshair'),
      lasso_and: make(cross, sign('M22.5 3l7 7M29.5 3l-7 7') + loop, 'crosshair'),
      lasso: make(cross, halo('<ellipse cx="24.5" cy="20.5" rx="6.5" ry="4.2" fill="none" stroke="#000" stroke-width="1.6"/>') + halo('<path d="M19.5 23.5c-1.5 3 .5 5.5 3.5 6.5" fill="none" stroke="#000" stroke-width="1.6"/>'), 'crosshair'),
      // a paint bucket: this click fills
      fill: make(cross, halo('<path d="M17 22.5l6.5-6.5 7 7-6.5 6.5z" fill="#ffd400" stroke="#000"/>') + halo('<path d="M17 22.5h13.5" stroke="#000"/>'), 'copy'),
      // a red pencil (gap lines are red)
      barrier: make(dot, halo('<path d="M17 30.5l1.5-5.5 9-9 4 4-9 9z" fill="#ff2e4d" stroke="#000"/>') + halo('<path d="M17 30.5l1.5-5.5 4 4z" fill="#fff" stroke="#000"/>'), 'crosshair'),
      // an eraser block
      erase: make(dot, halo('<path d="M16.5 26.5l9-9 6 6-7 7h-4z" fill="#f4a3c0" stroke="#000"/>') + halo('<path d="M21 22l6 6" stroke="#000"/>'), 'crosshair')
    };
  })();
  function toolCursor() {
    if (spaceDown) return 'grab';
    if (recol && recol.picking) return CUR.dropper;
    var t = S.tool;
    if (t === 'pick') return 'default';
    if (t === 'lasso') {
      if (mods.alt && !lassoOpen() && !altJoins(hoverPt, heldMode() || 'new')) return CUR.merge;
      if (lassoOpen()) return lasso.hot ? 'pointer' : lasso.mode === 'new' ? CUR.lasso : CUR['lasso_' + lasso.mode];
      var mode = heldMode() || lassoMode;
      if (mode === 'new') return insideBase(hoverPt) ? CUR.fill : CUR.lasso;
      if ((mode === 'sub' || mode === 'and') && !hasBase()) return 'not-allowed';
      return CUR['lasso_' + mode];
    }
    if (t === 'fill') return mods.alt ? CUR.dropper : pixelAt(hoverPt) >= 0 && !fillAreaAt(hoverPt) ? 'not-allowed' : CUR.fill;
    return CUR[t] || 'crosshair';
  }
  function setCursor() { vp.style.cursor = toolCursor(); updateModeBar(); }
  function setTool(t) {
    var dropped = '';
    if (t !== 'lasso' && (lassoOpen() || region)) {
      // leaving the Lasso tool drops the lasso being drawn and the waiting selection: one undo step,
      // so Ctrl+Z brings both back
      pushUndo(JSON.stringify(S.edits), { rg: region ? region.rle : null, sel: S.sel.slice(), only: true, open: openLassoOf(), tool: 'lasso' });
      S.redo = []; S.redoX = [];
      dropped = lassoOpen() ? 'Lasso' : 'Lasso selection';
    }
    if (t !== 'lasso' && (lasso || region)) { if (lasso) dropLasso(); if (region) setRegion(null); updateUndoButtons(); }
    if (t !== 'fill' && recol && recol.fill) closeRecolor(true);
    S.tool = t;
    $$('.tool').forEach(function (b) { b.classList.toggle('on', b.dataset.tool === t); });
    $('#brushParam').hidden = !(t === 'barrier' || t === 'erase');   // only these two draw with a brush
    $('#fillParam').hidden = t !== 'fill';
    if (t === 'fill') { if (!fillColor && S.colors) setFillColor(freshColor(allColors(), [])); else updateFillNote(); }
    drawFillPreview();
    setCursor();
    updateBrushCursor();
    if (dropped) status(dropped + ' dropped: Ctrl+Z brings it back');
  }
  function toolName(t) { var b = $('.tool[data-tool="' + t + '"]'); return b ? b.lastChild.textContent : t; }

  /* Tool help: a "?" in the bottom-right corner of each tool opens a popup with its help, attached
     to the "?" like a tooltip. A click outside, Esc, or the "?" again closes it. */
  var helpFor = null;
  $$('.tool').forEach(function (b) {
    var cell = document.createElement('div');
    cell.className = 'tool-cell';
    b.parentNode.insertBefore(cell, b);
    cell.appendChild(b);
    var q = document.createElement('button');
    q.className = 'tool-help';
    q.type = 'button';
    q.textContent = '?';
    q.title = 'Help for ' + toolName(b.dataset.tool);
    q.setAttribute('aria-expanded', 'false');
    var t = b.dataset.tool;
    helpButton(q, function () { return toolName(t) + ' (' + b.querySelector('b').textContent + ')'; }, function () { return TOOL_HINTS[t]; });
    cell.appendChild(q);
  });
  // The sliders: the help line under each slider moves into a "?" right after its name.
  $$('#p_threshold, #p_gap, #p_minRegion, #p_solid, #p_thin').forEach(function (inp) {
    var param = inp.closest('.param'), label = param.querySelector('.row label'), hint = param.querySelector('.hint');
    var name = label.textContent.trim(), text = hint.textContent;
    hint.remove();
    var q = document.createElement('button');
    q.className = 'param-help';
    q.type = 'button';
    q.textContent = '?';
    q.title = 'Help for ' + name;
    q.setAttribute('aria-expanded', 'false');
    helpButton(q, function () { return name; }, function () { return text; });
    // the "?" stays on the line of the name's last word, however the name wraps
    var words = name.split(' '), tail = document.createElement('span');
    tail.className = 'nowrap';
    tail.textContent = words.pop();
    tail.appendChild(q);
    label.textContent = words.length ? words.join(' ') + ' ' : '';
    label.appendChild(tail);
    label.classList.add('lbl');
  });
  function helpButton(q, title, text) {
    q.addEventListener('click', function (e) {
      e.stopPropagation(); e.preventDefault();   // a "?" inside a label must not focus its box
      if (helpFor === q) closeHelp(); else openHelp(q, title(), text());
    });
  }
  function openHelp(q, title, text) {
    closeHelp();
    var pop = $('#helpPop');
    $('#helpTitle').textContent = title;
    $('#helpText').textContent = text;
    pop.hidden = false;
    helpFor = q; q.setAttribute('aria-expanded', 'true');
    placeHelp();
  }
  function placeHelp() {
    if (!helpFor) return;
    var pop = $('#helpPop'), r = helpFor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    var pr = $('#left').getBoundingClientRect();
    if (r.bottom < pr.top || r.top > pr.bottom) { closeHelp(); return; }   // its "?" scrolled out of sight
    var x = clamp(r.left + r.width / 2 - w / 2, 8, window.innerWidth - w - 8);
    var below = r.bottom + 8 + h <= window.innerHeight - 8 || r.top - 8 - h < 8;
    pop.style.left = x + 'px';
    pop.style.top = (below ? r.bottom + 8 : r.top - 8 - h) + 'px';
    pop.style.setProperty('--arrow', (r.left + r.width / 2 - x) + 'px');
    pop.classList.toggle('below', below);
    pop.classList.toggle('above', !below);
  }
  function closeHelp() {
    if (!helpFor) return false;
    $('#helpPop').hidden = true;
    helpFor.setAttribute('aria-expanded', 'false');
    helpFor = null;
    return true;
  }
  document.addEventListener('pointerdown', function (e) { if (helpFor && !e.target.closest('#helpPop, .tool-help, .param-help')) closeHelp(); });
  window.addEventListener('resize', placeHelp);
  $('#left').addEventListener('scroll', placeHelp);
  $$('.tool').forEach(function (b) { b.addEventListener('click', function () { setTool(b.dataset.tool); }); });
  function openLassoOf() { return lassoOpen() ? { segs: lasso.segs.map(function (s) { return s.slice(); }), mode: lasso.mode } : null; }

  function setBrush(v) {
    S.brush = clamp(Math.round(v) || 1, 1, 60);
    $('#brush').value = S.brush; $('#brushNum').value = S.brush;
    updateBrushCursor();
  }
  $('#brush').addEventListener('input', function () { setBrush(+this.value); });
  $('#brushNum').addEventListener('change', function () { setBrush(+this.value); });

  var lastPt = null;
  function updateBrushCursor() {
    var c = $('#overlay .brushcur');
    var show = (S.tool === 'barrier' || S.tool === 'erase') && lastPt && S.w;
    if (!show) { if (c) c.remove(); return; }
    if (!c) { c = document.createElementNS(SVGNS, 'circle'); svg.appendChild(c); }
    c.setAttribute('class', 'brushcur ' + S.tool);
    c.setAttribute('cx', lastPt[0]); c.setAttribute('cy', lastPt[1]);
    c.setAttribute('r', Math.max(0.5, S.brush / 2));
    c.style.strokeWidth = 1 / S.view.z;
    c.style.strokeDasharray = S.tool === 'erase' ? (3 / S.view.z) + ' ' + (2 / S.view.z) : '';
  }

  function imgPt(e) {
    var r = vp.getBoundingClientRect();
    return [(e.clientX - r.left - S.view.tx) / S.view.z, (e.clientY - r.top - S.view.ty) / S.view.z];
  }

  var drag = null, spaceDown = false;
  vp.addEventListener('pointerdown', function (e) {
    if (!S.w) return;
    vp.focus();
    var p = imgPt(e), picking = recol && recol.picking;
    try { vp.setPointerCapture(e.pointerId); } catch (err) { /* synthetic events */ }
    if (e.button === 2 && !spaceDown && !picking && S.tool === 'lasso' && !lassoOpen() && insideBase(p)) {
      // right-click inside the selection fills all of it, in every mode; a right-drag does nothing
      drag = { mode: 'lassoAll', sx: e.clientX, sy: e.clientY, moved: false };
      e.preventDefault();
      return;
    }
    if (e.button === 1 || spaceDown) {   // middle-drag or Space-drag pans; the right button does not
      drag = { mode: 'pan', sx: e.clientX, sy: e.clientY, tx: S.view.tx, ty: S.view.ty, moved: true };
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;
    if (picking) { takeRecolor(labelAt(p[0], p[1])); return; }
    var t = S.tool;
    if (t === 'pick') {
      drag = { mode: 'pick', sx: e.clientX, sy: e.clientY, tx: S.view.tx, ty: S.view.ty, moved: false, pt: p, shift: e.shiftKey };
    } else if (t === 'merge') {
      if (!S.labels) return;
      startMerge(p);
    } else if (t === 'barrier' || t === 'erase') {
      drag = { mode: 'stroke', kind: t, size: S.brush, pts: [r1(p[0]), r1(p[1])] };
      liveStroke(p, p);
    } else if (t === 'fill') {
      if (!S.labels) return;
      if (e.altKey) { takeFillColor(p); return; }
      drag = { mode: 'fill', sx: e.clientX, sy: e.clientY, tx: S.view.tx, ty: S.view.ty, moved: false, pt: p };
    } else if (t === 'lasso') {
      if (!S.labels) return;
      lassoPress(p, e);
    }
  });

  vp.addEventListener('pointermove', function (e) {
    if (!S.w) return;
    var p = imgPt(e);
    lastPt = p;
    updateHover(p);
    updateBrushCursor();
    mods.shift = e.shiftKey; mods.ctrl = e.ctrlKey || e.metaKey; mods.alt = e.altKey;
    hoverPt = p;
    if (!drag && S.tool === 'lasso') { if (lasso) lasso.hover = p; if (lassoOpen()) drawLasso(); else { drawPiece(); setCursor(); } }
    if (!drag && S.tool === 'fill') { drawFillPreview(); setCursor(); }
    if (!drag) return;
    if (drag.mode === 'lassoAll') {
      if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) >= LASSO_TAP) drag.moved = true;
    } else if (drag.mode === 'pan' || drag.mode === 'pick' || drag.mode === 'fill') {
      var dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (drag.mode !== 'pan' && !drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      S.view.tx = drag.tx + dx; S.view.ty = drag.ty + dy;
      applyView();
    } else if (drag.mode === 'merge') {
      var a = drag.last, n = Math.ceil(Math.hypot(p[0] - a[0], p[1] - a[1]));
      for (var k = 1; k <= n; k++) mergeSample([a[0] + (p[0] - a[0]) * k / n, a[1] + (p[1] - a[1]) * k / n]);
      drag.last = p; drag.path.push(p);
      updateMergePath();
    } else if (drag.mode === 'lasso') {
      lassoMove(p, e);
    } else if (drag.mode === 'lassoR') {
      if (!region) return;
      if (!drag.moved) {
        if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < LASSO_TAP) return;
        drag.moved = true;
      }
      partDragSample(p);
      drawPiece();
    } else if (drag.mode === 'stroke') {
      var pts = drag.pts, lx = pts[pts.length - 2], ly = pts[pts.length - 1];
      if (Math.hypot(p[0] - lx, p[1] - ly) < 0.75) return;
      pts.push(r1(p[0]), r1(p[1]));
      liveStroke([lx, ly], p);
    }
  });

  function endDrag(e) {
    if (!drag) return;
    var d = drag; drag = null;
    if (d.mode === 'pick' && !d.moved) {
      var L = labelAt(d.pt[0], d.pt[1]);
      if (L) select(L, true, d.shift); else if (!d.shift) select(0);
    } else if (d.mode === 'merge') {
      d.line.remove();
      if (d.pts.length >= 2) {
        var mLabs = d.pts.map(function (q) { return labelAt(q[0], q[1]); });
        mergeAndLock(mLabs, d.pts.map(function (q) { return [Math.floor(q[0]), Math.floor(q[1])]; }));
      }
    } else if (d.mode === 'stroke') {
      var stroke = { kind: d.kind, size: d.size, pts: d.pts }, touched = locksUnderStroke(stroke);
      if (d.kind === 'erase') {
        var rr0 = d.size / 2 + 4;
        S.edits.seeds.forEach(function (sd) {
          for (var i0 = 0; i0 < d.pts.length; i0 += 2) if (Math.hypot(sd[0] - d.pts[i0], sd[1] - d.pts[i0 + 1]) <= rr0) {
            var id0 = lockAt(sd[1] * S.w + sd[0]); if (id0 && touched.indexOf(id0) < 0) touched.push(id0); break;
          }
        });
      }
      commit(function (ed) {
        ed.strokes.push(stroke);
        if (d.kind === 'erase') {
          var rr = d.size / 2 + 4;
          ed.seeds = ed.seeds.filter(function (s) {
            for (var i = 0; i < d.pts.length; i += 2) if (Math.hypot(s[0] - d.pts[i], s[1] - d.pts[i + 1]) <= rr) return false;
            return true;
          });
        }
      }, true);
      relockLater(touched);
    } else if (d.mode === 'lasso') {
      lassoRelease(d, e && e.type === 'pointerup' ? imgPt(e) : null);
    } else if (d.mode === 'lassoAll') {
      if (!d.moved && !(e && e.type === 'pointercancel')) fillAll();
    } else if (d.mode === 'lassoR') {
      if (!region) return;
      if (e && e.type === 'pointercancel') { drawPiece(); return; }
      if (!d.moved) { if (d.gather) fillFromSource(d.pt); else fillPart(d.pt); }   // Alt+click / click
      else if (d.gather) gatherParts(d); else extendPart(d);
    } else if (d.mode === 'fill') {
      if (!d.moved) fillAt(d.pt);
    }
  }
  vp.addEventListener('pointerup', endDrag);
  vp.addEventListener('pointercancel', endDrag);
  vp.addEventListener('dblclick', function () { if (S.tool === 'lasso' && lassoOpen()) closeLasso(); });
  vp.addEventListener('pointerleave', function () { lastPt = null; hoverPt = null; if (!drag) { if (lasso) { lasso.hover = null; drawLasso(); } else drawPiece(); drawFillPreview(); } updateBrushCursor(); $('#cursorOut').textContent = ''; $('#hoverOut').innerHTML = ''; });
  vp.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  vp.addEventListener('wheel', function (e) {
    if (!S.w) return;
    e.preventDefault();
    var r = vp.getBoundingClientRect();
    var unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? vp.clientWidth : 1;
    if (e.ctrlKey || e.metaKey) {
      // Ctrl + wheel zooms around the cursor (trackpad pinch also arrives as Ctrl + wheel, in small steps).
      var dy = e.deltaY * unit;
      zoomAt(Math.exp(-dy * (Math.abs(dy) < 40 ? 0.01 : 0.002)), e.clientX - r.left, e.clientY - r.top);
      return;
    }
    if (e.shiftKey) {
      // Shift + wheel scrolls sideways. Browsers report this as deltaX or deltaY depending on the OS.
      S.view.tx -= (e.deltaX || e.deltaY) * unit;
    } else {
      // Plain wheel scrolls up and down (a trackpad can also scroll sideways).
      S.view.ty -= e.deltaY * unit;
      S.view.tx -= e.deltaX * unit;
    }
    applyView();
  }, { passive: false });

  function r1(v) { return Math.round(v * 10) / 10; }

  // A merge drag: with the Merge tool, or Alt+drag with the Lasso tool.
  function startMerge(p) {
    drag = { mode: 'merge', pts: [], seen: new Set(), last: p, path: [p] };
    mergeSample(p);
    var pl = document.createElementNS(SVGNS, 'polyline');
    pl.setAttribute('class', 'mergepath svg-merge');
    svg.appendChild(pl);
    drag.line = pl;
    updateMergePath();
  }
  function mergeSample(p) {
    var L = labelAt(p[0], p[1]);
    if (!L || drag.seen.has(L)) return;
    drag.seen.add(L);
    drag.pts.push(p);
  }
  function updateMergePath() {
    drag.line.setAttribute('points', drag.path.map(function (q) { return q[0] + ',' + q[1]; }).join(' '));
    drag.line.style.strokeWidth = 3 / S.view.z;
  }

  /* Lasso and selection.
     A lasso: a click adds a straight line from the last point, a press-and-drag adds a freehand
     stroke. The path waits between presses (marching ants); clicking the start point, Enter or a
     double-click closes it. The keys held at its first click set what it does to the selection:
     none = a new selection, Shift = add, Ctrl = subtract, Ctrl+Shift = intersect.
     The selection is either the selected areas (whole areas) or a region: any set of pixels, made
     by lassos. With the Lasso tool it waits for a fill: in New mode a click inside fills the part
     under the cursor (where it overlaps one area), a drag from an area extends that area over the
     colours dragged across (every piece of them inside the selection), an Alt+click fills all of
     it with the colour under the cursor, and Alt+drag makes them one
     new area; a right-click inside fills all of it with a new colour, in every mode. Each click or
     stroke of a lasso being drawn, each change to the selection and each fill is one undo step. */
  var lasso = null;        // the lasso being drawn: { segs: [[x,y,...] per click or stroke], redo, mode, hover, hot, reclose, g }
  var region = null;       // the region: { rle, m: Uint8Array pixel -> 1, n: pixel count, bb, g }
  var hoverPt = null;      // the pointer, in image pixels
  var hp = null;           // the part under the pointer: { id, L, n, bb, ver }
  var pieceG = null;       // the part highlight and the part-drag path (svg)
  var pieceStamp = null, pieceSid = 0;
  var mods = { shift: false, ctrl: false, alt: false };   // modifier keys held now, for the cursor
  var LASSO_CLOSE = 12;    // screen px around the start point where a click closes the loop
  var LASSO_TAP = 4;       // a press that moves less than this many screen px is a click
  var lassoClosedAt = 0;
  var MODE_NAME = { 'new': 'Lasso', add: 'Add lasso', sub: 'Subtract lasso', and: 'Intersect lasso' };
  /* The mode bar under the tools (Lasso tool only) picks the mode lassos start in. It stays until
     changed. Keys held at a lasso's first click win over it. The bar always lights the mode the next
     lasso will use, or the mode of the lasso being drawn, so it follows the keys as they are held. */
  var lassoMode = 'new';
  var MODE_HELP = {
    'new': 'Lasso mode: New. A lasso becomes the selection; a click inside the selection fills the part under it.',
    add: 'Lasso mode: Add. Every lasso adds to the selection, as if Shift were held.',
    sub: 'Lasso mode: Subtract. Every lasso cuts from the selection, as if Ctrl were held.',
    and: 'Lasso mode: Intersect. Every lasso keeps only its overlap with the selection, as if Ctrl+Shift were held.'
  };
  function heldMode() { return mods.ctrl ? (mods.shift ? 'and' : 'sub') : mods.shift ? 'add' : null; }
  function updateModeBar() {
    var bar = $('#lassoModes'), m = lassoOpen() ? lasso.mode : heldMode() || lassoMode;
    bar.hidden = S.tool !== 'lasso';
    $$('#lassoModes button').forEach(function (b) {
      var on = b.dataset.mode === m;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }
  function setLassoMode(m) {
    if (lassoOpen()) {
      // the lasso being drawn takes the new mode when it closes
      if ((m === 'sub' || m === 'and') && !hasBase()) { status(m === 'sub' ? 'Nothing selected to subtract from' : 'Nothing selected to intersect with'); return; }
      lasso.mode = m;
      lassoMode = m;
      drawLasso();
      status('This lasso is now: ' + MODE_NAME[m] + '. ' + MODE_HELP[m]);
      return;
    }
    lassoMode = m;
    setCursor();
    status(MODE_HELP[m] + (m === 'new' ? '' : ' Choose New to fill parts with a click; right-click fills all of the selection in every mode.'));
  }
  $$('#lassoModes button').forEach(function (b) {
    b.addEventListener('click', function () { setLassoMode(b.dataset.mode); b.blur(); });
  });
  // Alt+drag joins colours (rather than merging areas) inside a waiting selection, in New mode.
  function altJoins(p, held) {
    return !lassoOpen() && (held === 'new' ? lassoMode : held) === 'new' && insideBase(p);
  }
  function modeOf(e) {
    var c = e.ctrlKey || e.metaKey;
    return c ? (e.shiftKey ? 'and' : 'sub') : e.shiftKey ? 'add' : 'new';
  }
  function lassoOpen() { return !!(lasso && lasso.segs.length); }
  function lassoPts(extra) {
    var out = [];
    lasso.segs.forEach(function (s) { for (var i = 0; i < s.length; i++) out.push(s[i]); });
    if (extra) for (var j = 0; j < extra.length; j++) out.push(extra[j]);
    return out;
  }
  function lassoCount() { var n = 0; lasso.segs.forEach(function (s) { n += s.length; }); return n / 2; }
  function lassoLast() { var s = lasso.segs[lasso.segs.length - 1]; return [s[s.length - 2], s[s.length - 1]]; }
  function lassoStart() { return [lasso.segs[0][0], lasso.segs[0][1]]; }
  function nearLassoStart(p) { var s = lassoStart(); return Math.hypot(p[0] - s[0], p[1] - s[1]) <= LASSO_CLOSE / S.view.z; }

  /* --- the selection a fill or a mode lasso works on --- */
  function hasBase() { return !!region || (S.tool === 'lasso' && S.sel.length > 0); }
  // A test for "pixel i is selected", or null when nothing is.
  function baseTest() {
    if (region) { var m = region.m; return function (i) { return m[i] === 1; }; }
    if (S.tool !== 'lasso' || !S.sel.length || !S.labels) return null;
    var on = new Uint8Array(S.K + 1), lab = S.labels;
    S.sel.forEach(function (L) { on[L] = 1; });
    return function (i) { return on[lab[i]] === 1; };
  }
  function pixelAt(p) {
    if (!p || !S.labels) return -1;
    var x = Math.floor(p[0]), y = Math.floor(p[1]);
    return x >= 0 && y >= 0 && x < S.w && y < S.h ? y * S.w + x : -1;
  }
  function insideBase(p) {
    var i = pixelAt(p);
    if (i < 0) return false;
    if (region) return region.m[i] === 1;
    return S.tool === 'lasso' && S.sel.indexOf(S.labels[i]) >= 0;
  }
  function baseMask() {
    if (region) return region.m;
    var t = baseTest(); if (!t) return null;
    var m = new Uint8Array(S.N);
    for (var i = 0; i < S.N; i++) if (t(i)) m[i] = 1;
    return m;
  }
  function rleOf(m) { return masksBy(function (p) { return m[p]; }).get(1) || null; }
  function makeRegion(rle) {
    var w = S.w, m = new Uint8Array(S.N), n = 0, bb = [S.w, S.h, -1, -1];
    eachRun(rle, function (p) {
      m[p] = 1; n++;
      var x = p % w, y = (p - x) / w;
      if (x < bb[0]) bb[0] = x; if (x > bb[2]) bb[2] = x; if (y < bb[1]) bb[1] = y; if (y > bb[3]) bb[3] = y;
    });
    return { rle: rle, m: m, n: n, bb: bb, g: null };
  }
  // Show the region (or none) with marching ants along its outline.
  function setRegion(rg) {
    clearSvg('region');
    region = rg; hp = null;
    if (rg) {
      var m = rg.m, d = outlineWhere(function (i) { return m[i] === 1; }, rg.bb);
      var mk = function (cls) { var n = document.createElementNS(SVGNS, 'path'); n.setAttribute('class', cls + ' svg-region'); n.setAttribute('d', d); svg.appendChild(n); return n; };
      rg.g = { base: mk('ants-base'), ants: mk('ants') };
      if (!antsRaf) antsRaf = requestAnimationFrame(animateAnts);
    }
    scaleLasso();
    drawPiece();
    setCursor();
  }
  // The area selection becomes a region (no undo step of its own), so a fill can work on it.
  function ensureRegion() {
    if (region) return true;
    var m = baseMask(); if (!m) return false;
    var rle = rleOf(m); if (!rle) return false;
    S.sel = []; updateSelectionUi(); renderHighlight();
    setRegion(makeRegion(rle));
    return true;
  }
  // The keys held at a lasso's first click decide how it changes the selection: one undo step.
  function commitSelection(rg, made, msg) {
    pushUndo(JSON.stringify(S.edits), { rg: region ? region.rle : null, sel: S.sel.slice(), only: true, open: made });
    S.redo = []; S.redoX = [];
    lasso = null; removeLassoEls();
    if (S.sel.length) { S.sel = []; updateSelectionUi(); renderHighlight(); }
    setRegion(rg);
    updateUndoButtons();
    if (msg) status(msg);
  }
  /* Ctrl+I: invert the selection. A lasso selection becomes every pixel outside it (one undo step,
     like any change to it). Selected areas become every other area. With nothing selected, the
     Lasso tool selects the whole page and the other tools select every area. */
  function invertSelection() {
    if (!S.labels) return;
    if (lassoOpen()) { status('Close the lasso (or Esc to cancel it) before inverting'); return; }
    if (region || (S.tool === 'lasso' && !S.sel.length)) {
      var m = region ? region.m : null, out = new Uint8Array(S.N), n = 0;
      for (var i = 0; i < S.N; i++) if (!m || !m[i]) { out[i] = 1; n++; }
      if (!n) { commitSelection(null, null, 'Inverted: nothing is left selected (Ctrl+Z brings the selection back)'); return; }
      commitSelection(makeRegion(rleOf(out)), null, (m ? 'Inverted: selected ' : 'Selected the whole page: ') + fmt(n) + ' px². ' + WAIT_HINT);
      return;
    }
    var on = new Set(S.sel);
    S.sel = S.regions.map(function (r) { return r.label; }).filter(function (L) { return !on.has(L); });
    updateSelectionUi(); renderHighlight();
    status(on.size ? (S.sel.length ? 'Inverted: ' + fmt(S.sel.length) + (S.sel.length === 1 ? ' area' : ' areas') + ' selected' : 'Inverted: nothing is selected')
      : 'Selected all ' + fmt(S.sel.length) + ' areas');
  }
  function dropSelection() {
    var had = !!region || S.sel.length > 0;
    if (region) setRegion(null);
    if (S.sel.length) select(0);
    return had;
  }

  /* --- drawing the lasso --- */
  function lassoEls() {
    if (lasso.g) return lasso.g;
    var mk = function (tag, cls) { var n = document.createElementNS(SVGNS, tag); n.setAttribute('class', cls + ' svg-lasso'); svg.appendChild(n); return n; };
    lasso.g = { prev: mk('path', 'lasso-preview'), proj: mk('g', 'lasso-proj'), base: mk('polyline', 'ants-base lasso-line'), ants: mk('polyline', 'ants lasso-line'), ring: mk('circle', 'lasso-start') };
    if (!antsRaf) antsRaf = requestAnimationFrame(animateAnts);
    return lasso.g;
  }
  function removeLassoEls() { clearSvg('lasso'); if (lasso) lasso.g = null; }
  function dropLasso() {
    if (drag && /^lasso/.test(drag.mode)) drag = null;
    removeLassoEls(); lasso = null;
    drawPiece();
    setCursor();
  }
  function drawLasso() {
    if (!lassoOpen()) { removeLassoEls(); drawPiece(); setCursor(); return; }
    var g = lassoEls();
    var stroke = drag && drag.mode === 'lasso' && drag.moved ? drag.pts : null;
    var pts = lassoPts(stroke), out = [];
    for (var i = 0; i < pts.length; i += 2) out.push(pts[i] + ',' + pts[i + 1]);
    g.base.setAttribute('points', out.join(' '));
    g.ants.setAttribute('points', out.join(' '));
    var s = lassoStart(), hover = lasso.hover;
    // the start point lights up when a click (or the end of this stroke) there would close the loop
    lasso.hot = !!hover && nearLassoStart(hover) && pts.length >= 6;
    g.ring.setAttribute('cx', s[0]); g.ring.setAttribute('cy', s[1]);
    g.ring.classList.toggle('hot', lasso.hot);
    // between presses a dashed line shows where the next click's straight line would go; while a
    // curve is dragged it shows the curve's handle instead
    var showPrev = !!hover && !stroke, cd = stroke && drag.curve ? drag : null;
    if (cd) {
      g.prev.setAttribute('d', 'M' + cd.h2 + 'L' + cd.h);
      showPrev = true;
    } else if (showPrev) {
      // after a curve point the next click's line bends along that point's handle
      var l = lassoLast(), t = lasso.hot ? s : hover, lh = lastHandle();
      g.prev.setAttribute('d', lh ? 'M' + l + 'C' + lh + ' ' + t + ' ' + t : 'M' + l + 'L' + t);
    }
    g.prev.style.display = showPrev ? '' : 'none';
    // the projection: where the curve goes on past its curve point, while it is dragged and until
    // the next point is placed
    drawProjection(g.proj, cd ? cd.bz : stroke ? null : lasso.segs[lasso.segs.length - 1].bz);
    drawPiece();
    setCursor();
    scaleLasso();
  }
  /* The curve carried on past B: the same cubic for t from 1 to 1 + PROJ_T. It leaves B along the
     handle at the same speed as the next part will, so a longer handle shows a longer sweep. It
     fades out along its length. */
  var PROJ_T = 0.6, PROJ_PIECES = 8;
  function drawProjection(gp, bz) {
    while (gp.firstChild) gp.removeChild(gp.firstChild);
    if (!bz) return;
    var A = bz[0], P1 = bz[1], P2 = bz[2], B = bz[3], per = 4, n = PROJ_PIECES * per, q = [];
    for (var k = 0; k <= n; k++) {
      var t = 1 + PROJ_T * k / n, u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, e = t * t * t;
      q.push([a * A[0] + b * P1[0] + c * P2[0] + e * B[0], a * A[1] + b * P1[1] + c * P2[1] + e * B[1]]);
    }
    for (var j = 0; j < PROJ_PIECES; j++) {
      var pl = document.createElementNS(SVGNS, 'polyline');
      pl.setAttribute('points', q.slice(j * per, (j + 1) * per + 1).map(String).join(' '));
      pl.style.opacity = (0.9 * (1 - j / PROJ_PIECES)).toFixed(2);
      gp.appendChild(pl);
    }
  }
  function scaleLasso() {
    var z = S.view.z;
    if (lasso && lasso.g) {
      var g = lasso.g;
      g.base.style.strokeWidth = g.ants.style.strokeWidth = 1.5 / z;
      g.ants.style.strokeDasharray = (4 / z) + ' ' + (4 / z);
      g.prev.style.strokeWidth = 1 / z;
      g.prev.style.strokeDasharray = (3 / z) + ' ' + (3 / z);
      g.proj.style.strokeWidth = 1.5 / z;
      g.ring.style.strokeWidth = 1.5 / z;
      g.ring.setAttribute('r', (lasso.hot ? LASSO_CLOSE : 4) / z);
    }
    if (region && region.g) {
      region.g.base.style.strokeWidth = region.g.ants.style.strokeWidth = 1.5 / z;
      region.g.ants.style.strokeDasharray = (4 / z) + ' ' + (4 / z);
    }
    if (pieceG) { pieceG.piece.style.strokeWidth = 1.5 / z; pieceG.drag.style.strokeWidth = 3 / z; }
  }

  /* --- parts: where the selection overlaps one area, one connected piece --- */
  // The part under p. Its pixels get a fresh number in pieceStamp; returns { id, L, n, bb } or null.
  function pieceAt(p) {
    var s0 = pixelAt(p), t = baseTest();
    if (s0 < 0 || !t || !t(s0)) return null;
    if (!pieceStamp || pieceStamp.length !== S.N) pieceStamp = new Int32Array(S.N);
    var w = S.w, N = S.N, lab = S.labels, st = pieceStamp, L = lab[s0], id = ++pieceSid;
    var stack = [s0], n = 0, bb = [w, S.h, -1, -1];
    st[s0] = id;
    var go = function (q) { if (st[q] !== id && lab[q] === L && t(q)) { st[q] = id; stack.push(q); } };
    while (stack.length) {
      var q = stack.pop(), x = q % w, y = (q - x) / w;
      n++;
      if (x < bb[0]) bb[0] = x; if (x > bb[2]) bb[2] = x; if (y < bb[1]) bb[1] = y; if (y > bb[3]) bb[3] = y;
      if (x > 0) go(q - 1);
      if (x < w - 1) go(q + 1);
      if (q >= w) go(q - w);
      if (q + w < N) go(q + w);
    }
    return { id: id, L: L, n: n, bb: bb };
  }
  function pieceEls() {
    if (pieceG) return pieceG;
    var mk = function (tag, cls) { var n = document.createElementNS(SVGNS, tag); n.setAttribute('class', cls + ' svg-piece'); svg.appendChild(n); return n; };
    pieceG = { piece: mk('path', 'lasso-piece'), drag: mk('polyline', 'mergepath') };
    scaleLasso();
    return pieceG;
  }
  // Highlight what a click would fill (or, during a drag, the parts it takes): New mode, no Shift/Ctrl.
  function drawPiece() {
    var d = drag && drag.mode === 'lassoR' ? drag : null;
    var show = S.tool === 'lasso' && !lassoOpen() && (d || ((heldMode() || lassoMode) === 'new' && insideBase(hoverPt)));
    if (!show) { if (pieceG) { clearSvg('piece'); pieceG = null; } hp = null; return; }
    var g = pieceEls();
    if (d) {
      if (!d.pieces.length) g.piece.setAttribute('d', '');
      else {
        var ids = new Set(d.pieces.map(function (pc) { return pc.id; })), bb = [S.w, S.h, -1, -1], st0 = pieceStamp;
        d.pieces.forEach(function (pc) { bb = [Math.min(bb[0], pc.bb[0]), Math.min(bb[1], pc.bb[1]), Math.max(bb[2], pc.bb[2]), Math.max(bb[3], pc.bb[3])]; });
        g.piece.setAttribute('d', outlineWhere(function (i) { return ids.has(st0[i]); }, bb));
      }
      g.drag.setAttribute('points', d.path.map(function (q) { return q[0] + ',' + q[1]; }).join(' '));
      hp = null;
      return;
    }
    g.drag.setAttribute('points', '');
    var i0 = pixelAt(hoverPt);
    if (hp && hp.ver === S.labVer && pieceStamp[i0] === hp.id) return;   // still over the same part
    hp = pieceAt(hoverPt);
    if (!hp) { g.piece.setAttribute('d', ''); return; }
    hp.ver = S.labVer;
    var st = pieceStamp, id = hp.id;
    g.piece.setAttribute('d', outlineWhere(function (i) { return st[i] === id; }, hp.bb));
  }

  /* --- drawing a lasso --- */
  // A new click or stroke: it replaces anything undone, like any other edit.
  function lassoChanged(msg) {
    lasso.redo = [];
    if (lasso.reclose) { lasso.reclose = false; S.redo = []; S.redoX = []; }
    updateUndoButtons();
    drawLasso();
    if (msg) status(msg);
  }
  function lassoPress(p, e) {
    if (Date.now() - lassoClosedAt < 400) return;   // the second click of a double-click that closed it
    // Alt+drag merges areas, as the Merge tool does, leaving the selection as it is; inside the
    // selection in New mode it joins colours, and while a lasso is being drawn it draws a curve
    if (e.altKey && !lassoOpen() && !altJoins(p, modeOf(e))) { startMerge(p); return; }
    if (lassoOpen()) {
      drag = { mode: 'lasso', sx: e.clientX, sy: e.clientY, down: [r1(p[0]), r1(p[1])], pts: [], moved: false, first: false };
      // Alt+drag: a curve to the point pressed, its handle pulled out by the drag; pressed on the
      // start point, the curve closes the loop
      if (e.altKey) { drag.curve = true; drag.closing = nearLassoStart(drag.down) && lassoCount() >= 3; }
      return;
    }
    var mode = modeOf(e);
    if (mode === 'new') mode = lassoMode;   // no key held: the mode chosen in the bar
    // In New mode, inside the selection: a click fills the part under it, a drag from an area extends
    // that area over every colour it crosses, and Alt+drag makes every colour it crosses one new area
    // (in both, all the pieces of a crossed colour inside the selection, not only the one crossed).
    // Shift, Ctrl or another mode starts a lasso there instead.
    if (mode === 'new' && insideBase(p)) {
      if (!ensureRegion()) return;
      drag = { mode: 'lassoR', sx: e.clientX, sy: e.clientY, moved: false, pt: p, A: S.labels[pixelAt(p)], gather: e.altKey, pieces: [], ids: new Set(), labs: new Set(), path: [p], last: p };
      if (drag.gather) takeColor(drag, drag.A);
      e.preventDefault();
      return;
    }
    if ((mode === 'sub' || mode === 'and') && !hasBase()) {
      status('Nothing selected to ' + (mode === 'sub' ? 'subtract from' : 'intersect with') + ': select areas or draw a lasso first');
      return;
    }
    removeLassoEls();
    lasso = { segs: [[r1(p[0]), r1(p[1])]], redo: [], mode: mode, hover: p };
    drag = { mode: 'lasso', sx: e.clientX, sy: e.clientY, down: [r1(p[0]), r1(p[1])], pts: [], moved: false, first: true };
    lassoChanged(MODE_NAME[mode] + ' started: click for straight lines, hold and drag to draw, Alt+drag for curves. Click the start point or press Enter to close.');
  }
  function lassoMove(p, e) {
    lasso.hover = p;
    if (drag.curve) {
      lasso.hover = drag.down;   // the start point lights up when the curve would close the loop
      if (!drag.moved) {
        if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < LASSO_TAP) { drawLasso(); return; }
        drag.moved = true;
      }
      curveTo(drag, p);
      drawLasso();
      return;
    }
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < LASSO_TAP) { drawLasso(); return; }
      drag.moved = true;
      var l0 = lassoLast();
      // the stroke joins the last point to where it was pressed: straight, or after a curve point bent
      // along its handle, as a click there would be
      if (!drag.first && Math.hypot(drag.down[0] - l0[0], drag.down[1] - l0[1]) * S.view.z >= 2) {
        var lead = bendToward(drag.down);
        for (var li = 0; li < lead.length; li++) drag.pts.push(lead[li]);
      }
    }
    var q = drag.pts, l = q.length ? [q[q.length - 2], q[q.length - 1]] : lassoLast();
    if (Math.hypot(p[0] - l[0], p[1] - l[1]) >= Math.max(0.5, 1.5 / S.view.z)) q.push(r1(p[0]), r1(p[1]));
    drawLasso();
  }
  /* A curve from the last point to B (the point pressed, or the start point when it closes the loop),
     pen-tool style: the drag pulls B's handle H out of B, and the curve comes into B from the
     mirrored side (2B - H), so the next curve leaves B smoothly along H. It leaves the last point
     along that point's own handle, when it has one (the end of another curve), or else straight. The
     curve is kept as short straight pieces, fine enough to look smooth at this zoom. */
  function curveTo(d, H) {
    var A = lassoLast(), B = d.closing ? lassoStart() : d.down;
    var P1 = lastHandle() || A, P2 = [2 * B[0] - H[0], 2 * B[1] - H[1]];
    d.pts = bezierPts(A, P1, P2, B); d.h = [H[0], H[1]]; d.h2 = P2; d.bz = [A, P1, P2, B];
  }
  // The handle the lasso's last point has: the end of a curve has one, any other point none.
  function lastHandle() { var sg = lasso.segs[lasso.segs.length - 1]; return (sg && sg.h) || null; }
  // A cubic curve from A to B as short straight pieces (A left out), fine enough to look smooth.
  function bezierPts(A, P1, P2, B) {
    var len = Math.hypot(P1[0] - A[0], P1[1] - A[1]) + Math.hypot(P2[0] - P1[0], P2[1] - P1[1]) + Math.hypot(B[0] - P2[0], B[1] - P2[1]);
    var n = Math.max(4, Math.min(2000, Math.ceil(len / Math.max(0.75, 1.5 / S.view.z)))), out = [];
    for (var k = 1; k <= n; k++) {
      var t = k / n, u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, e = t * t * t;
      out.push(r1(a * A[0] + b * P1[0] + c * P2[0] + e * B[0]), r1(a * A[1] + b * P1[1] + c * P2[1] + e * B[1]));
    }
    return out;
  }
  // A click after a curve point: the line to it leaves along the curve point's handle, and the
  // clicked point is a corner.
  function bendToward(C) { var lh = lastHandle(); return lh ? bezierPts(lassoLast(), lh, C, C) : C; }
  function lassoRelease(d, p) {
    if (!lassoOpen()) return;
    if (d.curve && d.moved) {
      var seg = d.pts;
      seg.h = d.h;   // the handle the next curve leaves this point along
      seg.bz = d.bz;   // its control points, for the projection past it
      lasso.segs.push(seg);
      lasso.hover = p || lasso.hover;
      lassoChanged();
      if (d.closing) closeLasso();
      return;
    }
    if (p) lasso.hover = p;
    if (d.moved) {
      if (d.first) lasso.segs[0] = lasso.segs[0].concat(d.pts);
      else if (d.pts.length) lasso.segs.push(d.pts);
      lassoChanged();
      if (p && nearLassoStart(p) && lassoCount() >= 3) closeLasso();   // a stroke that ends on the start point
    } else if (!d.first) {
      if (nearLassoStart(d.down)) {
        if (lassoCount() >= 3) closeLasso();
        else { drawLasso(); status('Add at least three points before closing the lasso'); }
        return;
      }
      var l = lassoLast();
      if (Math.hypot(d.down[0] - l[0], d.down[1] - l[1]) * S.view.z < 2) { drawLasso(); return; }   // same spot again
      lasso.segs.push(bendToward(d.down));
      lassoChanged();
    }
  }
  var WAIT_HINT = 'Click: fill a part · Alt+click: fill all with its colour · drag: extend · Alt+drag: join parts · right-click: fill all · Alt+drag outside: merge areas · Enter: done';
  // Close the loop: it makes, adds to, takes from or intersects the selection, which then waits.
  function closeLasso() {
    if (!lassoOpen()) return false;
    if (drag && drag.mode === 'lasso') drag = null;
    if (lassoCount() < 3) { status('Add at least three points before closing the lasso'); return false; }
    // closing after a curve point: the closing line bends along its handle too
    var s0 = lassoStart(), l0 = lassoLast();
    if (lastHandle() && (l0[0] !== s0[0] || l0[1] !== s0[1])) lasso.segs.push(bendToward(s0));
    var P = new Uint8Array(S.N), count = 0;
    fillPolygon(lassoPts(), function (p) { P[p] = 1; count++; });
    if (!count) { status('That lasso holds no whole pixel'); return false; }
    lassoClosedAt = Date.now();
    var mode = lasso.mode, base = mode === 'new' ? null : baseMask(), out = P, n = count, i;
    if (mode !== 'new') {
      out = new Uint8Array(S.N); n = 0;
      for (i = 0; i < S.N; i++) {
        var b = base ? base[i] : 0, v = mode === 'add' ? (b | P[i]) : mode === 'sub' ? (b & (P[i] ^ 1)) : (b & P[i]);
        if (v) { out[i] = 1; n++; }
      }
    }
    var made = { segs: lasso.segs.map(function (s) { return s.slice(); }), mode: mode };
    if (!n) {
      commitSelection(null, made, mode === 'and' ? 'The lasso does not overlap the selection: nothing is selected now (Ctrl+Z brings it back)' : 'Nothing is left selected (Ctrl+Z brings it back)');
      return true;
    }
    commitSelection(makeRegion(rleOf(out)), made, (mode === 'new' ? 'Selected ' : mode === 'add' ? 'Added: selected ' : mode === 'sub' ? 'Subtracted: selected ' : 'Intersected: selected ') + fmt(n) + ' px². ' + WAIT_HINT);
    return true;
  }
  // Enter or Esc with nothing being drawn: the selection is done.
  function finishRegion() {
    if (!region) return false;
    setRegion(null); updateUndoButtons();
    status('Selection done');
    return true;
  }
  // Ctrl+Z while a lasso is being drawn takes back its last click or stroke.
  function lassoUndoStep() {
    if (drag && drag.mode === 'lasso') return;
    lasso.redo.push(lasso.segs.pop());
    drawLasso();
    updateUndoButtons();
    status(lassoOpen() ? 'Removed the last part of the lasso' : 'Lasso removed');
  }
  function segsOf(pts, sg) {
    var segs = [], i = 0;
    (sg || [pts.length / 2]).forEach(function (n) { segs.push(pts.slice(i, i + 2 * n)); i += 2 * n; });
    return segs;
  }
  // Undoing a closed lasso opens it again with all its clicks and strokes; redo closes it again.
  function reopenMade(made) {
    removeLassoEls();
    lasso = { segs: made.segs.map(function (s) { return s.slice(); }), redo: [], mode: made.mode, hover: lastPt, reclose: true };
    if (S.tool !== 'lasso') setTool('lasso');
    drawLasso();
    status((made.mode === 'new' ? 'Lasso' : MODE_NAME[made.mode]) + ' opened again: Ctrl+Z removes its last part, click the start point to close it');
  }
  // Undoing a lasso of a project from before lassos waited (an edit of its own) opens it again.
  function reopenLasso(ls) { reopenMade({ segs: segsOf(ls.pts, ls.sg), mode: 'new' }); }
  // Esc: drop the lasso being drawn, or else finish the selection.
  function cancelLasso() {
    if (lassoOpen()) {
      dropLasso(); updateUndoButtons();
      status('Lasso cancelled' + (region ? '; the selection is still waiting' : ''));
      return true;
    }
    if (lasso) dropLasso();
    return finishRegion();
  }
  // Ctrl+D: drop every kind of selection, the lasso being drawn included.
  function deselectAll() {
    var drawing = lassoOpen(), n = S.sel.length, hadRegion = !!region;
    if (lasso) dropLasso();
    dropSelection();
    updateUndoButtons();
    if (drawing || n || hadRegion) status(drawing ? 'Lasso cancelled' : hadRegion ? 'Deselected' : n > 1 ? 'Deselected ' + n + ' areas' : 'Deselected');
  }

  /* --- the fills. Each is one undo step and locks its result. --- */
  function nearColors(mark) {
    var lab = S.labels, seen = new Set(), near = [];
    for (var p = 0; p < S.N; p++) if (mark[p] && !seen.has(lab[p])) { seen.add(lab[p]); near.push(S.colors[lab[p]]); }
    return near;
  }
  function markOf(ids) {
    var st = pieceStamp, mark = new Uint8Array(S.N);
    for (var q = 0; q < S.N; q++) if (ids.has(st[q])) mark[q] = 1;
    return mark;
  }
  // Right-click: the whole selection becomes one new area with a colour no other area uses.
  function fillAll() {
    if (!ensureRegion()) return;
    var mark = Uint8Array.from(region.m), n = region.n, near = nearColors(mark);
    var cv = carveLocks(mark), c = freshColor(allColors(), near), id = addMask(rleOf(mark)), gr = groupUnder(mark);
    commit(function (ed) {
      ed.locks = swapLocks(ed.locks, cv);
      ed.locks.push(inGroup({ id: id, c: c, fx: 1 }, gr));
    }, false);
    lassoClosedAt = Date.now();
    setRegion(null); updateUndoButtons();
    status('New area ' + hex(c) + ' · ' + fmt(n) + ' px², locked');
  }
  // Alt+click a part: every colour in the selection takes the colour under the cursor, and the
  // selection is done.
  function fillFromSource(p) {
    if (!ensureRegion()) return;
    var i0 = pixelAt(p); if (i0 < 0 || !region.m[i0]) return;
    var lab = S.labels, A = lab[i0], mark = Uint8Array.from(region.m), n = region.n;
    var idA = lockIdOf(A), cv = carveLocks(mark, idA), c = S.colors[A] >>> 0, nmA = nameOfLabel(A), gr = groupOfLock(idA);
    var id = addMask(masksBy(function (i) { return mark[i] || lab[i] === A ? 1 : 0; }).get(1));
    commit(function (ed) {
      ed.locks = swapLocks(ed.locks, cv, idA);
      var e = { id: id, c: c, fx: 1 };
      if (nmA) e.n = nmA;
      if (gr) e.g = gr;
      ed.locks.push(e);
    }, false);
    lassoClosedAt = Date.now();
    setRegion(null); updateUndoButtons();
    status('Filled the selection with ' + hex(c) + ' · ' + fmt(n) + ' px², locked');
  }
  // Click: the part under the cursor becomes a new area.
  function fillPart(p) {
    if (!ensureRegion()) return;
    var pc = pieceAt(p); if (!pc) return;
    var mark = markOf(new Set([pc.id])), cv = carveLocks(mark), c = freshColor(allColors(), [S.colors[pc.L]]), gr = groupUnder(mark);
    var id = addMask(rleOf(mark));
    commit(function (ed) {
      ed.locks = swapLocks(ed.locks, cv);
      ed.locks.push(inGroup({ id: id, c: c, fx: 1 }, gr));
    }, false);
    hp = null; drawPiece(); updateUndoButtons();
    status('New area ' + hex(c) + ' · ' + fmt(pc.n) + ' px², locked. Fill another part, or Enter / Esc when done.');
  }
  // Drag from area A: every colour dragged across, all of it inside the selection, joins A.
  function extendPart(d) {
    if (!d.pieces.length) { status('Drag from an area across other colours in the selection to extend it over them'); drawPiece(); return; }
    var A = d.A, lab = S.labels, mark = markOf(new Set(d.pieces.map(function (pc) { return pc.id; })));
    var idA = lockIdOf(A), cv = carveLocks(mark, idA), c = S.colors[A] >>> 0, nmA = nameOfLabel(A), gr = groupOfLock(idA);
    var id = addMask(masksBy(function (i) { return mark[i] || lab[i] === A ? 1 : 0; }).get(1));
    commit(function (ed) {
      ed.locks = swapLocks(ed.locks, cv, idA);
      var e = { id: id, c: c, fx: 1 };
      if (nmA) e.n = nmA;
      if (gr) e.g = gr;
      ed.locks.push(e);
    }, false);
    hp = null; drawPiece(); updateUndoButtons();
    status('Extended ' + hex(c) + ' over ' + (d.pieces.length === 1 ? 'one colour' : d.pieces.length + ' colours') + ', locked. Carry on, or Enter / Esc when done.');
  }
  // Alt+drag: every colour dragged across (the first one included), all of it inside the selection, becomes one new area.
  function gatherParts(d) {
    if (!d.pieces.length) { drawPiece(); return; }
    var mark = markOf(new Set(d.pieces.map(function (pc) { return pc.id; }))), n = 0;
    for (var q = 0; q < S.N; q++) n += mark[q];
    var cv = carveLocks(mark), c = freshColor(allColors(), nearColors(mark)), id = addMask(rleOf(mark)), gr = groupUnder(mark);
    commit(function (ed) {
      ed.locks = swapLocks(ed.locks, cv);
      ed.locks.push(inGroup({ id: id, c: c, fx: 1 }, gr));
    }, false);
    hp = null; drawPiece(); updateUndoButtons();
    status('New area ' + hex(c) + ' from ' + (d.pieces.length === 1 ? 'one colour' : d.pieces.length + ' colours') + ' · ' + fmt(n) + ' px², locked. Carry on, or Enter / Esc when done.');
  }
  // A drag that crosses a colour takes every piece of that colour inside the selection.
  function colorPiece(L) {
    if (!pieceStamp || pieceStamp.length !== S.N) pieceStamp = new Int32Array(S.N);
    var w = S.w, lab = S.labels, m = region.m, st = pieceStamp, id = ++pieceSid, rb = region.bb, n = 0, bb = [w, S.h, -1, -1];
    for (var y = rb[1]; y <= rb[3]; y++) for (var x = rb[0], q = y * w + rb[0]; x <= rb[2]; x++, q++) {
      if (!m[q] || lab[q] !== L) continue;
      st[q] = id; n++;
      if (x < bb[0]) bb[0] = x; if (x > bb[2]) bb[2] = x; if (y < bb[1]) bb[1] = y; if (y > bb[3]) bb[3] = y;
    }
    return n ? { id: id, L: L, n: n, bb: bb } : null;
  }
  function takeColor(d, L) {
    d.labs.add(L);
    var pc = colorPiece(L);
    if (pc) { d.pieces.push(pc); d.ids.add(pc.id); }
  }
  function partDragSample(p) {
    var d = drag, a = d.last, n = Math.max(1, Math.ceil(Math.hypot(p[0] - a[0], p[1] - a[1])));
    for (var k = 1; k <= n; k++) {
      var s = [a[0] + (p[0] - a[0]) * k / n, a[1] + (p[1] - a[1]) * k / n], i = pixelAt(s);
      if (i < 0 || !region || !region.m[i]) continue;
      var L = S.labels[i];
      if (d.labs.has(L) || (!d.gather && L === d.A)) continue;
      takeColor(d, L);
    }
    d.last = p; d.path.push(p);
  }
  function selectNewLasso() {
    var L = S.lassoLabels[S.lassoLabels.length - 1];
    S.sel = L && S.regionByLabel[L] >= 0 ? [L] : [];
    updateSelectionUi();
    renderHighlight();
    var r = L && S.regions[S.regionByLabel[L]];
    if (r) status('New area ' + hex(r.color) + ' · ' + fmt(r.area) + ' px²');
  }

  function liveStroke(a, b) {
    var ctx = cGuide.getContext('2d');
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(1, drag.size);
    if (drag.kind === 'erase') { ctx.globalCompositeOperation = 'destination-out'; ctx.strokeStyle = '#000'; }
    else ctx.strokeStyle = '#ff2e4d';
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0] + 0.01, b[1]); ctx.stroke();
    ctx.restore();
  }

  function updateHover(p) {
    var x = Math.floor(p[0]), y = Math.floor(p[1]);
    if (x < 0 || y < 0 || x >= S.w || y >= S.h) { $('#cursorOut').textContent = ''; $('#hoverOut').innerHTML = ''; return; }
    $('#cursorOut').textContent = x + ', ' + y;
    var L = labelAt(x, y);
    if (!L) { $('#hoverOut').innerHTML = ''; return; }
    var r = S.regions[S.regionByLabel[L]];
    if (!r) return;
    var nm = isLockLabel(L) ? nameOfLabel(L) : '';
    var path = groupChain(groupOfLock(lockIdOf(L))).reverse().map(function (id) { return esc(groupById(id).n) + ' › '; }).join('');
    $('#hoverOut').innerHTML = '<i style="background:' + hex(r.color) + '"></i>' + path + (nm ? '<b>' + esc(nm) + '</b> ' : '') + hex(r.color) + ' · ' + fmt(r.area) + ' px²';
  }

  /* ------------------------------------------------------------------ */
  /* Fill tool                                                          */
  /* ------------------------------------------------------------------ */
  // A click fills the enclosed area under it: paper walled in by ink and gap lines, with gaps up to
  // Close gaps up to counting as closed, out to the middle of its lines (E.enclosedAreas). The areas
  // are worked out when first needed, and again after the ink, a setting or a gap line changes.
  var fillMap = null;      // { key, labels: pixel -> enclosed area, seg: pixel -> 1 on ink, info: Map area -> { n, bb } }
  var fillColor = 0;       // the fill colour, 0xRRGGBB; 0 until the Fill tool is first chosen
  var fillG = null;        // the preview: { tint, base, ants, k, c, key }
  function ensureFillMap() {
    if (!S.gray) return null;
    var key = inputsSig();
    if (fillMap && fillMap.key === key) return fillMap;
    rasterizeBarrier();
    var r = E.enclosedAreas(S.gray, S.w, S.h, engineOpts());
    fillMap = { key: key, labels: r.labels, seg: r.seg, info: new Map() };
    return fillMap;
  }
  // The enclosed area a click at p fills (its number in fillMap), or 0 on the ink or off the page.
  function fillAreaAt(p) {
    var i = pixelAt(p), fm = i >= 0 ? ensureFillMap() : null;
    return fm && !fm.seg[i] ? fm.labels[i] : 0;
  }
  function fillInfo(k) {
    var e = fillMap.info.get(k);
    if (e) return e;
    var lab = fillMap.labels, w = S.w, n = 0, bb = [S.w, S.h, -1, -1];
    for (var i = 0; i < S.N; i++) {
      if (lab[i] !== k) continue;
      var x = i % w, y = (i - x) / w;
      n++;
      if (x < bb[0]) bb[0] = x; if (x > bb[2]) bb[2] = x; if (y < bb[1]) bb[1] = y; if (y > bb[3]) bb[3] = y;
    }
    e = { n: n, bb: bb };
    fillMap.info.set(k, e);
    return e;
  }
  // Show what a click would fill: the area in the fill colour, with marching ants round it.
  function drawFillPreview() {
    var k = S.tool === 'fill' && !(recol && recol.picking) && !spaceDown && !mods.alt && hoverPt && S.labels ? fillAreaAt(hoverPt) : 0;
    if (!k) { if (fillG) { clearSvg('fillprev'); fillG = null; } return; }
    if (fillG && fillG.k === k && fillG.c === fillColor && fillG.key === fillMap.key) return;
    if (!fillG) {
      var mk = function (cls) { var n = document.createElementNS(SVGNS, 'path'); n.setAttribute('class', cls + ' svg-fillprev'); svg.appendChild(n); return n; };
      fillG = { tint: mk('fill-prev'), base: mk('ants-base'), ants: mk('ants') };
    }
    var lab = fillMap.labels, d = outlineWhere(function (i) { return lab[i] === k; }, fillInfo(k).bb);
    fillG.tint.setAttribute('d', d); fillG.base.setAttribute('d', d); fillG.ants.setAttribute('d', d);
    fillG.tint.style.fill = hex(fillColor);
    fillG.k = k; fillG.c = fillColor; fillG.key = fillMap.key;
    scaleSvg();
    if (!antsRaf) antsRaf = requestAnimationFrame(animateAnts);
  }
  // The area that has colour c now, or 0.
  function areaOfColor(c) {
    if (!S.colors) return 0;
    for (var L = 1; L <= S.K; L++) if ((S.colors[L] >>> 0) === c && S.regionByLabel[L] >= 0) return L;
    return 0;
  }
  function setFillColor(c) {
    c = (c >>> 0) & 0xFFFFFF;
    if (c === 0) c = 0x010101; else if (c === 0xFFFFFF) c = 0xFEFEFE;   // pure black and white stay ink and paper
    fillColor = c;
    $('#fillColor').style.background = hex(c);
    updateFillNote();
    drawFillPreview();
  }
  function updateFillNote() {
    if (!fillColor) return;
    var A = areaOfColor(fillColor), nm = A ? nameOfLabel(A) : '';
    $('#fillHex').textContent = hex(fillColor);
    $('#fillNote').textContent = A ? 'An area has this colour' + (nm ? ' (' + nm + ')' : '') + ': fills join it.' : 'No area has this colour: a fill makes a new area.';
  }
  // Alt-click: take the colour of the area under p.
  function takeFillColor(p) {
    var L = labelAt(p[0], p[1]);
    if (!L) return;
    setFillColor(S.colors[L]);
    status('Fill colour ' + hex(fillColor) + ', taken from that area: fills join it');
  }
  // Fill the enclosed area under p. With a colour an area already has, the fill joins that area;
  // otherwise it is a new area. Either way it is locked, cut out of any locked area under it.
  function fillAt(p) {
    var k = fillAreaAt(p);
    if (!k) { if (pixelAt(p) >= 0) status('That is ink: click on the paper inside an outline to fill it'); return; }
    if (!fillColor) setFillColor(freshColor(allColors(), []));
    var lab = fillMap.labels, labs = S.labels, N = S.N, mark = new Uint8Array(N), n = 0, i;
    for (i = 0; i < N; i++) if (lab[i] === k) { mark[i] = 1; n++; }
    var c = fillColor, A = areaOfColor(c), idA = A ? lockIdOf(A) : null, nmA = A ? nameOfLabel(A) : '';
    if (A) {
      for (i = 0; i < N; i++) if (mark[i] && labs[i] !== A) break;
      if (i === N) { status('That is ' + hex(c) + ' already'); return; }
    }
    var cv = carveLocks(mark, idA), gr = A ? groupOfLock(idA) : groupUnder(mark);
    var id = addMask(A ? masksBy(function (q) { return mark[q] || labs[q] === A ? 1 : 0; }).get(1) : rleOf(mark));
    selectLocks([]);
    commit(function (ed) {
      ed.locks = swapLocks(ed.locks, cv, idA);
      var e = { id: id, c: c, fx: 1 };
      if (nmA) e.n = nmA;
      if (gr) e.g = gr;
      ed.locks.push(e);
    }, false);
    status(A ? 'Filled ' + fmt(n) + ' px² into ' + hex(c) + ', locked' : 'New area ' + hex(c) + ' · ' + fmt(n) + ' px², locked');
  }
  $('#fillColor').addEventListener('click', function () {
    if (recol && recol.fill) closeRecolor(true); else if (S.colors && fillColor) openFillPicker();
  });
  $('#fillNew').addEventListener('click', function () {
    if (!S.colors) return;
    setFillColor(freshColor(allColors(), []));
    this.blur();
  });

  /* ------------------------------------------------------------------ */
  /* The colour panel: changing a locked colour, choosing the fill colour */
  /* ------------------------------------------------------------------ */
  // A click on the colour square of a locked row opens a small panel beside the list. A colour another
  // area has can't be used as it is, since each colour is one area: the panel offers to join the two
  // areas or to take the nearest free shade.
  // The same panel chooses the fill colour, which it changes as you go.
  var recol = null;        // { id: lock id, or fill: true, c: the new colour, picking: taking a colour from the page }
  function hasColor(c) { return areaOfColor(c) > 0 || S.edits.locks.some(function (lk) { return (lk.c >>> 0) === c; }); }
  // The closest colour to c that taken(colour) is false for, never pure black or white.
  function nearestFree(c, taken) {
    var r = c >> 16 & 255, g = c >> 8 & 255, b = c & 255;
    for (var R = 0; R < 256; R++) {
      var best = -1, bd = Infinity;
      for (var x = Math.max(0, r - R); x <= Math.min(255, r + R); x++) for (var y = Math.max(0, g - R); y <= Math.min(255, g + R); y++) for (var z = Math.max(0, b - R); z <= Math.min(255, b + R); z++) {
        var ax = Math.abs(x - r), ay = Math.abs(y - g), az = Math.abs(z - b);
        if (Math.max(ax, ay, az) !== R) continue;
        var q = x << 16 | y << 8 | z, d = ax * ax + ay * ay + az * az;
        if (d < bd && q !== 0 && q !== 0xFFFFFF && !taken(q)) { bd = d; best = q; }
      }
      if (best >= 0) return best;
    }
    return c;
  }
  function openRecolor(L, sw) {
    var id = lockIdOf(L), e = lockEntry(id);
    if (!e) return;
    closeRecolor(true);
    recol = { id: id, c: e.c >>> 0, picking: false };
    var pop = $('#recolor');
    pop.hidden = false;
    setRecolor(recol.c);
    placeRecolor(sw, $('#right').getBoundingClientRect().left - pop.offsetWidth - 8);
  }
  function openFillPicker() {
    closeRecolor(true);
    recol = { fill: true, c: fillColor, picking: false };
    $('#recolor').hidden = false;
    setRecolor(fillColor);
    placeRecolor($('#fillColor'), $('#left').getBoundingClientRect().right + 8);
  }
  function placeRecolor(by, x) {
    var pop = $('#recolor');
    pop.style.left = clamp(x, 8, Math.max(8, window.innerWidth - pop.offsetWidth - 8)) + 'px';
    pop.style.top = clamp(by.getBoundingClientRect().top - 12, 8, Math.max(8, window.innerHeight - pop.offsetHeight - 8)) + 'px';
    $('#rcHex').focus(); $('#rcHex').select();
  }
  /* The picker: a square for strength and brightness, a slider for the hue. It keeps its own hue,
     strength and brightness, since greys have no hue and black no strength to read back. */
  var cp = { h: 0, s: 0, v: 0 };
  function hsvToRgb(h, s, v) {
    var f = function (n) { var k = (n + h / 60) % 6; return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))); };
    return f(5) << 16 | f(3) << 8 | f(1);
  }
  function setPicker(c) {
    var r = c >> 16 & 255, g = c >> 8 & 255, b = c & 255, mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
    cp.v = mx / 255;
    cp.s = mx ? d / mx : 0;
    if (d) cp.h = 60 * ((mx === r ? (g - b) / d + 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4) % 6);
    drawPicker();
  }
  function drawPicker() {
    var k = $('.cp-knob');
    $('#recolor').style.setProperty('--hue', cp.h);
    k.style.left = cp.s * 100 + '%'; k.style.top = (1 - cp.v) * 100 + '%';
    k.style.background = hex(hsvToRgb(cp.h, cp.s, cp.v));
    $('#cpHue').value = Math.round(cp.h) % 360;
  }
  function pickerMoved() { drawPicker(); setRecolor(hsvToRgb(cp.h, cp.s, cp.v), false, true); }
  (function () {
    var sv = $('#cpSv'), down = false;
    var at = function (e) {
      var r = sv.getBoundingClientRect();
      cp.s = clamp((e.clientX - r.left) / r.width, 0, 1);
      cp.v = 1 - clamp((e.clientY - r.top) / r.height, 0, 1);
      pickerMoved();
    };
    sv.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      down = true;
      try { sv.setPointerCapture(e.pointerId); } catch (err) { /* synthetic events */ }
      at(e);
    });
    sv.addEventListener('pointermove', function (e) { if (down) at(e); });
    ['pointerup', 'pointercancel'].forEach(function (t) { sv.addEventListener(t, function () { down = false; }); });
    sv.addEventListener('keydown', function (e) {
      var d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key], n = e.shiftKey ? 0.1 : 0.01;
      if (!d) return;
      e.preventDefault();
      cp.s = clamp(cp.s + d[0] * n, 0, 1); cp.v = clamp(cp.v + d[1] * n, 0, 1);
      pickerMoved();
    });
    $('#cpHue').addEventListener('input', function () { cp.h = +this.value; pickerMoved(); });
  })();
  // typed: from the code box, which keeps what was typed; picked: from the picker, which is there already
  function setRecolor(c, typed, picked) {
    recol.c = c === 0 ? 0x010101 : c === 0xFFFFFF ? 0xFEFEFE : c;   // pure black and white stay ink and paper
    if (!picked) setPicker(recol.c);
    if (recol.fill && fillColor !== recol.c) setFillColor(recol.c);
    $('#rcNew').style.background = hex(recol.c);
    if (!typed) $('#rcHex').value = hex(recol.c);
    $('#rcHex').classList.remove('bad');
    updateRecolor();
  }
  // Also after every change to the flat: the area may be gone, or its colour taken in the meantime.
  function updateRecolor() {
    if (!recol) return;
    $('#rcOld').hidden = $('#rcCancel').hidden = !!recol.fill;
    if (recol.fill) {
      $('#rcTitle').textContent = 'Fill colour';
      $('#rcNote').textContent = $('#fillNote').textContent;
      $('#rcApply').disabled = false; $('#rcApply').textContent = 'Done';
      $('#rcNear').hidden = !areaOfColor(recol.c);
      return;
    }
    var A = labelOfLock(recol.id), e = lockEntry(recol.id);
    if (!A || !e || S.regionByLabel[A] < 0) { closeRecolor(true); return; }
    var now = e.c >>> 0, B = recol.c === now ? 0 : areaOfColor(recol.c);
    $('#rcTitle').textContent = 'Change ' + (e.n || hex(now));
    $('#rcOld').style.background = hex(now);
    $('#rcApply').disabled = recol.c === now;
    $('#rcApply').textContent = B ? 'Join areas' : 'Change';
    $('#rcNear').hidden = !B;
    $('#rcNote').textContent = recol.c === now ? 'The shape, name and lock stay as they are.'
      : B ? (nameOfLabel(B) || 'Another area') + ' (' + fmt(S.regions[S.regionByLabel[B]].area) + ' px²) has ' + hex(recol.c) + ', and each colour is one area. Join the two areas, or keep them apart with the nearest free shade.'
        : 'No other area has ' + hex(recol.c) + '.';
  }
  // While taking a colour, closing only stops that; all: close the panel too. True when there was something to close.
  function closeRecolor(all) {
    if (!recol) return false;
    var was = recol.picking;
    if (was) {
      recol.picking = false;
      cHi.style.visibility = '';
      $('#recolor').hidden = false;
      setCursor(); drawFillPreview();
      if (!all) { status('No colour taken'); return true; }
    }
    recol = null;
    if ($('#recolor').contains(document.activeElement)) vp.focus();   // so the keys work on the page again
    $('#recolor').hidden = true;
    return true;
  }
  function startRecolorPick() {
    recol.picking = true;
    $('#recolor').hidden = true;
    cHi.style.visibility = 'hidden';   // the veil round a selection would hide the colours
    clearSvg('fillprev'); fillG = null;
    vp.focus();
    setCursor();
    status('Click an area, or a colour in the list, to take its colour. Esc goes back.');
  }
  function takeRecolor(L) {
    if (!L) { status('Click inside the page to take a colour'); return; }
    var c = S.colors[L] >>> 0;
    closeRecolor();
    setRecolor(c);
    status('Took ' + hex(c));
    setTimeout(function () { if (recol) $('#rcApply').focus(); }, 0);   // after the click has moved the focus
  }
  function applyRecolor() {
    if (!recol) return;
    if (recol.fill) { closeRecolor(true); return; }
    var id = recol.id, c = recol.c, e = lockEntry(id), was = e.c >>> 0;
    if (c === was) return;
    var A = labelOfLock(id), B = areaOfColor(c), what = e.n ? '"' + e.n + '"' : hex(was);
    closeRecolor(true);
    if (!B) {
      commit(function (ed) { ed.locks.forEach(function (lk) { if (lk.id === id) lk.c = c; }); }, false);
      status('Changed ' + what + (e.n ? ' from ' + hex(was) : '') + ' to ' + hex(c));
      return;
    }
    // join: one area with the other's colour, in this one's place in the list
    var idB = lockIdOf(B), eb = lockEntry(idB), lab = S.labels;
    var o = { id: addMask(masksBy(function (p) { return lab[p] === A || lab[p] === B ? 1 : 0; }).get(1)), c: c };
    if (e.fx || (eb && eb.fx)) o.fx = 1;
    if (e.n || (eb && eb.n)) o.n = e.n || eb.n;
    inGroup(o, groupOfLock(id) || groupOfLock(idB));
    var pts = [innerPoint(B), innerPoint(A)].filter(Boolean);
    selectLocks([]);
    commit(function (ed) {
      ed.merges.push(pts);
      ed.locks = ed.locks.filter(function (lk) { return lk.id !== idB; }).map(function (lk) { return lk.id === id ? o : lk; });
    }, false);
    status('Joined ' + what + ' with ' + hex(c) + ' and locked it');
  }
  $('#rcHex').addEventListener('input', function () {
    var m = /^#?([0-9a-f]{6})$/i.exec(this.value.trim());
    if (m) setRecolor(parseInt(m[1], 16), true);
    else { this.classList.add('bad'); $('#rcApply').disabled = true; $('#rcNear').hidden = true; $('#rcNote').textContent = 'Type a colour code such as #3FA7D6.'; }
  });
  $('#rcPick').addEventListener('click', startRecolorPick);
  $('#rcNear').addEventListener('click', function () { setRecolor(nearestFree(recol.c, hasColor)); $('#rcApply').focus(); });
  $('#rcCancel').addEventListener('click', function () { closeRecolor(true); });
  $('#rcApply').addEventListener('click', applyRecolor);
  $('#recolor').addEventListener('keydown', function (e) {
    // these keys mean something else on the page
    if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); if (!$('#rcApply').disabled) applyRecolor(); }
    if (e.key === 'Escape') { e.preventDefault(); closeRecolor(true); }
    if (!(e.ctrlKey || e.metaKey) || /^(Enter|Escape| |Tab)$/.test(e.key)) e.stopPropagation();
  });
  // on the way down (capture), so the click that takes a colour does not close the panel it opens again
  document.addEventListener('pointerdown', function (e) {
    if (recol && !recol.picking && !e.target.closest(recol.fill ? '#recolor, #fillColor' : '#recolor')) closeRecolor(true);
  }, true);

  /* ------------------------------------------------------------------ */
  /* Undo / redo                                                        */
  /* ------------------------------------------------------------------ */
  function inputsKey(ed) { return JSON.stringify([ed.strokes, ed.seeds]); }
  function pushUndo(str, x) {
    S.undo.push(str); S.undoX.push(x);
    if (S.undo.length > 200) { S.undo.shift(); S.undoX.shift(); }
  }
  function commit(mutate, needsSegment) {
    pushUndo(JSON.stringify(S.edits), { rg: region ? region.rle : null });
    S.redo = []; S.redoX = [];
    mutate(S.edits);
    markDirty();
    afterEditChange(needsSegment);
  }
  function afterEditChange(needsSegment) {
    updateUndoButtons();
    renderGuides();
    applyViewMode();
    if (needsSegment) scheduleRegenerate(0);
    else applyMerges();
  }
  /* Bring back what an undo or redo step recorded besides the edits: x = { rg: the lasso selection,
     sel: selected areas, only: the step changed nothing else, open: a lasso being drawn { segs, mode },
     tool: the tool, for a step that switched tools }. Returns true when it opened a lasso again. */
  function restoreSelection(x) {
    if (lasso) dropLasso();
    if (region) setRegion(null);
    var t = x.tool || (x.rg || x.open ? 'lasso' : null);
    if (t && S.tool !== t) setTool(t);   // nothing is pending now, so this records no step
    setRegion(x.rg ? makeRegion(x.rg) : null);
    if (x.only) { S.sel = (x.sel || []).filter(function (L) { return S.regionByLabel[L] >= 0; }); updateSelectionUi(); renderHighlight(); }
    if (x.open) { reopenMade(x.open); return true; }
    return false;
  }
  // One step back or forward: from[] / fromX[] to to[] / toX[].
  function stepHistory(from, fromX, to, toX) {
    S.pendingRelock = null;
    var x = fromX.pop() || { rg: null }, str = from.pop(), now = JSON.stringify(S.edits);
    to.push(now); toX.push({ rg: region ? region.rle : null, sel: S.sel.slice(), only: x.only, open: openLassoOf(), tool: x.tool ? S.tool : undefined });
    var was = S.edits;
    if (str !== now) {
      var before = inputsKey(S.edits);
      // locked areas are numbered anew, so the selection is carried over by lock
      var ids = S.sel.map(lockIdOf).filter(Boolean), free = S.sel.filter(function (L) { return S.base && L <= S.base.K; }), gs = S.selG;
      S.edits = fullEdits(JSON.parse(str));
      S.sel = [];
      markDirty();
      afterEditChange(inputsKey(S.edits) !== before);
      if (S.regionByLabel) {
        S.sel = free.concat(ids.map(labelOfLock)).filter(function (L) { return L && S.regionByLabel[L] >= 0; });
        S.selG = gs;
        updateSelectionUi(); renderHighlight();
      }
    }
    var reopened = restoreSelection(x);
    return { x: x, was: was, reopened: reopened };
  }
  function undo() {
    if (drag && /^lasso/.test(drag.mode)) return;
    if (lassoOpen()) { lassoUndoStep(); return; }
    if (!S.undo.length) return;
    var r = stepHistory(S.undo, S.undoX, S.redo, S.redoX);
    // undoing the close of a lasso (or a switch away from it) opens it again, so its parts can be
    // taken back one by one
    if (r.reopened) { /* reopenMade said so */ }
    else if (!r.x.only && r.was.lassos.length === S.edits.lassos.length + 1) reopenLasso(r.was.lassos[r.was.lassos.length - 1]);
    else status(region ? 'Undone; the selection is back. ' + WAIT_HINT : 'Undone');
    updateUndoButtons();
  }
  function redo() {
    if (drag && /^lasso/.test(drag.mode)) return;
    if (lasso && lasso.redo.length) {
      lasso.segs.push(lasso.redo.pop());
      drawLasso(); updateUndoButtons();
      status('Put back a part of the lasso');
      return;
    }
    // with a lasso being drawn, redo only closes it again when an undo just opened it
    if (lassoOpen() && !lasso.reclose) return;
    if (!S.redo.length) return;
    var r = stepHistory(S.redo, S.redoX, S.undo, S.undoX);
    status(r.x.tool && r.x.tool !== 'lasso' ? 'Redone: back to ' + toolName(r.x.tool) + ', the lasso dropped again'
      : r.x.only ? (region ? 'Redone: the selection is ' + fmt(region.n) + ' px²' : 'Redone: nothing is selected') : 'Redone');
    updateUndoButtons();
  }
  function updateUndoButtons() {
    var open = lassoOpen();
    $('#btnUndo').disabled = !open && !S.undo.length;
    $('#btnRedo').disabled = !((lasso && lasso.redo.length) || (S.redo.length && (!open || lasso.reclose)));
  }
  $('#btnUndo').addEventListener('click', undo);
  $('#btnRedo').addEventListener('click', redo);

  /* ------------------------------------------------------------------ */
  /* Parameters                                                         */
  /* ------------------------------------------------------------------ */
  function syncParamInputs() {
    $$('[data-param]').forEach(function (el) {
      var k = el.dataset.param;
      if (el.type === 'checkbox') el.checked = !!S.params[k]; else el.value = S.params[k];
    });
    $$('input.num[data-for]').forEach(function (el) { el.value = S.params[el.dataset.for]; });
  }
  function setParam(k, v) {
    if (typeof S.params[k] === 'number') {
      var range = $('[data-param="' + k + '"]');
      v = clamp(Math.round(+v || 0), +range.min, Math.max(+range.max, k === 'minRegion' ? 1e7 : +range.max));
    }
    if (S.params[k] === v) return;
    S.params[k] = v;
    syncParamInputs();
    markDirty();
    if (k === 'threshold' && S.gray) updateInk();
    if (S.gray) scheduleRegenerate();
  }
  $$('[data-param]').forEach(function (el) {
    el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', function () {
      setParam(el.dataset.param, el.type === 'checkbox' ? el.checked : +el.value);
    });
  });
  $$('input.num[data-for]').forEach(function (el) {
    el.addEventListener('change', function () { setParam(el.dataset.for, +el.value); });
  });
  $('#btnOtsu').addEventListener('click', function (e) {
    e.preventDefault();
    if (S.gray) setParam('threshold', clamp(E.otsu(S.gray), 40, 230));
  });
  $('#btnGenerate').addEventListener('click', function () { clearTimeout(genTimer); regenerate(); });

  /* ------------------------------------------------------------------ */
  /* Export                                                             */
  /* ------------------------------------------------------------------ */
  var CRC = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(bytes) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  // Insert (or replace) a pHYs chunk so editors place the PNG at the ink's DPI.
  function pngWithDpi(blob, dpi) {
    if (!dpi) return Promise.resolve(blob);
    return blob.arrayBuffer().then(function (ab) {
      var b = new Uint8Array(ab), parts = [b.subarray(0, 8)], p = 8, inserted = false;
      var ppm = Math.round(dpi / 0.0254);
      var chunk = new Uint8Array(21), dv = new DataView(chunk.buffer);
      dv.setUint32(0, 9); chunk.set([0x70, 0x48, 0x59, 0x73], 4);
      dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
      dv.setUint32(17, crc32(chunk.subarray(4, 17)));
      while (p < b.length) {
        var len = (b[p] << 24 | b[p + 1] << 16 | b[p + 2] << 8 | b[p + 3]) >>> 0;
        var type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
        var end = p + 12 + len;
        if (type !== 'pHYs') parts.push(b.subarray(p, end));
        if (type === 'IHDR' && !inserted) { parts.push(chunk); inserted = true; }
        p = end;
      }
      return new Blob(parts, { type: 'image/png' });
    });
  }
  function download(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }
  function currentDpi() { var v = +$('#dpi').value; return v > 0 ? Math.round(v) : null; }
  function saveCanvas(canvas, name) {
    status('Saving ' + name + '…');
    canvas.toBlob(function (blob) {
      pngWithDpi(blob, currentDpi()).then(function (b) { download(b, name); status('Saved ' + name + ' (' + S.w + ' × ' + S.h + ' px)'); });
    }, 'image/png');
  }
  function flatReady(on) { ['#btnExportFlat', '#btnExportMore', '#btnLoadFlat'].forEach(function (s) { $(s).disabled = !on; }); }
  function saveFlat() {
    if (!S.labels) return;
    saveCanvas(cFlat, S.name + '_flat.png');
  }
  // What the selection is called: its group, its one area, or null for a mix.
  function selectionName() {
    var g = pickedGroup();
    if (g) return g.n;
    return S.sel.length === 1 ? nameOfLabel(S.sel[0]) || hex(S.colors[S.sel[0]]) : null;
  }
  // Only the selected areas, at the size of the page, with everything else transparent.
  function saveSelected() {
    if (!S.labels || !S.sel.length) return;
    var c = document.createElement('canvas'); c.width = S.w; c.height = S.h;
    var ctx = c.getContext('2d'), img = ctx.createImageData(S.w, S.h), u = new Uint32Array(img.data.buffer), lab = S.labels;
    var lut = new Uint32Array(S.K + 1);
    S.sel.forEach(function (L) { lut[L] = abgr(S.colors[L]); });
    for (var i = 0; i < S.N; i++) u[i] = lut[lab[i]];
    ctx.putImageData(img, 0, 0);
    var nm = (selectionName() || 'selected').replace(/[<>:"\/\\|?*#\x00-\x1f]/g, '').trim() || 'selected';
    saveCanvas(c, S.name + '_' + nm + '_flat.png');
  }
  /* The arrow beside Save flat: save the whole flat, or only the selection. */
  (function () {
    var btn = $('#btnExportMore'), menu = $('#exportMenu'), items = [$('#exWhole'), $('#exSel')];
    var close = function (back) {
      if (menu.hidden) return;
      menu.hidden = true; btn.setAttribute('aria-expanded', 'false');
      if (back) btn.focus(); else vp.focus();   // so the page's keys work again
    };
    var open = function () {
      var n = S.sel.length, nm = n ? selectionName() : null;
      items[1].disabled = !n;
      $('#exSelNote').textContent = !n ? (region ? 'Not for a lasso selection: select whole areas' : 'Select a group or areas first')
        : (nm ? nm + (n > 1 ? ', ' + n + ' areas' : '') : n + ' areas') + '; the rest is transparent';
      menu.hidden = false; btn.setAttribute('aria-expanded', 'true');
      items[0].focus();
    };
    btn.addEventListener('click', function () { if (menu.hidden) open(); else close(); });
    items[0].addEventListener('click', function () { close(); saveFlat(); });
    items[1].addEventListener('click', function () { close(); saveSelected(); });
    menu.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey) return;
      e.stopPropagation();   // these keys mean something else on the page
      if (e.key === 'Escape') { e.preventDefault(); close(true); }
      else if (e.key === 'Tab') close();
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        var next = items[1 - items.indexOf(document.activeElement)];
        if (next && !next.disabled) next.focus();
      }
    });
    document.addEventListener('pointerdown', function (e) { if (!e.target.closest('.split')) close(); }, true);
  })();
  $('#btnExportFlat').addEventListener('click', saveFlat);
  $('#btnExportInk').addEventListener('click', function () {
    if (!S.gray) return;
    var c = document.createElement('canvas'); c.width = S.w; c.height = S.h;
    var ctx = c.getContext('2d'), img = ctx.createImageData(S.w, S.h), u = new Uint32Array(img.data.buffer);
    for (var i = 0; i < S.N; i++) u[i] = S.ink[i] ? 0xFF000000 : 0xFFFFFFFF;
    ctx.putImageData(img, 0, 0);
    saveCanvas(c, S.name + '_ink.png');
  });

  /* ------------------------------------------------------------------ */
  /* Loading a flat                                                     */
  /* ------------------------------------------------------------------ */
  // Replaces the flat with the one in a PNG of the same size. Each colour in it becomes one locked
  // area, in a single undo step. The gap lines, merges and lassos stay underneath, for unlocking.
  var MAX_FLAT_COLORS = 10000;
  // The areas of a flat: { labels: pixel -> 1.., colors: [0, 0xRRGGBB..] }, or { error } when the
  // pixels (ABGR) are not a hard-edged flat.
  function readFlat(u, w, h) {
    var N = w * h, labels = new Int32Array(N), colors = [0], first = [0], of = new Map(), i, k = 0, last = -1;
    for (i = 0; i < N; i++) {
      var v = u[i];
      if (v !== last) {
        if (v >>> 24 !== 255) return { error: 'It has transparent parts. Fill them with a colour, or put a background under the flat, and save it again.' };
        last = v;
        k = of.get(v);
        if (!k) {
          k = colors.length;
          if (k > MAX_FLAT_COLORS) return { error: 'It has more than ' + fmt(MAX_FLAT_COLORS) + ' colours, so it is not a hard-edged flat. Painting, a photo, or a JPEG saved as PNG does this.' };
          of.set(v, k);
          colors.push((v & 255) << 16 | (v & 0xFF00) | (v >> 16 & 255));
          first.push(i);
        }
      }
      labels[i] = k;
    }
    // A soft edge leaves shades between the two colours it separates, too thin to hold a 3 x 3 block;
    // a gradient or JPEG noise leaves shades right beside an almost equal one.
    var K = colors.length - 1, solid = new Uint8Array(K + 1), rows = new Uint8Array(w), x, y;
    for (y = 0, i = 0; y < h; y++) {
      for (x = 0; x < w; x++, i++) {
        k = labels[i];
        if (x < 2 || labels[i - 1] !== k || labels[i - 2] !== k) { rows[x] = 0; continue; }
        rows[x] = y && labels[i - w] === k ? Math.min(3, rows[x] + 1) : 1;
        if (rows[x] === 3) solid[k] = 1;
      }
    }
    var soft = 0, ch = function (c) { return [c >> 16 & 255, c >> 8 & 255, c & 255]; };
    for (k = 1; k <= K; k++) {
      var c = ch(colors[k]), px = first[k] % w, py = (first[k] - px) / w, near = [], seen = new Set([k]), hit = false;
      for (y = Math.max(0, py - 3); y <= Math.min(h - 1, py + 3); y++) for (x = Math.max(0, px - 3); x <= Math.min(w - 1, px + 3); x++) {
        var m = labels[y * w + x];
        if (m === k) continue;
        if (!seen.has(m)) { seen.add(m); near.push(ch(colors[m])); }
        if (Math.abs(x - px) < 2 && Math.abs(y - py) < 2) { var q = ch(colors[m]); if (Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2]) <= 10) hit = true; }
      }
      for (var a = 0; a < near.length && !hit && !solid[k]; a++) for (var b = a + 1; b < near.length && !hit; b++) hit = isBetween(c, near[a], near[b]);
      if (hit) soft++;
    }
    if (soft > Math.max(8, K * 0.02)) return { error: 'It has soft edges: ' + fmt(soft) + ' of its ' + fmt(K) + ' colours are in-between shades. A soft brush, anti-aliasing, resizing or a JPEG does this. Flater needs hard edges.' };
    return { labels: labels, colors: colors };
  }
  // Is colour c a blend of a and b (each [r, g, b])?
  function isBetween(c, a, b) {
    var d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], n = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    if (!n) return false;
    var t = ((c[0] - a[0]) * d[0] + (c[1] - a[1]) * d[1] + (c[2] - a[2]) * d[2]) / n;
    return t > -0.15 && t < 1.15 && Math.hypot(c[0] - a[0] - t * d[0], c[1] - a[1] - t * d[1], c[2] - a[2] - t * d[2]) <= 6;
  }
  var lfDlg = $('#loadFlat');
  function flatMsg(t, working) {
    var o = $('#lfMsg');
    o.hidden = !t; o.textContent = t || '';
    o.classList.toggle('busy', !!working);
    $('#lfChoose').disabled = !!working;
  }
  function openLoadFlat() {
    if (!S.labels || lfDlg.open) return;
    closeRecolor(true);
    $('#lfSize').textContent = S.w + ' × ' + S.h + ' px';
    flatMsg('');
    lfDlg.showModal();
    $('#lfChoose').focus();
  }
  function loadFlatFile(file) {
    if (!file || $('#lfChoose').disabled) return;
    var no = function (why) { flatMsg(file.name + ' was not loaded. ' + why); };
    flatMsg('Checking ' + file.name + '…', true);
    var gray = S.gray;   // the page it was chosen for
    file.arrayBuffer().then(function (buf) {
      if (sniffType(new Uint8Array(buf)) !== 'image/png') { no('It is not a PNG file.'); return; }
      return decode(new Blob([buf], { type: 'image/png' })).then(function (src) {
        var w = src.width, h = src.height;
        if (w !== S.w || h !== S.h) { no('It is ' + w + ' × ' + h + ' px, and this page is ' + S.w + ' × ' + S.h + ' px. They must be the same size.'); return; }
        // let the message show before the page is busy
        return new Promise(function (res) { setTimeout(res, 30); }).then(function () {
          var c = document.createElement('canvas'); c.width = w; c.height = h;
          var ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(src, 0, 0);
          var f = readFlat(new Uint32Array(ctx.getImageData(0, 0, w, h).data.buffer), w, h);
          if (f.error) { no(f.error); return; }
          if (!lfDlg.open || S.gray !== gray) return;   // cancelled while it was read
          lfDlg.close();
          useFlat(f, file.name);
        });
      });
    }).catch(function (err) { console.error(err); no('It could not be read.'); });
  }
  function useFlat(f, name) {
    var colors = f.colors, used = new Set(colors.slice(1)), moved = 0, names = new Map(), kept = 0, grps = new Map();
    // pure black and white stay ink and paper, so an area with one of them moves a shade
    colors.forEach(function (c, k) {
      if (!k || (c !== 0 && c !== 0xFFFFFF)) return;
      colors[k] = nearestFree(c, function (q) { return used.has(q); });
      used.add(colors[k]); moved++;
    });
    S.edits.locks.forEach(function (lk) { if (lk.n) names.set(lk.c >>> 0, lk.n); if (lk.g) grps.set(lk.c >>> 0, lk.g); });
    var locks = [];
    masksBy(function (p) { return f.labels[p]; }).forEach(function (rle, k) {
      var e = { id: addMask(rle), c: colors[k], fx: 1 }, n = names.get(e.c);
      if (n) { e.n = n; kept++; }
      inGroup(e, grps.get(e.c));
      locks.push(e);
    });
    var open = openLassoOf();
    if (lasso) dropLasso();
    S.pendingRelock = null;
    S.sel = [];
    var full = new Set();
    locks.forEach(function (lk) { groupChain(lk.g).forEach(function (id) { full.add(id); }); });
    commit(function (ed) {
      ed.locks = locks;
      ed.groups = ed.groups.filter(function (g) { return full.has(g.id); });   // groups left with nothing go
    }, false);
    if (open) S.undoX[S.undoX.length - 1].open = open;   // a lasso being drawn comes back with the undo
    if (region) setRegion(null);
    updateUndoButtons();
    status('Loaded ' + name + ': ' + fmt(locks.length) + (locks.length === 1 ? ' area' : ' areas') + ', all locked' +
      (names.size ? ', ' + kept + ' of ' + names.size + ' names kept' : '') +
      (moved ? '. Pure black or white became the nearest free shade' : '') + '. Ctrl+Z undoes it.');
  }
  $('#btnLoadFlat').addEventListener('click', function () { this.blur(); openLoadFlat(); });
  $('#lfCancel').addEventListener('click', function () { lfDlg.close(); });
  $('#lfChoose').addEventListener('click', function () { $('#flatInput').click(); });
  $('#flatInput').addEventListener('change', function () { loadFlatFile(this.files[0]); this.value = ''; });

  /* ------------------------------------------------------------------ */
  /* Project files                                                      */
  /* ------------------------------------------------------------------ */
  // A .flater file is JSON: the original ink file (base64, byte for byte), the settings, the edits,
  // undo history and view, plus a snapshot of the finished flat so it reopens exactly as saved.
  var PROJECT_FORMAT = 'flater-project', PROJECT_VERSION = 1;

  // Everything the segmentation depends on. S.base is current when its key matches this.
  function inputsSig() { return JSON.stringify([S.params, S.edits.strokes, S.edits.seeds]); }

  function updateTitle() {
    document.title = (S.dirty ? '• ' : '') + (S.name ? S.name + ' — ' : '') + 'Flater';
    $('#btnSaveProject').classList.toggle('dirty', !!S.dirty);
    $('#btnSaveProject').title = (S.dirty ? 'Unsaved changes. ' : '') + 'Save settings and edits as a .flater project to reopen later (Ctrl+S; Ctrl+Shift+S to save as a new file)';
  }
  function markDirty() {
    if (!S.gray) return;
    S.dirty = true;
    updateTitle();
    scheduleAutosave();
  }
  function confirmDiscard() {
    if (!S.dirty) return true;
    if (!window.confirm('Discard the unsaved changes to ' + S.name + '?')) return false;
    S.dirty = false;
    clearAutosave();
    return true;
  }

  function bytesToB64(b) {
    var parts = [];
    for (var i = 0; i < b.length; i += 0x8000) parts.push(String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)));
    return btoa(parts.join(''));
  }
  function b64ToBytes(str) {
    var bin = atob(str), b = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    return b;
  }
  function projectError(msg) { var e = new Error(msg); e.flater = true; return e; }

  // Base labels as a lossless PNG, label number in the RGB channels: compact, and decoded natively.
  function labelsToPng(labels, w, h) {
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    var ctx = c.getContext('2d'), img = ctx.createImageData(w, h), u = new Uint32Array(img.data.buffer);
    for (var i = 0; i < labels.length; i++) u[i] = (0xFF000000 | labels[i]) >>> 0;
    ctx.putImageData(img, 0, 0);
    return new Promise(function (res, rej) {
      c.toBlob(function (blob) { blob ? blob.arrayBuffer().then(function (ab) { res(new Uint8Array(ab)); }, rej) : rej(new Error('PNG encoding failed')); }, 'image/png');
    });
  }
  function pngToLabels(bytes, w, h, K) {
    return createImageBitmap(new Blob([bytes], { type: 'image/png' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
      .then(function (bmp) {
        if (bmp.width !== w || bmp.height !== h) return null;
        var c = document.createElement('canvas'); c.width = w; c.height = h;
        var ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0);
        var u = new Uint32Array(ctx.getImageData(0, 0, w, h).data.buffer), labels = new Int32Array(w * h);
        for (var i = 0; i < labels.length; i++) {
          var L = u[i] & 0xFFFFFF;
          if (L < 1 || L > K) return null; // damaged snapshot: re-flat instead
          labels[i] = L;
        }
        return labels;
      });
  }

  // withSnapshot: also store the finished flat (skipped by autosave, which re-flats on restore)
  function buildProject(withSnapshot) {
    var P = {
      format: PROJECT_FORMAT, version: PROJECT_VERSION, app: 'Flater',
      savedAt: new Date().toISOString(),
      name: S.name,
      width: S.w, height: S.h,
      image: { name: S.src.name, type: S.src.type, bytes: S.src.bytes },
      dpi: currentDpi(),
      params: JSON.parse(JSON.stringify(S.params)),
      edits: JSON.parse(JSON.stringify(S.edits)),
      // steps that only changed the selection are not saved: they mean nothing once the page is closed
      undo: S.undo.filter(function (str, i) { return !(S.undoX[i] && S.undoX[i].only); }),
      redo: S.redo.filter(function (str, i) { return !(S.redoX[i] && S.redoX[i].only); }),
      masks: usedMasks(),
      view: { z: S.view.z, tx: S.view.tx, ty: S.view.ty },
      viewMode: S.viewMode,
      inkOpacity: +$('#inkOpacity').value,
      showGuides: $('#showGuides').checked,
      autoGen: $('#autoGen').checked,
      closedGroups: S.edits.groups.map(function (g) { return g.id; }).filter(function (id) { return S.closed.has(id); })
    };
    if (!withSnapshot || !S.base || S.baseKey !== inputsSig()) return Promise.resolve(P);
    var base = S.base;
    return labelsToPng(base.labels, S.w, S.h).then(function (png) {
      P.snapshot = { engine: S.baseEngine, K: base.K, colors: Array.prototype.slice.call(base.colors), labels: png };
      return P;
    });
  }
  function usedMasks() {
    var ids = new Set(), out = {}, re = /"id":"(m[0-9a-z]+)"/g, m;
    S.edits.locks.forEach(function (lk) { ids.add(lk.id); });
    S.undo.concat(S.redo).forEach(function (str) { re.lastIndex = 0; while ((m = re.exec(str))) ids.add(m[1]); });
    ids.forEach(function (id) { if (S.masks.has(id)) out[id] = S.masks.get(id); });
    return out;
  }
  function projectBlob(P) {
    var out = {};
    Object.keys(P).forEach(function (k) { out[k] = P[k]; });
    out.masks = {};
    Object.keys(P.masks || {}).forEach(function (id) { var a = P.masks[id]; out.masks[id] = bytesToB64(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)); });
    out.image = { name: P.image.name, type: P.image.type, data: bytesToB64(P.image.bytes) };
    if (P.snapshot) out.snapshot = { engine: P.snapshot.engine, K: P.snapshot.K, colors: P.snapshot.colors, labels: bytesToB64(P.snapshot.labels) };
    return new Blob([JSON.stringify(out)], { type: 'application/json' });
  }
  function parseProject(text) {
    var o;
    try { o = JSON.parse(text); } catch (e) { throw projectError('It is not a Flater project file.'); }
    if (!o || o.format !== PROJECT_FORMAT) throw projectError('It is not a Flater project file.');
    if (o.version > PROJECT_VERSION) throw projectError('It was saved by a newer version of Flater.');
    if (!o.image || !o.image.data) throw projectError('The project has no ink image.');
    o.image.bytes = b64ToBytes(o.image.data); delete o.image.data;
    if (o.snapshot && o.snapshot.labels) o.snapshot.labels = b64ToBytes(o.snapshot.labels);
    var masks = {};
    Object.keys(o.masks || {}).forEach(function (id) {
      var b = b64ToBytes(o.masks[id]);
      if (b.length % 8 === 0) masks[id] = new Uint32Array(b.buffer, 0, b.length / 4);
    });
    o.masks = masks;
    return normalizeProject(o);
  }
  function normalizeProject(P) {
    var ed = P.edits || {};
    P.edits = fullEdits(ed);
    // a damaged file could have groups inside each other in a ring: those go to the top level
    P.edits.groups.forEach(function (g) {
      for (var up = g.p, seen = [g.id]; up; ) {
        if (seen.indexOf(up) >= 0) { delete g.p; break; }
        seen.push(up);
        var u = P.edits.groups.filter(function (q) { return q.id === up; })[0];
        up = u && u.p;
      }
    });
    P.undo = Array.isArray(P.undo) ? P.undo : [];
    P.redo = Array.isArray(P.redo) ? P.redo : [];
    P.params = P.params || {};
    P.masks = P.masks || {};
    P.name = P.name || String(P.image.name || 'page').replace(/\.[^.]+$/, '');
    return P;
  }

  function openProject(P, handle) {
    var img = new Blob([P.image.bytes], { type: P.image.type || sniffType(P.image.bytes) });
    return decode(img).then(function (src) {
      var snap = P.snapshot, w = src.width, h = src.height;
      var getBase = snap && snap.labels && snap.colors && snap.colors.length === snap.K + 1
        ? pngToLabels(snap.labels, w, h, snap.K).catch(function () { return null; })
        : Promise.resolve(null);
      return getBase.then(function (labels) {
        var base = labels ? { engine: snap.engine, base: { labels: labels, K: snap.K, colors: Uint32Array.from(snap.colors) } } : null;
        var dpi = P.dpi != null ? P.dpi : detectDpi(P.image.bytes);
        setImage(src, P.image.name || P.name, dpi, { bytes: P.image.bytes, type: img.type, name: P.image.name || P.name }, { P: P, base: base });
        S.fileHandle = handle || null;
      });
    });
  }

  function saveProject(saveAs) {
    if (!S.gray || !S.src) return;
    var fileName = S.name + '.flater';
    if (window.showSaveFilePicker) {
      // ask for the file first: the picker needs the click that started this
      var getHandle = (!saveAs && S.fileHandle) ? ensureWritable(S.fileHandle) : window.showSaveFilePicker({
        suggestedName: fileName,
        types: [{ description: 'Flater project', accept: { 'application/json': ['.flater'] } }]
      });
      getHandle.then(function (h) {
        status('Saving ' + h.name + '…');
        return buildProject(true).then(function (P) {
          return h.createWritable().then(function (wr) { return wr.write(projectBlob(P)).then(function () { return wr.close(); }); });
        }).then(function () { S.fileHandle = h; projectSaved(h.name); });
      }).catch(function (err) {
        if (err && err.name === 'AbortError') { status('Save cancelled'); return; }
        console.error(err);
        status('Could not save the project: ' + (err && err.message || err));
      });
      return;
    }
    status('Saving ' + fileName + '…');
    buildProject(true).then(function (P) {
      download(projectBlob(P), fileName);
      projectSaved(fileName);
    }).catch(function (err) { console.error(err); status('Could not save the project: ' + (err && err.message || err)); });
  }
  function ensureWritable(h) {
    if (!h.queryPermission) return Promise.resolve(h);
    return h.queryPermission({ mode: 'readwrite' }).then(function (p) {
      if (p === 'granted') return h;
      return h.requestPermission({ mode: 'readwrite' }).then(function (q) {
        if (q !== 'granted') throw new Error('Flater was not allowed to write to ' + h.name + '. Use Save as.');
        return h;
      });
    });
  }
  function projectSaved(name) {
    S.dirty = false;
    clearTimeout(autosaveTimer);
    clearAutosave();
    updateTitle();
    status('Saved project ' + name + (S.baseKey === inputsSig() ? '' : ' (settings saved; flats were not generated yet)'));
  }
  $('#btnSaveProject').addEventListener('click', function (e) { saveProject(e.shiftKey); });
  $('#dpi').addEventListener('input', markDirty);
  window.addEventListener('beforeunload', function (e) {
    if (!S.dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });

  /* Autosave: the latest unsaved state goes to this browser's storage, offered back on the next visit. */
  var autosaveTimer = 0;
  function idb() {
    return new Promise(function (res, rej) {
      if (!window.indexedDB) { rej(new Error('no IndexedDB')); return; }
      var rq = indexedDB.open('flater', 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore('autosave'); };
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { rej(rq.error); };
    });
  }
  function idbDo(mode, fn) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('autosave', mode), rq = fn(tx.objectStore('autosave'));
        tx.oncomplete = function () { db.close(); res(rq && rq.result); };
        tx.onerror = tx.onabort = function () { db.close(); rej(tx.error); };
      });
    });
  }
  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(function () {
      if (!S.dirty || !S.src) return;
      buildProject(false).then(function (P) {
        return idbDo('readwrite', function (st) { return st.put(P, 'last'); });
      }).catch(function (err) { console.warn('Autosave failed', err); });
    }, 1500);
  }
  function clearAutosave() {
    clearTimeout(autosaveTimer);
    idbDo('readwrite', function (st) { return st.delete('last'); }).catch(function () {});
  }
  function offerRestore() {
    idbDo('readonly', function (st) { return st.get('last'); }).then(function (P) {
      if (!P || P.format !== PROJECT_FORMAT || !P.image || !P.image.bytes || S.gray) return;
      var when = new Date(P.savedAt), box = $('#restore');
      $('#restoreText').textContent = 'Unsaved work on ' + P.name + ' from ' + when.toLocaleString() + '.';
      box.hidden = false;
      $('#btnRestore').onclick = function () {
        box.hidden = true;
        status('Restoring ' + P.name + '…');
        afterFlatNote = 'Restored unsaved work on ' + P.name + '. Save the project to keep it.';
        openProject(normalizeProject(P), null).then(function () {
          markDirty(); // still not saved to a file
        }).catch(function (err) { console.error(err); status('Could not restore: ' + (err && err.message || err)); });
      };
      $('#btnDiscardRestore').onclick = function () { box.hidden = true; clearAutosave(); };
    }).catch(function () {});
  }

  /* ------------------------------------------------------------------ */
  /* Files, keyboard, misc                                              */
  /* ------------------------------------------------------------------ */
  function openPicker() {
    if (!window.showOpenFilePicker) { $('#fileInput').click(); return; }
    window.showOpenFilePicker({
      types: [{ description: 'Ink page or Flater project', accept: {
        'image/*': ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'],
        'application/json': ['.flater'] } }]
    }).then(function (hs) {
      return hs[0].getFile().then(function (f) { loadFile(f, hs[0]); });
    }).catch(function (err) { if (!err || err.name !== 'AbortError') { console.error(err); $('#fileInput').click(); } });
  }
  $('#btnOpen').addEventListener('click', openPicker);
  $('#btnOpen2').addEventListener('click', openPicker);
  $('#fileInput').addEventListener('change', function () { if (this.files[0]) loadFile(this.files[0]); this.value = ''; });

  var dragDepth = 0;
  window.addEventListener('dragenter', function (e) { if (hasFiles(e)) { dragDepth++; $('#dropShade').hidden = false; e.preventDefault(); } });
  window.addEventListener('dragleave', function () { if (--dragDepth <= 0) { dragDepth = 0; $('#dropShade').hidden = true; } });
  window.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', function (e) {
    dragDepth = 0; $('#dropShade').hidden = true;
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (lfDlg.open) { loadFlatFile(e.dataTransfer.files[0]); return; }   // dropped on the Load flat window
    var item = e.dataTransfer.items && e.dataTransfer.items[0];
    var handle = item && item.getAsFileSystemHandle ? item.getAsFileSystemHandle() : null; // must be asked during the drop
    loadFile(e.dataTransfer.files[0], handle);
  });
  function hasFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0; }
  window.addEventListener('paste', function (e) {
    if (lfDlg.open) return;
    var items = e.clipboardData && e.clipboardData.files;
    if (items && items[0] && /^image\//.test(items[0].type)) loadFile(items[0]);
  });

  // Shift / Ctrl held change the Lasso cursor to show what a lasso started now would do; Alt turns
  // the Fill tool into an eyedropper
  function trackMods(e) {
    // Alt on its own would open the browser's menu: not while it is the Fill tool's eyedropper or
    // the Lasso tool's join
    if (e.key === 'Alt' && (S.tool === 'fill' || S.tool === 'lasso') && e.preventDefault) e.preventDefault();
    var sh = e.shiftKey, ct = e.ctrlKey || e.metaKey, al = !!e.altKey;
    if (sh === mods.shift && ct === mods.ctrl && al === mods.alt) return;
    mods.shift = sh; mods.ctrl = ct; mods.alt = al;
    if (S.tool === 'lasso' && S.w) { drawPiece(); setCursor(); }
    if (S.tool === 'fill' && S.w) { drawFillPreview(); setCursor(); }
  }
  window.addEventListener('keydown', trackMods, true);
  window.addEventListener('keyup', trackMods, true);
  window.addEventListener('blur', function () { trackMods({ shiftKey: false, ctrlKey: false, metaKey: false, altKey: false }); });
  window.addEventListener('keydown', function (e) {
    var k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    if (lfDlg.open) { if (mod && /^[soedizyg]$/.test(k)) e.preventDefault(); return; }   // the Load flat window has the keys
    if (mod && k === 's') { e.preventDefault(); saveProject(e.shiftKey); return; }
    // Ctrl+D works from the settings boxes too: it means nothing there, and
    // otherwise Firefox would take it as "bookmark this page". e.code keeps it on
    // the D key with non-Latin keyboard layouts.
    if (mod && !e.shiftKey && !e.altKey && (k === 'd' || e.code === 'KeyD')) { e.preventDefault(); deselectAll(); return; }
    // Ctrl+I inverts; e.code keeps it on the I key with other layouts, and Firefox would open Page Info
    if (mod && !e.shiftKey && !e.altKey && (k === 'i' || e.code === 'KeyI')) {
      if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
      e.preventDefault(); invertSelection(); return;
    }
    if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
    if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); redo(); return; }
    if (mod && k === 'o') { e.preventDefault(); openPicker(); return; }
    if (mod && !e.altKey && (k === 'g' || e.code === 'KeyG')) { e.preventDefault(); if (e.shiftKey) ungroupSelected(); else groupSelected(); return; }
    if (mod && k === 'e') { e.preventDefault(); mergeSelected(); return; }
    if (mod) return;
    if (e.altKey && (k === 'g' || e.code === 'KeyG')) { e.preventDefault(); if (!e.repeat) openGroupMenu(); return; }
    if (k === 'tab' && !e.shiftKey && !e.altKey && S.w) { e.preventDefault(); if (!e.repeat) toggleFull(); return; }
    if (k === ' ') { spaceDown = true; vp.style.cursor = 'grab'; e.preventDefault(); return; }
    var tools = { v: 'pick', m: 'merge', b: 'barrier', e: 'erase', g: 'fill', l: 'lasso' };
    if (tools[k]) { setTool(tools[k]); return; }
    // views: A all (flat + original ink), F flat, C clean ink, O original
    var views = { a: 'both', f: 'flat', c: 'ink', o: 'orig' };
    if (views[k] && !e.altKey) { viewKeyDown(e, views[k]); return; }
    if (k === '[') setBrush(S.brush - 1);
    else if (k === ']') setBrush(S.brush + 1);
    else if (k === '0') fit();
    else if (k === '1') { var r = vp.getBoundingClientRect(); zoomAt(1 / S.view.z, r.width / 2, r.height / 2); }
    else if (k === 'escape') { if (!closeHelp() && !closeRecolor() && !cancelLasso()) deselectAll(); }
    else if (k === 'enter' && lassoOpen()) { e.preventDefault(); closeLasso(); }
    else if (k === 'enter' && region) { e.preventDefault(); finishRegion(); }
    else if (k === 'enter' && S.sel.length >= 2) { e.preventDefault(); mergeSelected(); }
    else if (k === 'k') toggleLock();
    else if (k === 'f2') { e.preventDefault(); focusName(); }
  });
  window.addEventListener('keyup', function (e) {
    if (e.key === ' ') { spaceDown = false; setTool(S.tool); }
    viewKeyUp(e.code || e.key);
  });
  // the window lost the keys (Alt+Tab, for example): a held view goes back as if let go
  window.addEventListener('blur', function () { viewKeyUp(null, true); });

  function status(t) {
    var o = $('#statusOut');
    o.textContent = t; o.title = t;
    if (document.body.classList.contains('full')) showToast(t);
  }
  // In full screen the status bar is hidden, so its messages show over the page for a moment.
  var toastTimer = 0;
  function showToast(t) {
    var o = $('#toast');
    o.textContent = t; o.hidden = !t;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, clamp(1500 + t.length * 45, 2200, 8000));
  }
  function hideToast() { clearTimeout(toastTimer); $('#toast').hidden = true; }
  function setBusy(t) {
    if (!t) { $('#busy').hidden = true; return; }
    $('#busy').hidden = false; $('#busyText').textContent = t;
  }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  // init
  syncParamInputs();
  setTool('pick');
  setBrush(3);
  applyViewMode();
  renderPalette();
  updateTitle();
  offerRestore();

  // Dev convenience: ?sample=path/to/ink.jpg (only when served over http)
  var sample = new URLSearchParams(location.search).get('sample');
  if (sample && /^[\w\-./]+$/.test(sample)) {
    fetch(sample).then(function (r) { return r.blob(); }).then(function (b) {
      loadFile(new File([b], sample.split('/').pop(), { type: b.type }));
    });
  }
})();
