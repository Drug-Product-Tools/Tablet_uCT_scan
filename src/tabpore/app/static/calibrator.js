'use strict';
// tabpore Interactive Slice Calibrator: real micro-CT slice live segmentation & point-and-click label calibration.
(function (global) {
  const CLASSES = [
    {id: 'pore', label: 'Pore (air / void)', shortLabel: 'Pore', hint: 'Dark empty void spaces', hex: '#EA580C', rgb: [234, 88, 12]},
    {id: 'powder_low', label: 'Low-density powder', shortLabel: 'Low-ρ powder', hint: 'Lower-grey excipient / binder', hex: '#0284C7', rgb: [2, 132, 199]},
    {id: 'powder_med', label: 'Medium-density powder', shortLabel: 'Med-ρ powder', hint: 'Primary sintered matrix', hex: '#059669', rgb: [5, 150, 105]},
    {id: 'powder_high', label: 'High-density powder', shortLabel: 'High-ρ powder', hint: 'Bright API / dense granule', hex: '#7C3AED', rgb: [124, 58, 237]},
  ];
  const BY_ID = Object.fromEntries(CLASSES.map(c => [c.id, c]));

  function decodeB64(b64) {
    const bin = atob(b64), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function applyDenoise(raw, w, h, mode) {
    if (mode === 'none') return raw;
    const out = new Uint8Array(w * h);
    if (mode === 'gaussian' || mode === 'auto') {
      for (let y = 0; y < h; y++) {
        const y0 = y > 0 ? y - 1 : 0, y2 = y < h - 1 ? y + 1 : h - 1;
        for (let x = 0; x < w; x++) {
          const x0 = x > 0 ? x - 1 : 0, x2 = x < w - 1 ? x + 1 : w - 1;
          const sum = raw[y0 * w + x0] + 2 * raw[y0 * w + x] + raw[y0 * w + x2]
            + 2 * raw[y * w + x0] + 4 * raw[y * w + x] + 2 * raw[y * w + x2]
            + raw[y2 * w + x0] + 2 * raw[y2 * w + x] + raw[y2 * w + x2];
          out[y * w + x] = (sum + 8) >> 4;
        }
      }
      return out;
    }
    const win = new Uint8Array(9);
    for (let y = 0; y < h; y++) {
      const y0 = y > 0 ? y - 1 : 0, y2 = y < h - 1 ? y + 1 : h - 1;
      for (let x = 0; x < w; x++) {
        const x0 = x > 0 ? x - 1 : 0, x2 = x < w - 1 ? x + 1 : w - 1;
        win[0] = raw[y0 * w + x0]; win[1] = raw[y0 * w + x]; win[2] = raw[y0 * w + x2];
        win[3] = raw[y * w + x0];  win[4] = raw[y * w + x];  win[5] = raw[y * w + x2];
        win[6] = raw[y2 * w + x0]; win[7] = raw[y2 * w + x]; win[8] = raw[y2 * w + x2];
        for (let i = 1; i < 9; i++) {
          const v = win[i]; let j = i - 1;
          while (j >= 0 && win[j] > v) { win[j + 1] = win[j]; j--; }
          win[j + 1] = v;
        }
        out[y * w + x] = win[4];
      }
    }
    return out;
  }

  function buildHist(grey, mask, fullMode) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < grey.length; i++) if (fullMode || mask[i]) hist[grey[i]]++;
    return hist;
  }

  function otsu(hist) {
    let total = 0, sumAll = 0;
    for (let i = 0; i < 256; i++) { total += hist[i]; sumAll += i * hist[i]; }
    if (!total) return 114;
    let wB = 0, sumB = 0, maxVar = -1, best = 114;
    for (let t = 0; t < 255; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sumAll - sumB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > maxVar) { maxVar = v; best = t; }
    }
    return best;
  }

  function iso50(hist) {
    const tO = otsu(hist);
    let airPeak = Math.max(4, Math.floor(tO * 0.5)), airMax = -1;
    for (let i = 2; i <= Math.max(8, tO); i++) {
      const s = (hist[i - 1] || 0) + hist[i] * 2 + (hist[i + 1] || 0);
      if (s > airMax) { airMax = s; airPeak = i; }
    }
    let solidPeak = Math.min(250, Math.ceil((tO + 255) * 0.5)), solidMax = -1;
    for (let i = Math.min(245, tO + 1); i <= 253; i++) {
      const s = (hist[i - 1] || 0) + hist[i] * 2 + (hist[i + 1] || 0);
      if (s > solidMax) { solidMax = s; solidPeak = i; }
    }
    return Math.round((airPeak + solidPeak) / 2);
  }

  function multiOtsu(hist) {
    const bins = 64, bHist = new Float64Array(bins);
    let total = 0;
    for (let i = 0; i < 256; i++) { bHist[i >> 2] += hist[i]; total += hist[i]; }
    if (!total) return [100, 178];
    const P = new Float64Array(bins + 1), S = new Float64Array(bins + 1);
    for (let i = 0; i < bins; i++) { const p = bHist[i] / total; P[i + 1] = P[i] + p; S[i + 1] = S[i] + i * p; }
    const muT = S[bins];
    let maxVar = -1, b1 = 24, b2 = 44;
    for (let t1 = 4; t1 < bins - 10; t1++) {
      const w0 = P[t1 + 1]; if (w0 < 0.015) continue;
      const m0 = S[t1 + 1] / w0;
      for (let t2 = t1 + 5; t2 < bins - 4; t2++) {
        const w1 = P[t2 + 1] - w0, w2 = 1 - P[t2 + 1];
        if (w1 < 0.015 || w2 < 0.015) continue;
        const m1 = (S[t2 + 1] - S[t1 + 1]) / w1, m2 = (S[bins] - S[t2 + 1]) / w2;
        const v = w0 * (m0 - muT) ** 2 + w1 * (m1 - muT) ** 2 + w2 * (m2 - muT) ** 2;
        if (v > maxVar) { maxVar = v; b1 = t1; b2 = t2; }
      }
    }
    return [b1 * 4 + 2, b2 * 4 + 2];
  }

  function sampleMean(grey, w, h, x, y, r = 0) {
    if (!r || r <= 0) return grey[y * w + x];
    let sum = 0, n = 0;
    const r2 = r * r;
    for (let dy = -r; dy <= r; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy > r2) continue;
        const xx = x + dx; if (xx < 0 || xx >= w) continue;
        sum += grey[yy * w + xx]; n++;
      }
    }
    return n ? sum / n : grey[y * w + x];
  }

  function evaluateLabels(grey, w, h, points, samplePoint) {
    const getG = samplePoint || (pt => sampleMean(grey, w, h, pt.x, pt.y, 0));
    const byClass = new Map();
    for (const pt of points) {
      const g = getG(pt);
      if (!byClass.has(pt.classId)) byClass.set(pt.classId, []);
      byClass.get(pt.classId).push(g);
    }
    if (byClass.size < 2) return null;
    const stats = [];
    byClass.forEach((vals, classId) => {
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const vr = vals.length > 1 ? vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length - 1) : 64;
      stats.push({classId, count: vals.length, mean, std: Math.sqrt(vr)});
    });
    stats.sort((a, b) => a.mean - b.mean);
    const ordered = stats.map(s => s.classId);
    const cuts = [];
    let minFisher = Infinity;
    for (let i = 0; i < stats.length - 1; i++) {
      const c1 = stats[i], c2 = stats[i + 1], den = c1.std + c2.std;
      const cut = den > 0.1 ? (c1.mean * c2.std + c2.mean * c1.std) / den : (c1.mean + c2.mean) / 2;
      cuts.push(Math.round(Math.max(4, Math.min(251, cut))));
      const f = ((c2.mean - c1.mean) ** 2) / (c1.std * c1.std + c2.std * c2.std + 12);
      if (f < minFisher) minFisher = f;
    }
    let ok = 0;
    for (const pt of points) {
      const g = getG(pt);
      let idx = 0; while (idx < cuts.length && g >= cuts[idx]) idx++;
      if (ordered[idx] === pt.classId) ok++;
    }
    const pIdx = ordered.indexOf('pore');
    const poreCut = pIdx >= 0 && pIdx < cuts.length ? cuts[pIdx] : cuts[0];
    return {
      orderedClasses: ordered, thresholds: cuts, poreThreshold: poreCut,
      accuracyPct: Math.round(100 * ok / points.length), correctCount: ok,
      fisherScore: isFinite(minFisher) ? minFisher : 0, classStats: stats,
    };
  }

  function createCalibrator(root, opts) {
    const cache = new Map();
    const st = {
      scanKey: null, zStart: 0, zEnd: 1, sliceZ: 0,
      slice: null, loading: false, error: null,
      viewMode: 'overlay', opacity: 0.55, splitPct: 50,
      activeTool: 'ask', sampleRadius: 0, points: [], pending: null, hover: null,
      methodOverride: null, // 'guided' when using user clicks
      prevMethod: 'otsu',
      guidedCuts: null, guidedClasses: null, appliedMsg: null,
      dragSplit: false, fetchSeq: 0, timer: null,
    };

    root.innerHTML = `
      <div class="cal-head">
        <div>
          <h3 class="card-title" style="display:flex;align-items:center;gap:7px">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color:var(--acc)"><circle cx="12" cy="12" r="10"/><line x1="22" y1="12" x2="18" y2="12"/><line x1="6" y1="12" x2="2" y2="12"/><line x1="12" y1="6" x2="12" y2="2"/><line x1="12" y1="22" x2="12" y2="18"/></svg>
            Interactive slice calibration
          </h3>
          <p class="card-sub">Preview segmentation live on your scan slice. Click pores and powders to label them—click any placed marker again to unclick and remove it.</p>
        </div>
        <div class="seg sm" id="cal-vmode" role="group" aria-label="Calibration view mode">
          <button type="button" data-vm="overlay" class="active">Overlay</button>
          <button type="button" data-vm="split">Split</button>
          <button type="button" data-vm="mask">Mask</button>
        </div>
      </div>

      <div class="cal-grid">
        <div style="display:grid;gap:10px">
          <div class="cal-tools" id="cal-tools" style="margin-bottom:0">
            <span style="font-size:11px;color:var(--mute);margin-right:2px">Click action:</span>
            <button type="button" class="cal-tool active" data-tool="ask">Ask on click</button>
            ${CLASSES.map(c => `<button type="button" class="cal-tool" data-tool="${c.id}" title="${c.hint}"><i class="sw" style="background:${c.hex}"></i>${c.shortLabel}</button>`).join('')}
          </div>
          <div class="cal-size-row">
            <div class="cal-size-pills" id="cal-sizes" role="group" aria-label="Click sample size">
              <span style="font-size:11px;color:var(--mute);margin-right:2px">Sample circle:</span>
              <button type="button" class="cal-sz active" data-r="0" title="Exact single pixel (no neighbor blending)">1 px</button>
              <button type="button" class="cal-sz" data-r="1" title="3 px circular patch">3 px</button>
              <button type="button" class="cal-sz" data-r="2" title="5 px circular patch">5 px</button>
              <button type="button" class="cal-sz" data-r="3" title="7 px circular patch">7 px</button>
            </div>
            <span id="cal-sz-hint" style="font-size:11px;color:var(--mute)">Exact pixel (no neighbor bleed)</span>
          </div>

          <div class="cal-stage" id="cal-stage">
            <canvas id="cal-cv"></canvas>
            <div id="cal-split-ui" hidden>
              <div class="cal-split-bar" id="cal-split-bar" style="left:50%"><div class="cal-split-knob">↔</div></div>
              <div class="cal-tag l">Raw CT</div>
              <div class="cal-tag r">Segmented</div>
            </div>
            <div id="cal-pins"></div>
            <div id="cal-pending"></div>
            <div class="cal-probe">
              <span id="cal-probe-txt">Click inside tablet to label · Click a marker to remove it</span>
              <span id="cal-probe-z">z = 0</span>
            </div>
            <div id="cal-ov" hidden style="position:absolute;inset:0;display:grid;place-items:center;background:rgba(9,15,23,.72);color:#CBD5E1;font:500 12px var(--font-mono)">Loading slice…</div>
          </div>

          <div class="grid-2col" style="gap:12px">
            <label class="field" style="gap:4px">
              <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--mute)">
                <span>Test slice</span>
                <span class="mono" id="cal-z-lbl">z = 0</span>
              </div>
              <input type="range" id="cal-z" class="lab-slider" min="0" max="1" value="0">
            </label>
            <div id="cal-op-wrap">
              <label class="field" style="gap:4px">
                <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--mute)">
                  <span>Mask opacity</span>
                  <span class="mono" id="cal-op-lbl">55%</span>
                </div>
                <input type="range" id="cal-op" class="lab-slider" min="15" max="90" value="55">
              </label>
            </div>
            <div id="cal-mode-hint" hidden style="display:flex;align-items:flex-end;font-size:11.5px;color:var(--mute);padding-bottom:4px"></div>
          </div>
        </div>

        <div style="display:grid;gap:14px">
          <div class="cal-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
              <span style="font-size:12.5px;font-weight:600;color:var(--ink-strong)">Live method comparison</span>
              <span class="mono" id="cal-cuts-lbl" style="font-size:11px;color:var(--mute)"></span>
            </div>
            <div class="grid-2col" style="gap:10px">
              <label class="field" style="gap:4px">
                <span style="font-size:11px">Segmentation method</span>
                <select id="cal-method" style="height:32px;font-size:12px">
                  <option value="otsu">Otsu (2-phase auto)</option>
                  <option value="multiotsu">Multi-Otsu (pores + 2 powders)</option>
                  <option value="iso50">ISO-50 (peak midpoint)</option>
                  <option value="manual">Manual threshold</option>
                  <option value="guided">Label-guided (your clicks)</option>
                </select>
              </label>
              <label class="field" style="gap:4px">
                <span style="font-size:11px">Noise filter</span>
                <select id="cal-denoise" style="height:32px;font-size:12px">
                  <option value="auto">Automatic (CNR-adaptive)</option>
                  <option value="gaussian">Gaussian σ = 0.5</option>
                  <option value="median">Median 3×3 (edge-preserving)</option>
                  <option value="none">None (raw slice)</option>
                </select>
              </label>
            </div>

            <div id="cal-man-wrap" hidden>
              <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--mute);margin-bottom:4px">
                <span>Manual pore threshold</span>
                <span class="mono" id="cal-man-lbl" style="color:var(--ink-strong);font-weight:600"></span>
              </div>
              <input type="range" id="cal-man" class="lab-slider" min="8" max="248" value="115" style="width:100%">
            </div>

            <div>
              <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--mute);margin-bottom:4px">
                <span>Slice grey-value histogram (dark pores → bright solid)</span>
                <span class="mono" id="cal-range-lbl">0–255</span>
              </div>
              <svg id="cal-hist" viewBox="0 0 256 68" class="cal-hist" role="img" aria-label="Slice intensity histogram"></svg>
            </div>

            <div style="padding-top:8px;border-top:1px solid var(--rule);display:grid;gap:8px">
              <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;font-size:12px">
                <span id="cal-por-lbl" style="color:var(--mute)"></span>
                <span id="cal-acc-lbl" class="mono" style="font-size:11px;font-weight:600"></span>
              </div>
              <div class="phase-grid" id="cal-phases"></div>
            </div>
          </div>

          <div class="cal-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
              <span id="cal-pts-head" style="font-size:12.5px;font-weight:600;color:var(--ink-strong)">Identified regions (0)</span>
              <div style="display:flex;align-items:center;gap:10px">
                <button type="button" id="cal-seed" style="border:0;background:transparent;color:var(--acc);font:500 11.5px var(--font-sans);cursor:pointer;padding:0">Auto-sample 4 phases</button>
                <button type="button" id="cal-clear" hidden style="border:0;background:transparent;color:var(--mute);font:500 11.5px var(--font-sans);cursor:pointer;padding:0">Clear</button>
              </div>
            </div>
            <div id="cal-pts-body"></div>
          </div>
        </div>
      </div>
    `;

    const q = id => root.querySelector('#' + id);
    const cv = q('cal-cv'), stage = q('cal-stage');

    const toRaw = (g255) => {
      if (!st.slice) return g255;
      const {lo, hi} = st.slice;
      return +(lo + (g255 / 255) * (hi - lo)).toPrecision(5);
    };
    const fromRaw = (rawVal) => {
      if (!st.slice || rawVal == null || !isFinite(rawVal)) return 115;
      const {lo, hi} = st.slice;
      return Math.round(Math.max(4, Math.min(251, ((rawVal - lo) / Math.max(hi - lo, 1e-6)) * 255)));
    };

    function getWorkingGrey() {
      if (!st.slice) return null;
      const cfg = opts.getConfig();
      const raw = cfg.pores_are_bright ? st.slice.invGrey : st.slice.grey;
      return applyDenoise(raw, st.slice.w, st.slice.h, cfg.denoise);
    }

    function activePoints() {
      const onSlice = st.points.filter(p => p.z === st.sliceZ);
      return new Set(onSlice.map(p => p.classId)).size >= 2 ? onSlice : st.points;
    }

    function pointGrey(pt, curFil, denoiseMode) {
      const cfg = opts.getConfig();
      const mode = denoiseMode != null ? denoiseMode : cfg.denoise;
      const r = st.sampleRadius;
      if (st.slice && pt.z === st.sliceZ && curFil) {
        return sampleMean(curFil, st.slice.w, st.slice.h, pt.x, pt.y, r);
      }
      const sl = cache.get(st.scanKey + ':' + pt.z) || st.slice;
      if (!sl) return pt.g != null ? pt.g : 128;
      const raw = cfg.pores_are_bright ? sl.invGrey : sl.grey;
      const buf = applyDenoise(raw, sl.w, sl.h, mode);
      return sampleMean(buf, sl.w, sl.h, pt.x, pt.y, r);
    }

    function computeCurrentLabelEval(fil) {
      if (!st.slice || !fil) return null;
      const use = activePoints();
      if (new Set(use.map(p => p.classId)).size < 2) return null;
      return evaluateLabels(fil, st.slice.w, st.slice.h, use, pt => pointGrey(pt, fil));
    }

    function computeRec() {
      if (!st.slice) return null;
      const use = activePoints();
      if (new Set(use.map(p => p.classId)).size < 2) return null;
      const cfg = opts.getConfig();
      const raw = cfg.pores_are_bright ? st.slice.invGrey : st.slice.grey;
      let bestF = 'gaussian', best = null, rawScore = 0;
      for (const f of ['none', 'gaussian', 'median']) {
        const buf = applyDenoise(raw, st.slice.w, st.slice.h, f);
        const ev = evaluateLabels(buf, st.slice.w, st.slice.h, use, pt => pointGrey(pt, buf, f));
        if (!ev) continue;
        if (f === 'none') rawScore = ev.fisherScore;
        if (!best || ev.accuracyPct > best.accuracyPct || (ev.accuracyPct === best.accuracyPct && ev.fisherScore > best.fisherScore)) {
          best = ev; bestF = f;
        }
      }
      if (!best) return null;
      return {...best, bestDenoise: bestF, totalPoints: use.length, rawFisherScore: rawScore};
    }

    function buildGuidedPatch(ev, cfg) {
      const bright = !!cfg.pores_are_bright;
      const toRawW = g255 => toRaw(bright ? (255 - g255) : g255);
      const ord = ev.orderedClasses, cuts = ev.thresholds;
      const pIdx = ord.indexOf('pore');
      let rawCut;
      if (pIdx >= 0) {
        const cIdx = pIdx < cuts.length ? pIdx : cuts.length - 1;
        rawCut = toRawW(cuts[cIdx]);
      } else {
        const hist = buildHist(getWorkingGrey(), st.slice.mask, cfg.envelope_mode === 'full');
        rawCut = toRawW(otsu(hist));
      }
      // Build ordered solid phase boundaries (excluding 'pore') in increasing raw intensity order
      const solidItems = [];
      for (let i = 0; i < ord.length; i++) {
        if (ord[i] === 'pore') continue;
        solidItems.push({idx: i, cid: ord[i]});
      }
      let solidPhases = null;
      if (solidItems.length >= 2) {
        const rawOrder = bright ? solidItems.slice().reverse() : solidItems;
        solidPhases = rawOrder.map((item, k) => {
          const meta = BY_ID[item.cid];
          let minVal = null, maxVal = null;
          if (k > 0) {
            const prev = rawOrder[k - 1];
            const ci = Math.min(prev.idx, item.idx);
            minVal = toRawW(cuts[ci]);
          }
          if (k < rawOrder.length - 1) {
            const nxt = rawOrder[k + 1];
            const ci = Math.min(item.idx, nxt.idx);
            maxVal = toRawW(cuts[ci]);
          }
          return {id: item.cid, label: meta.label, short_label: meta.shortLabel, hex: meta.hex, min: minVal, max: maxVal};
        });
      }
      const names = ord.map(id => BY_ID[id].shortLabel).join(', ');
      const guidedLabel = solidPhases
        ? `Label-guided · ${ord.length} phases (${names} · pore cut ${rawCut})`
        : `Label-guided (pore cut ${rawCut})`;
      return {threshold_method: 'manual', threshold_value: rawCut, solid_phases: solidPhases, guided_label: guidedLabel};
    }

    function syncLabelsToSegmentation() {
      const use = activePoints();
      const distinct = new Set(use.map(p => p.classId)).size;
      const cfg = opts.getConfig();
      if (distinct >= 2) {
        if (st.methodOverride !== 'guided') {
          st.prevMethod = cfg.threshold_method === 'manual' ? st.prevMethod : cfg.threshold_method;
          st.methodOverride = 'guided';
        }
        const fil = getWorkingGrey();
        const ev = computeCurrentLabelEval(fil);
        if (ev) {
          st.guidedCuts = ev.thresholds;
          st.guidedClasses = ev.orderedClasses;
          opts.applySettings(buildGuidedPatch(ev, cfg));
        }
      } else if (st.methodOverride === 'guided') {
        st.methodOverride = null;
        st.guidedCuts = null;
        st.guidedClasses = null;
        opts.applySettings({threshold_method: st.prevMethod || 'otsu', threshold_value: null, solid_phases: null, guided_label: null});
      }
      render();
    }

    function addPoint(pt) {
      st.points.push(pt);
      st.pending = null;
      st.appliedMsg = null;
      syncLabelsToSegmentation();
    }

    function removePoint(id) {
      st.points = st.points.filter(p => p.id !== id);
      st.pending = null;
      st.appliedMsg = null;
      syncLabelsToSegmentation();
    }

    function clearPoints() {
      st.points = [];
      st.pending = null;
      st.appliedMsg = null;
      syncLabelsToSegmentation();
    }

    function render() {
      const cfg = opts.getConfig();
      const effectiveMethod = st.methodOverride === 'guided' ? 'guided' : cfg.threshold_method;
      q('cal-method').value = effectiveMethod;
      q('cal-denoise').value = cfg.denoise;
      q('cal-man-wrap').hidden = effectiveMethod !== 'manual';
      q('cal-split-ui').hidden = st.viewMode !== 'split';
      q('cal-op-wrap').hidden = st.viewMode !== 'overlay';
      q('cal-mode-hint').hidden = st.viewMode === 'overlay';
      q('cal-mode-hint').textContent = st.viewMode === 'split'
        ? 'Drag the vertical divider to compare raw CT vs. segmented slice.'
        : 'Showing pure segmented classes inside the tablet envelope.';
      q('cal-z-lbl').textContent = `z = ${st.sliceZ} (${st.zStart}–${st.zEnd})`;
      q('cal-probe-z').textContent = `z = ${st.sliceZ}`;

      if (!st.slice) return;
      const {w, h, grey, invGrey, mask, lo, hi} = st.slice;
      const fullMode = cfg.envelope_mode === 'full';
      const rawSrc = cfg.pores_are_bright ? invGrey : grey;
      const fil = applyDenoise(rawSrc, w, h, cfg.denoise);
      const hist = buildHist(fil, mask, fullMode);
      const curEval = computeCurrentLabelEval(fil);
      const rec = computeRec();

      q('cal-range-lbl').textContent = `${Math.round(lo)}–${Math.round(hi)}`;
      if (effectiveMethod === 'manual') {
        const g255 = cfg.threshold_value != null && isFinite(cfg.threshold_value)
          ? fromRaw(cfg.threshold_value) : otsu(hist);
        q('cal-man').value = g255;
        q('cal-man-lbl').textContent = `raw ${toRaw(g255)} (${g255}/255)`;
      }

      let cuts = [], classes = ['pore', 'powder_med'];
      if (effectiveMethod === 'otsu') { cuts = [otsu(hist)]; }
      else if (effectiveMethod === 'iso50') { cuts = [iso50(hist)]; }
      else if (effectiveMethod === 'manual') {
        const g255 = cfg.threshold_value != null && isFinite(cfg.threshold_value) ? fromRaw(cfg.threshold_value) : otsu(hist);
        cuts = [g255];
      } else if (effectiveMethod === 'multiotsu') {
        cuts = multiOtsu(hist); classes = ['pore', 'powder_low', 'powder_high'];
      } else {
        // Label-guided: reflect ONLY the classes the user actually clicked on the current filtered slice
        if (curEval && curEval.thresholds.length) {
          cuts = curEval.thresholds;
          classes = curEval.orderedClasses;
        } else if (st.guidedCuts && st.guidedCuts.length && st.guidedClasses && st.guidedClasses.length) {
          cuts = st.guidedCuts;
          classes = st.guidedClasses;
        } else {
          cuts = [otsu(hist)];
          classes = ['pore', 'powder_med'];
        }
      }

      const total = w * h;
      const phaseMap = new Uint8Array(total), isPore = new Uint8Array(total);
      const poreIdx = classes.indexOf('pore');
      let tabPx = 0;
      for (let i = 0; i < total; i++) {
        if (!fullMode && !mask[i]) continue;
        tabPx++;
        const g = fil[i];
        let ci = 0; while (ci < cuts.length && g >= cuts[ci]) ci++;
        phaseMap[i] = ci + 1;
        if (ci === poreIdx) isPore[i] = 1;
      }

      // 2D connected components for minPoreVoxels & open vs closed pore distinction
      const minArea = Math.max(1, Math.round((cfg.min_pore_voxels || 8) * 0.45));
      const vis = new Uint8Array(total), poreType = new Uint8Array(total), que = new Int32Array(total);
      let openPx = 0, closedPx = 0;
      for (let i = 0; i < total; i++) {
        if (!isPore[i] || vis[i]) continue;
        let hd = 0, tl = 0, touches = false;
        que[tl++] = i; vis[i] = 1;
        while (hd < tl) {
          const cur = que[hd++], cx = cur % w, cy = (cur - cx) / w;
          const nbs = [cx > 0 ? cur - 1 : -1, cx < w - 1 ? cur + 1 : -1, cy > 0 ? cur - w : -1, cy < h - 1 ? cur + w : -1];
          for (let k = 0; k < 4; k++) {
            const nb = nbs[k];
            if (nb < 0 || (!fullMode && !mask[nb])) { touches = true; continue; }
            if (isPore[nb] && !vis[nb]) { vis[nb] = 1; que[tl++] = nb; }
          }
        }
        if (tl < minArea) {
          const fb = poreIdx + 1 < classes.length ? poreIdx + 2 : 1;
          for (let j = 0; j < tl; j++) phaseMap[que[j]] = fb;
        } else {
          const ptVal = touches ? 1 : 2;
          if (touches) openPx += tl; else closedPx += tl;
          for (let j = 0; j < tl; j++) poreType[que[j]] = ptVal;
        }
      }

      // Paint canvas
      cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d'), img = ctx.createImageData(w, h), out = img.data;
      const splitX = Math.round((st.splitPct / 100) * w), multiSolid = classes.length > 2;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x, p = i * 4, rg = grey[i], fg = fil[i];
          if (st.viewMode === 'split' && x < splitX) { out[p] = out[p + 1] = out[p + 2] = rg; out[p + 3] = 255; continue; }
          if (!fullMode && !mask[i]) {
            if (st.viewMode === 'mask') { out[p] = 11; out[p + 1] = 17; out[p + 2] = 26; }
            else { out[p] = out[p + 1] = out[p + 2] = fg; }
            out[p + 3] = 255; continue;
          }
          const pi = phaseMap[i] - 1, cid = pi >= 0 ? classes[pi] : 'powder_med';
          let rgb = BY_ID[cid].rgb, al = st.viewMode === 'mask' ? 1 : st.opacity;
          if (cid === 'pore') {
            // Vivid orange for open pores, warm amber for closed pores (distinct from blue Low-ρ powder)
            rgb = poreType[i] === 2 ? [245, 158, 11] : [234, 88, 12];
            al = st.viewMode === 'mask' ? 1 : Math.min(0.92, st.opacity + 0.25);
          } else if (!multiSolid && st.viewMode !== 'mask') {
            al = effectiveMethod === 'guided' ? st.opacity * 0.45 : st.opacity * 0.22;
          }
          out[p] = Math.round(fg * (1 - al) + rgb[0] * al);
          out[p + 1] = Math.round(fg * (1 - al) + rgb[1] * al);
          out[p + 2] = Math.round(fg * (1 - al) + rgb[2] * al);
          out[p + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      st._lastSeg = {fil, phaseMap, poreType, classes, cuts, fullMode};

      // Histogram SVG
      const bins = 64, bv = new Float64Array(bins); let bmax = 1;
      for (let i = 0; i < 256; i++) { const b = i >> 2; bv[b] += hist[i]; if (bv[b] > bmax) bmax = bv[b]; }
      let hs = '';
      for (let i = 0; i < bins; i++) {
        const bh = (bv[i] / bmax) * 52;
        hs += `<rect x="${i * 4}" y="${(60 - bh).toFixed(1)}" width="3.4" height="${bh.toFixed(1)}" fill="var(--rule-2)"/>`;
      }
      cuts.forEach((c, idx) => {
        const ly = idx % 2 === 0 ? 11 : 21;
        hs += `<line x1="${c}" y1="4" x2="${c}" y2="60" stroke="var(--acc)" stroke-width="1.6" ${idx ? 'stroke-dasharray="3 2"' : ''}/>`
          + `<text x="${Math.min(224, Math.max(4, c + 2))}" y="${ly}" font-size="8" fill="var(--acc)">${toRaw(c)}</text>`;
      });
      for (const pt of st.points) {
        const g = pointGrey(pt, fil);
        hs += `<circle cx="${g.toFixed(1)}" cy="63" r="3" fill="${BY_ID[pt.classId].hex}" stroke="#fff" stroke-width="0.8"/>`;
      }
      q('cal-hist').innerHTML = hs;
      q('cal-cuts-lbl').textContent = 'Cuts: ' + cuts.map(toRaw).join(' / ');

      // Porosity & Phase shares
      const op = tabPx ? (100 * openPx / tabPx) : 0, cl = tabPx ? (100 * closedPx / tabPx) : 0, tot = op + cl;
      q('cal-por-lbl').innerHTML = `Live slice porosity: <strong class="mono" style="color:var(--ink-strong)">${tot.toFixed(1)}%</strong> `
        + `<span class="mono" style="font-size:11px">(<i class="sw" style="background:#EA580C;vertical-align:middle;margin-right:3px"></i>${op.toFixed(1)}% open · `
        + `<i class="sw" style="background:#F59E0B;vertical-align:middle;margin-right:3px"></i>${cl.toFixed(1)}% closed)</span>`;

      const counts = new Uint32Array(classes.length);
      for (let i = 0; i < total; i++) if (phaseMap[i] > 0) counts[phaseMap[i] - 1]++;
      q('cal-phases').innerHTML = classes.map((cid, idx) => {
        const d = BY_ID[cid], share = tabPx ? (100 * counts[idx] / tabPx).toFixed(1) : '0.0';
        return `<div class="phase-chip"><div class="lbl"><i class="sw" style="background:${d.hex}"></i>${d.shortLabel}</div><b>${share}%</b></div>`;
      }).join('');

      // Accuracy against labels
      if (st.points.length) {
        let ok = 0;
        for (const pt of st.points) {
          let pi;
          if (pt.z === st.sliceZ) {
            pi = phaseMap[pt.y * w + pt.x] - 1;
          } else {
            const g = pointGrey(pt, fil);
            pi = 0; while (pi < cuts.length && g >= cuts[pi]) pi++;
          }
          if (pi >= 0 && classes[pi] === pt.classId) ok++;
          else if (classes.length === 2 && pt.classId !== 'pore' && pi >= 0 && classes[pi] !== 'pore') ok++;
        }
        const ap = Math.round(100 * ok / st.points.length);
        const acc = q('cal-acc-lbl');
        acc.textContent = `Matches ${ok}/${st.points.length} labels (${ap}%)`;
        acc.style.color = ap >= 90 ? 'var(--ok)' : 'var(--o)';
      } else q('cal-acc-lbl').textContent = '';

      // Interactive pins on current slice (compact hollow ring sized to sample patch; click to remove)
      const diam = 2 * st.sampleRadius + 1;
      const ringW = `max(9px,${((diam / w) * 100).toFixed(3)}%)`;
      const ringH = `max(9px,${((diam / h) * 100).toFixed(3)}%)`;
      const pinsEl = q('cal-pins');
      pinsEl.innerHTML = st.points.map((pt, idx) => {
        if (pt.z !== st.sliceZ) return '';
        const c = BY_ID[pt.classId];
        return `<button type="button" class="cal-pin" data-pin-id="${pt.id}" style="left:${((pt.x + 0.5) / w * 100).toFixed(2)}%;top:${((pt.y + 0.5) / h * 100).toFixed(2)}%;width:${ringW};height:${ringH};--pin-c:${c.hex}" title="Click to remove #${idx + 1} (${c.label})" aria-label="Remove #${idx + 1} ${c.label}"><span class="pin-n">${idx + 1}</span><span class="pin-x" aria-hidden="true">✕</span></button>`;
      }).join('');
      for (const b of pinsEl.querySelectorAll('[data-pin-id]')) {
        b.onclick = e => { e.stopPropagation(); removePoint(b.dataset.pinId); };
      }

      // Pending click popover
      if (st.pending) {
        const pc = st.pending;
        const pg = Math.round(sampleMean(fil, w, h, pc.x, pc.y, st.sampleRadius));
        const left = Math.max(4, Math.min(48, pc.pctX > 52 ? pc.pctX - 46 : pc.pctX + 3));
        const top = Math.max(4, Math.min(54, pc.pctY > 56 ? pc.pctY - 46 : pc.pctY + 3));
        q('cal-pending').innerHTML = `<div class="cal-ring" style="left:${pc.pctX.toFixed(1)}%;top:${pc.pctY.toFixed(1)}%;width:${ringW};height:${ringH}"></div>
          <div class="cal-pop" style="left:${left.toFixed(1)}%;top:${top.toFixed(1)}%">
            <div class="cal-pop-h"><span>What is this?</span><span class="mono" style="color:#94A3B8;font-weight:400">grey ${toRaw(pg)}</span><button type="button" id="cal-pop-x" aria-label="Cancel" style="border:0;background:transparent;color:#94A3B8;cursor:pointer;padding:0">✕</button></div>
            <div>${CLASSES.map(c => `<button type="button" class="cal-pop-btn" data-pick="${c.id}"><i class="sw" style="background:${c.hex}"></i><span>${c.label}</span></button>`).join('')}</div>
          </div>`;
        q('cal-pop-x').onclick = () => { st.pending = null; render(); };
        for (const b of q('cal-pending').querySelectorAll('[data-pick]')) {
          b.onclick = () => addPoint({id: Date.now() + '-' + Math.random().toString(36).slice(2, 6), x: pc.x, y: pc.y, z: st.sliceZ, classId: b.dataset.pick});
        }
      } else q('cal-pending').innerHTML = '';

      // Points list & recommendation
      q('cal-pts-head').textContent = `Identified regions (${st.points.length})`;
      q('cal-seed').hidden = st.points.length > 0;
      q('cal-clear').hidden = st.points.length === 0;
      const pb = q('cal-pts-body');
      const multiZ = new Set(st.points.map(p => p.z)).size > 1;
      if (!st.points.length) {
        pb.innerHTML = `<p style="font-size:12px;color:var(--mute);line-height:1.5">Click any dark pore or powder grain on the slice to label it (click a placed marker again to remove it). Once two or more phases are labeled, the segmentation updates live to match your clicks.</p>`;
      } else {
        const chips = `<div class="lbl-chips">${st.points.map((pt, idx) => {
          const c = BY_ID[pt.classId], g = Math.round(pointGrey(pt, fil));
          return `<span class="lbl-chip"><span style="width:14px;height:14px;border-radius:50%;background:${c.hex};color:#fff;font:700 9px/14px var(--font-mono);text-align:center">${idx + 1}</span><span>${c.shortLabel}</span><span class="mono" style="color:var(--mute);font-size:10px">g=${toRaw(g)}${multiZ ? ' z=' + pt.z : ''}</span><button type="button" data-del="${pt.id}" aria-label="Remove point ${idx + 1}">✕</button></span>`;
        }).join('')}</div>`;
        let recHtml = '';
        if (rec) {
          const fname = rec.bestDenoise === 'median' ? 'Median 3×3' : rec.bestDenoise === 'gaussian' ? 'Gaussian σ=0.5' : 'No';
          const boost = rec.rawFisherScore > 0 && rec.fisherScore > rec.rawFisherScore * 1.05
            ? ` · +${Math.round(((rec.fisherScore - rec.rawFisherScore) / rec.rawFisherScore) * 100)}% contrast separation` : '';
          recHtml = `<div class="rec-box">
            <div>
              <div style="font-size:12px;font-weight:600;color:var(--ink-strong)">✦ Recommended settings for your labels</div>
              <p style="font-size:11.5px;color:var(--ink-2);margin-top:4px;line-height:1.5">
                Best separation uses <strong>${fname} filter</strong> with <strong>${rec.orderedClasses.length}-phase cuts at <span class="mono">${rec.thresholds.map(toRaw).join(' / ')}</span></strong> (${rec.correctCount}/${rec.totalPoints} labels separated · ${rec.accuracyPct}%${boost}).
              </p>
            </div>
            <div class="rec-stats">${rec.classStats.map(s => `<div class="rec-stat"><span style="display:inline-flex;align-items:center;gap:5px;font-family:var(--font-sans)"><i class="sw" style="background:${BY_ID[s.classId].hex}"></i>${BY_ID[s.classId].shortLabel}</span><span>μ=${toRaw(s.mean)}</span></div>`).join('')}</div>
            <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
              <button type="button" class="btn primary sm" id="cal-apply">Apply optimal parameters</button>
              ${st.appliedMsg ? `<span style="font-size:11px;font-weight:500;color:var(--ok)">${st.appliedMsg}</span>` : ''}
            </div>
          </div>`;
        } else {
          recHtml = `<p style="font-size:11.5px;color:var(--o);margin-top:8px">Label at least one more region from a different class (e.g., a pore and a powder) to update segmentation from your clicks.</p>`;
        }
        pb.innerHTML = `<div style="display:grid;gap:10px">${chips}${recHtml}</div>`;
        for (const b of pb.querySelectorAll('[data-del]')) {
          b.onclick = () => removePoint(b.dataset.del);
        }
        const applyBtn = q('cal-apply');
        if (applyBtn && rec) {
          applyBtn.onclick = () => {
            const patch = buildGuidedPatch(rec, opts.getConfig());
            st.methodOverride = 'guided';
            st.guidedCuts = rec.thresholds;
            st.guidedClasses = rec.orderedClasses;
            opts.applySettings({
              denoise: rec.bestDenoise,
              ...patch,
              toast: 'Applied optimal segmentation parameters',
            });
            st.appliedMsg = `Applied ${rec.bestDenoise} filter + ${patch.solid_phases ? (patch.solid_phases.length + 1) + ' phases' : 'pore cut ' + patch.threshold_value}`;
            render();
          };
        }
      }
    }

    async function loadSlice(z) {
      if (!opts.getInput()) return;
      const key = st.scanKey + ':' + z;
      if (cache.has(key)) { st.slice = cache.get(key); st.loading = false; q('cal-ov').hidden = true; render(); return; }
      const seq = ++st.fetchSeq;
      st.loading = true;
      q('cal-ov').hidden = false; q('cal-ov').textContent = 'Loading slice z=' + z + '…';
      try {
        const d = await opts.fetchSlice(z);
        if (seq !== st.fetchSeq) return;
        const grey = decodeB64(d.grey_b64), mask = decodeB64(d.mask_b64);
        const invGrey = new Uint8Array(grey.length);
        for (let i = 0; i < grey.length; i++) invGrey[i] = 255 - grey[i];
        const entry = {w: d.w, h: d.h, lo: d.lo, hi: d.hi, z: d.z, grey, invGrey, mask};
        cache.set(key, entry);
        st.slice = entry;
        q('cal-ov').hidden = true;
        render();
      } catch (e) {
        if (seq !== st.fetchSeq) return;
        q('cal-ov').hidden = false; q('cal-ov').textContent = 'Could not load slice: ' + e.message;
      }
    }

    // Event bindings
    for (const b of q('cal-vmode').querySelectorAll('button')) {
      b.onclick = () => {
        st.viewMode = b.dataset.vm;
        for (const x of q('cal-vmode').querySelectorAll('button')) x.classList.toggle('active', x === b);
        render();
      };
    }
    for (const b of q('cal-tools').querySelectorAll('button')) {
      b.onclick = () => {
        st.activeTool = b.dataset.tool;
        for (const x of q('cal-tools').querySelectorAll('button')) {
          x.classList.toggle('active', x === b && x.dataset.tool === 'ask');
          x.classList.toggle('cls-active', x === b && x.dataset.tool !== 'ask');
        }
      };
    }
    const SIZE_HINTS = {
      0: 'Exact pixel (no neighbor bleed)',
      1: '3 px circular patch (5 px)',
      2: '5 px circular patch (13 px)',
      3: '7 px circular patch (29 px)',
    };
    for (const b of q('cal-sizes').querySelectorAll('button')) {
      b.onclick = () => {
        st.sampleRadius = +b.dataset.r;
        for (const x of q('cal-sizes').querySelectorAll('button')) x.classList.toggle('active', x === b);
        q('cal-sz-hint').textContent = SIZE_HINTS[st.sampleRadius] || '';
        if (st.methodOverride === 'guided') syncLabelsToSegmentation();
        else render();
      };
    }
    q('cal-z').oninput = e => {
      st.sliceZ = +e.target.value;
      st.pending = null;
      q('cal-z-lbl').textContent = `z = ${st.sliceZ} (${st.zStart}–${st.zEnd})`;
      clearTimeout(st.timer);
      st.timer = setTimeout(() => loadSlice(st.sliceZ), 110);
    };
    q('cal-op').oninput = e => {
      st.opacity = +e.target.value / 100;
      q('cal-op-lbl').textContent = e.target.value + '%';
      render();
    };
    q('cal-method').onchange = e => {
      const v = e.target.value;
      if (v === 'guided') {
        st.methodOverride = 'guided';
        const ev = computeCurrentLabelEval(getWorkingGrey());
        if (ev) {
          st.guidedCuts = ev.thresholds; st.guidedClasses = ev.orderedClasses;
          opts.applySettings(buildGuidedPatch(ev, opts.getConfig()));
        }
        render();
      } else {
        st.methodOverride = null;
        st.prevMethod = v;
        const patch = {threshold_method: v, solid_phases: null, guided_label: null};
        if (v === 'manual' && st.slice) {
          const hist = buildHist(getWorkingGrey(), st.slice.mask, opts.getConfig().envelope_mode === 'full');
          patch.threshold_value = toRaw(otsu(hist));
        }
        opts.applySettings(patch);
        render();
      }
    };
    q('cal-denoise').onchange = e => {
      opts.applySettings({denoise: e.target.value});
      if (st.methodOverride === 'guided') syncLabelsToSegmentation();
      else render();
    };
    q('cal-man').oninput = e => {
      const raw = toRaw(+e.target.value);
      opts.applySettings({threshold_method: 'manual', threshold_value: raw, guided_label: null});
      render();
    };
    q('cal-clear').onclick = clearPoints;
    q('cal-seed').onclick = () => {
      if (!st.slice) return;
      const {w, h, mask} = st.slice, fullMode = opts.getConfig().envelope_mode === 'full';
      const fil = getWorkingGrey();
      const vals = [];
      for (let y = 8; y < h - 8; y += 3) for (let x = 8; x < w - 8; x += 3) {
        const i = y * w + x;
        if (fullMode || mask[i]) vals.push({x, y, g: fil[i]});
      }
      if (vals.length < 8) return;
      vals.sort((a, b) => a.g - b.g);
      const picks = [
        {q: 0.04, cid: 'pore'}, {q: 0.08, cid: 'pore'},
        {q: 0.34, cid: 'powder_low'}, {q: 0.42, cid: 'powder_low'},
        {q: 0.65, cid: 'powder_med'}, {q: 0.72, cid: 'powder_med'},
        {q: 0.90, cid: 'powder_high'}, {q: 0.95, cid: 'powder_high'},
      ];
      st.points = picks.map((pk, idx) => {
        const item = vals[Math.min(vals.length - 1, Math.floor(pk.q * vals.length))];
        return {id: 'seed-' + idx + '-' + st.sliceZ, x: item.x, y: item.y, z: st.sliceZ, classId: pk.cid};
      });
      st.pending = null; st.appliedMsg = null;
      syncLabelsToSegmentation();
    };

    // Dismiss popover on Escape
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && st.pending) { st.pending = null; render(); }
    });

    // Split wipe drag
    const bar = q('cal-split-bar');
    bar.addEventListener('pointerdown', e => { st.dragSplit = true; bar.setPointerCapture(e.pointerId); e.preventDefault(); });
    bar.addEventListener('pointermove', e => {
      if (!st.dragSplit) return;
      const r = stage.getBoundingClientRect();
      st.splitPct = Math.max(5, Math.min(95, (e.clientX - r.left) / r.width * 100));
      bar.style.left = st.splitPct + '%';
      render();
    });
    bar.addEventListener('pointerup', () => { st.dragSplit = false; });

    function coords(e) {
      if (!st.slice) return null;
      const r = cv.getBoundingClientRect();
      const nx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
      return {
        x: Math.min(st.slice.w - 1, Math.floor(nx * st.slice.w)),
        y: Math.min(st.slice.h - 1, Math.floor(ny * st.slice.h)),
        pctX: nx * 100, pctY: ny * 100,
        pxX: e.clientX - r.left, pxY: e.clientY - r.top, rectW: r.width, rectH: r.height,
      };
    }

    function findNearPin(c) {
      if (!st.slice) return null;
      const {w, h} = st.slice;
      const pinR = Math.max(8, ((st.sampleRadius + 0.5) / w) * c.rectW + 3);
      let hit = null, bestD = pinR;
      for (const pt of st.points) {
        if (pt.z !== st.sliceZ) continue;
        const px = ((pt.x + 0.5) / w) * c.rectW, py = ((pt.y + 0.5) / h) * c.rectH;
        const d = Math.hypot(px - c.pxX, py - c.pxY);
        if (d < bestD) { bestD = d; hit = pt; }
      }
      return hit;
    }

    cv.addEventListener('mousemove', e => {
      const c = coords(e), ls = st._lastSeg;
      if (!c || !ls) return;
      const i = c.y * st.slice.w + c.x, g = Math.round(sampleMean(ls.fil, st.slice.w, st.slice.h, c.x, c.y, st.sampleRadius));
      if (!ls.fullMode && !st.slice.mask[i]) {
        q('cal-probe-txt').textContent = `(${c.x}, ${c.y}) · Grey ${toRaw(g)} · Exterior air`; return;
      }
      const pi = ls.phaseMap[i] - 1, cid = pi >= 0 ? ls.classes[pi] : 'powder_med';
      const lbl = cid === 'pore' ? (ls.poreType[i] === 2 ? 'Closed pore' : 'Open pore') : BY_ID[cid].shortLabel;
      q('cal-probe-txt').textContent = `(${c.x}, ${c.y}) · Grey ${toRaw(g)} · ${lbl}`;
    });
    cv.addEventListener('mouseleave', () => { q('cal-probe-txt').textContent = 'Click inside tablet to label · Click a marker to remove it'; });
    cv.addEventListener('click', e => {
      const c = coords(e), ls = st._lastSeg;
      if (!c || !ls) return;
      // Clicking on or very near an existing marker toggles (unclicks) it
      const near = findNearPin(c);
      if (near) { removePoint(near.id); return; }
      const i = c.y * st.slice.w + c.x;
      if (!ls.fullMode && !st.slice.mask[i]) { st.pending = null; render(); return; }
      if (st.activeTool !== 'ask') {
        addPoint({id: Date.now() + '-' + Math.random().toString(36).slice(2, 6), x: c.x, y: c.y, z: st.sliceZ, classId: st.activeTool});
      } else {
        const g = Math.round(sampleMean(ls.fil, st.slice.w, st.slice.h, c.x, c.y, st.sampleRadius));
        st.pending = {x: c.x, y: c.y, g, pctX: c.pctX, pctY: c.pctY};
        render();
      }
    });

    return {
      syncScan(scanKey, z0, z1) {
        if (st.scanKey !== scanKey) {
          cache.clear();
          st.scanKey = scanKey;
          st.points = []; st.pending = null; st.methodOverride = null; st.guidedCuts = null; st.guidedClasses = null; st.appliedMsg = null; st.slice = null;
        }
        st.zStart = z0; st.zEnd = z1;
        q('cal-z').min = z0; q('cal-z').max = z1;
        if (st.sliceZ < z0 || st.sliceZ > z1 || !st.slice) st.sliceZ = Math.round((z0 + z1) / 2);
        q('cal-z').value = st.sliceZ;
        loadSlice(st.sliceZ);
      },
      refresh() {
        const cfg = opts.getConfig();
        if (cfg.threshold_method !== 'manual') { st.methodOverride = null; st.prevMethod = cfg.threshold_method; }
        render();
      },
      reset() {
        st.points = []; st.pending = null; st.methodOverride = null; st.guidedCuts = null; st.guidedClasses = null; st.appliedMsg = null; render();
      },
    };
  }

  global.TabporeCalibrator = {create: createCalibrator};
})(window);
