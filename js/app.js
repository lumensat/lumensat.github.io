/* LUMEN website: simulator controls, maps, charts and downloads. The simulation itself is in engine.js. */
{
  'use strict';
  const E = window.LumenEngine;
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  // where the downloads live when this page is opened somewhere without them, such as a preview
  const SITE = 'https://lumensat.github.io/';

  // ------------------------------------------------------------------------------------------- state
  const REF = E.REF_OFFSETS_KM.map((o) => o.slice());
  const SIDE = [[150, 120], [130, -150], [220, -20], [205, 75], [110, 15], [250, -95]];
  const SWEEP = [-50, -45, -42.5, -40, -37.5, -35, -30, -25, -20, -10, 0, 10, 20];
  const TRIALS = [100, 300, 1000];
  const DEF = { M: 4, snr: -35, sats: REF, user: [25e3, -18e3], random: true, grid: true, base: true, trials: 300, sel: 0, seed: 1 };
  const PRESETS = {
    paper: { M: 4, snr: -35, sats: REF },
    strong: { M: 4, snr: 0, sats: REF },
    edge: { M: 4, snr: -40, sats: REF },
    one: { M: 1, snr: -20, sats: REF },
    side: { M: 4, snr: -30, sats: SIDE },
  };
  const KEY = 'lumen-sim-1';
  const copy = (o) => JSON.parse(JSON.stringify(o));
  const okPair = (a) => Array.isArray(a) && a.length === 2 && a.every(Number.isFinite);
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      const v = s && s.st;
      if (v && Number.isInteger(v.M) && v.M >= 1 && v.M <= 6 && Array.isArray(v.sats) && v.sats.length === 6
        && v.sats.every(okPair) && okPair(v.user) && Number.isFinite(v.snr) && TRIALS.includes(v.trials)) {
        return { ...copy(DEF), ...v, sel: Math.min(v.sel | 0, v.M - 1) };
      }
    } catch (e) { /* no storage */ }
    return copy(DEF);
  }
  let st = load();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ v: 1, st })); } catch (e) { /* ignore */ } };

  let net = null; // NBE weights on the main thread (one snapshot at a time)
  let snap = null; // the snapshot shown in the maps
  let stats = null;
  let sweep = [];
  let sweepKey = '';

  // ------------------------------------------------------------------------------------------- formatting
  const minus = (v) => (v < 0 ? '−' : '') + Math.abs(v);
  const fmtDb = (v) => `${minus(v)} dB`;
  // round grid steps such as 5, 500 or 2,000 m read best without trailing zeros
  const fmtStep = (m) => (m < 1000 ? `${+m.toPrecision(3)} m` : `${(+(m / 1000).toPrecision(3)).toLocaleString('en-US')} km`);
  function fmtM(m) {
    if (!Number.isFinite(m)) return '–';
    if (m >= 1e5) return `${Math.round(m / 1e3)} km`;
    if (m >= 1e3) return `${(m / 1e3).toFixed(m >= 1e4 ? 0 : 1)} km`;
    if (m >= 100) return `${Math.round(m)} m`;
    if (m >= 1) return `${m.toPrecision(3)} m`;
    if (m >= 0.01) return `${Math.round(m * 100)} cm`;
    return `${(m * 1000).toFixed(1)} mm`;
  }
  const fmtTick = (m) => (m >= 1e3 ? `${m / 1e3} km` : m >= 1 ? `${m} m` : `${Math.round(m * 100)} cm`);
  const pct = (x) => (Number.isFinite(x) ? `${Math.round(100 * x)}%` : '–');
  const rms = (a) => (a.length ? Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length) : NaN);
  const med = (a) => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
  const covOf = (a) => (a.length ? a.filter((z) => z <= E.CHI2_95).length / a.length : NaN);
  function nice(x) {
    const p = 10 ** Math.floor(Math.log10(x)), f = x / p;
    return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
  }
  /** 95% ellipse of a 2x2 covariance [a, b, c, d] (east, north): semi-axes in metres and angle from east. */
  function ell(C) {
    const a = C[0], b = (C[1] + C[2]) / 2, d = C[3];
    const tr = (a + d) / 2, r = Math.hypot((a - d) / 2, b);
    return { rx: Math.sqrt(E.CHI2_95 * (tr + r)), ry: Math.sqrt(E.CHI2_95 * Math.max(tr - r, 0)), th: 0.5 * Math.atan2(2 * b, a - d) };
  }
  const ellSvg = (cls, x, y, e, k) => `<ellipse class="${cls}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" rx="${Math.max(e.rx * k, 0.5).toFixed(1)}" ry="${Math.max(e.ry * k, 0.5).toFixed(1)}" transform="rotate(${(-e.th * 180 / Math.PI).toFixed(2)} ${x.toFixed(1)} ${y.toFixed(1)})"/>`;

  // ------------------------------------------------------------------------------------------- Monte Carlo runner
  // Splits a batch of runs over Web Workers; falls back to the main thread when workers are unavailable.
  const runner = {
    ws: [], ok: false, id: 0, job: null,
    async init(doc) {
      const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
      try {
        const ready = [];
        for (let i = 0; i < n; i++) {
          const w = new Worker('js/worker.js');
          ready.push(new Promise((res, rej) => {
            w.onmessage = (e) => { if (e.data.type === 'ready') res(); };
            w.onerror = (e) => { e.preventDefault(); rej(e); };
          }));
          w.postMessage({ type: 'init', nbe: doc });
          this.ws.push(w);
        }
        await Promise.race([Promise.all(ready), new Promise((res, rej) => setTimeout(() => rej(new Error('timeout')), 15000))]);
        this.ws.forEach((w, i) => { w.onmessage = (e) => this.msg(i, e.data); w.onerror = null; });
        this.ok = true;
      } catch (e) {
        this.ws.forEach((w) => w.terminate());
        this.ws = [];
        this.ok = false;
      }
    },
    cancel() {
      this.id++;
      if (this.job) { const j = this.job; this.job = null; j.resolve(null); }
      this.ws.forEach((w) => w.postMessage({ type: 'cancel' }));
    },
    run(opt, trials, seed, onProg) {
      this.cancel();
      const id = this.id;
      return new Promise((resolve) => {
        if (!this.ok) {
          const job = E.makeJob(net, opt, seed);
          this.job = { resolve };
          const tick = () => {
            if (this.id !== id) return;
            job.step(Math.min(3, trials - job.done));
            if (onProg) onProg(job.done / trials);
            if (job.done < trials) setTimeout(tick, 0);
            else { this.job = null; resolve(job.res); }
          };
          setTimeout(tick, 0);
          return;
        }
        const k = Math.min(this.ws.length, trials);
        const share = Array.from({ length: k }, (_, i) => Math.floor(trials / k) + (i < trials % k ? 1 : 0));
        this.job = { id, resolve, onProg, left: k, done: new Array(this.ws.length).fill(0), total: trials, parts: [] };
        for (let i = 0; i < k; i++) {
          this.ws[i].postMessage({ type: 'run', id: `${id}.${i}`, opt, trials: share[i], seed: seed + 7919 * i, chunk: 6 });
        }
      });
    },
    msg(i, m) {
      const j = this.job;
      if (!j || m.id !== `${j.id}.${i}`) return;
      if (m.type === 'progress') {
        j.done[i] = m.done;
        if (j.onProg) j.onProg(j.done.reduce((a, b) => a + b, 0) / j.total);
      } else if (m.type === 'done') {
        j.parts.push(m.res);
        if (--j.left === 0) {
          this.job = null;
          const res = {};
          for (const key of Object.keys(m.res)) res[key] = j.parts.flatMap((p) => p[key]);
          j.resolve(res);
        }
      }
    },
  };

  function summarize(r) {
    return {
      n: r.lumenErr.length,
      lumen: { rmse: rms(r.lumenErr), cov: covOf(r.lumenZ2), size: med(r.lumenA95) },
      grid: { rmse: rms(r.gridErr), cov: covOf(r.gridZ2), size: med(r.gridA95) },
      base: { rmse: rms(r.baseErr) },
      peb: rms(r.peb), size: med(r.a95crb),
    };
  }

  // ------------------------------------------------------------------------------------------- scheduling
  const mcOpt = (snr) => ({ sats: st.sats.slice(0, st.M), snrDb: snr, user: st.random ? null : st.user, methods: { grid: st.grid, base: st.base } });
  const geomKey = () => JSON.stringify([st.M, st.sats.slice(0, st.M), st.random ? 0 : st.user, st.grid, st.base, st.trials]);
  const sweepTrials = () => Math.max(40, Math.round(st.trials / 5));
  function busy(id, f) {
    const b = $(id);
    b.classList.toggle('on', f < 1);
    b.firstElementChild.style.width = `${Math.round(100 * Math.min(f, 1))}%`;
  }
  let gen = 0;
  async function refresh() {
    const my = ++gen;
    save();
    busy('#stats-bar', 0);
    $('#stats-note').textContent = 'Simulating…';
    const t0 = performance.now();
    const r = await runner.run(mcOpt(st.snr), st.trials, 1000 + 97 * st.seed, (f) => { if (my === gen) busy('#stats-bar', f); });
    if (my !== gen || !r) return;
    busy('#stats-bar', 1);
    stats = { ...summarize(r), secs: (performance.now() - t0) / 1000, snr: st.snr };
    drawStats();
    const key = geomKey();
    if (key === sweepKey) return;
    const pts = [];
    $('#sweep-note').textContent = 'Simulating…';
    for (let i = 0; i < SWEEP.length; i++) {
      busy('#sweep-bar', i / SWEEP.length);
      const rr = await runner.run(mcOpt(SWEEP[i]), sweepTrials(), 5000 + 131 * i, (f) => { if (my === gen) busy('#sweep-bar', (i + f) / SWEEP.length); });
      if (my !== gen || !rr) return;
      pts.push({ snr: SWEEP[i], ...summarize(rr) });
      sweep = pts;
      drawSweep();
    }
    busy('#sweep-bar', 1);
    sweepKey = key;
    drawSweep();
  }
  let refreshTimer = 0;
  const refreshSoon = (ms = 350) => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, ms); };

  let snapQueued = false;
  function runSnapshot() {
    if (!net) return;
    const sats = st.sats.slice(0, st.M).map(([e, n]) => E.satellite(e, n));
    snap = E.snapshot(net, { sats, snrDb: st.snr, user: st.user, methods: { grid: st.grid, base: st.base }, detail: true },
      E.makeRng(7919 * st.seed + 17));
    drawAll();
  }
  const snapSoon = () => {
    if (snapQueued) return;
    snapQueued = true;
    requestAnimationFrame(() => { snapQueued = false; runSnapshot(); });
  };

  // ------------------------------------------------------------------------------------------- controls
  function syncControls() {
    $('#m-seg').innerHTML = [1, 2, 3, 4, 5, 6].map((m) => `<button type="button" role="radio" aria-checked="${m === st.M}" data-m="${m}">${m}</button>`).join('');
    $('#t-seg').innerHTML = TRIALS.map((t) => `<button type="button" role="radio" aria-checked="${t === st.trials}" data-t="${t}" aria-label="${t} runs">${t.toLocaleString('en-US')} runs</button>`).join('');
    $('#snr').value = st.snr;
    $('#snr-out').textContent = `${fmtDb(st.snr)}, ${st.snr >= -10 ? 'strong' : st.snr >= -27.5 ? 'moderate' : st.snr >= -40 ? 'weak' : 'very weak'}`;
    $('#m-grid').checked = st.grid;
    $('#m-base').checked = st.base;
    $('#w-rand').checked = st.random;
    $('#w-fix').checked = !st.random;
  }
  function setState(patch, opts = {}) {
    Object.assign(st, patch);
    st.sel = Math.min(st.sel, st.M - 1);
    syncControls();
    runSnapshot();
    if (opts.later) refreshSoon(); else refresh();
  }
  $('#m-seg').addEventListener('click', (e) => { const b = e.target.closest('[data-m]'); if (b) setState({ M: +b.dataset.m }); });
  $('#t-seg').addEventListener('click', (e) => { const b = e.target.closest('[data-t]'); if (b) setState({ trials: +b.dataset.t }); });
  $('#snr').addEventListener('input', (e) => {
    st.snr = +e.target.value;
    syncControls();
    snapSoon();
    drawSweep();
    refreshSoon(400);
  });
  $('#m-grid').addEventListener('change', (e) => setState({ grid: e.target.checked }));
  $('#m-base').addEventListener('change', (e) => setState({ base: e.target.checked }));
  $('#w-rand').addEventListener('change', () => setState({ random: true }));
  $('#w-fix').addEventListener('change', () => setState({ random: false }));
  $('#again').addEventListener('click', () => setState({ seed: st.seed + 1 }));
  $('#reset').addEventListener('click', () => { st = copy(DEF); setState({}); });
  $('#presets').addEventListener('click', (e) => {
    const b = e.target.closest('[data-p]');
    if (!b) return;
    const p = PRESETS[b.dataset.p];
    setState({ M: p.M, snr: p.snr, sats: p.sats.map((a) => a.slice()), sel: 0 });
  });
  $('#controls').addEventListener('submit', (e) => e.preventDefault());
  $('#pick').addEventListener('click', (e) => { const b = e.target.closest('[data-s]'); if (b) { st.sel = +b.dataset.s; save(); drawAll(); } });

  // dragging satellites and the person on the sky map (pointer and keyboard)
  const sky = $('#sky');
  const SKY_R = 330; // km from the centre to the map edge
  let drag = null, moved = false;
  function place(d, east, north) {
    if (d === 'u') {
      const r = Math.hypot(east, north), lim = 99;
      if (r > lim) { east *= lim / r; north *= lim / r; }
      st.user = [Math.round(east * 1e3), Math.round(north * 1e3)];
    } else {
      const r = Math.hypot(east, north), lim = 300;
      if (r > lim) { east *= lim / r; north *= lim / r; }
      st.sats[+d.slice(1)] = [Math.round(east), Math.round(north)];
    }
    moved = true;
    snapSoon();
  }
  const kmAt = (e) => {
    const r = sky.getBoundingClientRect(), k = r.width / (2 * SKY_R);
    return [(e.clientX - r.left - r.width / 2) / k, -(e.clientY - r.top - r.height / 2) / k];
  };
  const afterMove = (d) => { if (moved && (d !== 'u' || !st.random)) refresh(); else save(); moved = false; };
  sky.addEventListener('pointerdown', (e) => {
    const g = e.target.closest('[data-d]');
    if (!g) return;
    drag = g.dataset.d;
    if (drag !== 'u') st.sel = +drag.slice(1);
    sky.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  sky.addEventListener('pointermove', (e) => { if (drag) place(drag, ...kmAt(e)); });
  const endDrag = () => { if (!drag) return; const d = drag; drag = null; afterMove(d); drawAll(); };
  sky.addEventListener('pointerup', endDrag);
  sky.addEventListener('pointercancel', endDrag);
  sky.addEventListener('keydown', (e) => {
    const g = document.activeElement && document.activeElement.closest && document.activeElement.closest('[data-d]');
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
    if (!g || !dir) return;
    e.preventDefault();
    const d = g.dataset.d, step = d === 'u' ? 5 : 10;
    const cur = d === 'u' ? st.user.map((v) => v / 1e3) : st.sats[+d.slice(1)];
    place(d, cur[0] + dir[0] * step, cur[1] + dir[1] * step);
    clearTimeout(sky._kt);
    sky._kt = setTimeout(() => afterMove(d), 500);
  });

  // ------------------------------------------------------------------------------------------- drawing: maps
  // map labels: try each candidate spot in turn and take the first that overlaps nothing drawn so far
  const mctx = document.createElement('canvas').getContext('2d');
  const textW = (t, bold) => { mctx.font = `${bold ? '600 ' : ''}12.5px ${getComputedStyle(document.body).fontFamily}`; return mctx.measureText(t).width; };
  function labeler(W, H) {
    const boxes = [];
    const free = (b) => b.x0 >= 2 && b.x1 <= W - 2 && b.y0 >= 2 && b.y1 <= H - 2
      && boxes.every((o) => b.x1 <= o.x0 || b.x0 >= o.x1 || b.y1 <= o.y0 || b.y0 >= o.y1);
    return {
      block(x0, y0, x1, y1) { boxes.push({ x0, y0, x1, y1 }); },
      // lines of text, bold or not, candidate [x, y of the first baseline, anchor]; optional: skip when nothing is free
      text(lines, bold, cands, optional) {
        const w = Math.max(...lines.map((t) => textW(t, bold))), h = 15 * (lines.length - 1);
        const box = ([x, y, a]) => { const x0 = a === 'end' ? x - w : a === 'middle' ? x - w / 2 : x; return { x0: x0 - 2, y0: y - 11, x1: x0 + w + 2, y1: y + 4 + h }; };
        let c = cands.find((q) => free(box(q)));
        if (!c) { if (optional) return ''; c = cands[0]; }
        boxes.push(box(c));
        const [x, y, a] = c;
        return `<text class="t${bold ? ' ink' : ''}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${a}">${lines.map((t, i) => `<tspan x="${x.toFixed(1)}" dy="${i ? 15 : 0}">${esc(t)}</tspan>`).join('')}</text>`;
      },
    };
  }
  const size = (el) => { const w = el.clientWidth; return [w, w]; };
  function drawSky() {
    const [W, H] = size(sky);
    if (!W) return;
    const focus = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.d : null;
    sky.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const k = W / (2 * SKY_R);
    const X = (e) => W / 2 + e * k, Y = (n) => H / 2 - n * k;
    let s = '';
    for (const r of [100, 200, 300]) s += `<circle class="ring" cx="${X(0)}" cy="${Y(0)}" r="${r * k}"/>`;
    s += `<circle class="area" cx="${X(0)}" cy="${Y(0)}" r="${100 * k}"/>`;
    for (const r of [200, 300]) s += `<text class="t" x="${X(0)}" y="${Y(r) + 15}" text-anchor="middle">${r} km</text>`;
    s += `<text class="t" x="${X(0)}" y="${Y(-100) - 8}" text-anchor="middle">Service area</text>`;
    s += `<text class="t" x="${W - 12}" y="20" text-anchor="end">North ↑</text>`;
    const ux = X(st.user[0] / 1e3), uy = Y(st.user[1] / 1e3);
    for (let m = 0; m < st.M; m++) s += `<line class="ray" x1="${X(st.sats[m][0])}" y1="${Y(st.sats[m][1])}" x2="${ux}" y2="${uy}"/>`;
    for (let m = 0; m < st.M; m++) {
      const [e, n] = st.sats[m];
      s += `<g class="sat" data-d="s${m}" tabindex="0" role="button" aria-label="Satellite ${m + 1}, ${minus(e)} km east and ${minus(n)} km north of the centre" transform="translate(${X(e)} ${Y(n)})">`
        + `<circle class="hit" r="22"/>${m === st.sel ? '<circle class="sel" r="19"/>' : ''}`
        + '<rect class="panel" x="-17" y="-4" width="10" height="8" rx="1.5"/><rect class="panel" x="7" y="-4" width="10" height="8" rx="1.5"/>'
        + `<rect class="body" x="-6" y="-6" width="12" height="12" rx="3"/><text class="t ink" x="0" y="-11" text-anchor="middle">${m + 1}</text></g>`;
    }
    s += `<g class="usr" data-d="u" tabindex="0" role="button" aria-label="You, ${minus(Math.round(st.user[0] / 1e3))} km east and ${minus(Math.round(st.user[1] / 1e3))} km north of the centre" transform="translate(${ux} ${uy})">`
      + '<circle class="hit" r="22"/><circle class="disc" r="11"/><circle class="glyph" cy="-3" r="3.3"/><path class="glyph" d="M-6 7.6a6 5.6 0 0 1 12 0z"/>'
      + '<text class="t ink" x="16" y="4">You</text></g>';
    sky.innerHTML = s;
    if (focus) { const f = sky.querySelector(`[data-d="${focus}"]`); if (f) f.focus(); }
  }

  function drawClose(svg, compact) {
    const [W, H] = size(svg);
    if (!W || !snap) return;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const L = snap.lumen, eL = ell(L.cov);
    let ext = Math.max(eL.rx, Math.hypot(...L.xy));
    if (!compact && snap.grid) ext = Math.max(ext, ell(snap.grid.cov).rx, Math.hypot(...snap.grid.xy));
    ext *= 1.35;
    const k = W / 2 / ext;
    const X = (e) => W / 2 + e * k, Y = (n) => H / 2 - n * k;
    const inside = (x, y, pad = 0) => x > pad && x < W - pad && y > pad && y < H - pad;
    const step = nice(ext / 2.2);
    let s = `<defs><clipPath id="c-${svg.id}"><rect width="${W}" height="${H}" rx="14"/></clipPath></defs><g clip-path="url(#c-${svg.id})">`;
    for (let v = -Math.floor(ext / step) * step; v <= ext + 1e-9; v += step) {
      s += `<line class="gl" x1="${X(v)}" x2="${X(v)}" y1="0" y2="${H}"/><line class="gl" y1="${Y(v)}" y2="${Y(v)}" x1="0" x2="${W}"/>`;
    }
    snap.sats.forEach((sat) => { s += ellSvg('ell0', X(sat.footXY[0]), Y(sat.footXY[1]), ell(sat.footCov), k); });
    if (!compact && snap.grid) s += ellSvg('ell3', X(snap.grid.xy[0]), Y(snap.grid.xy[1]), ell(snap.grid.cov), k);
    s += ellSvg('ell1', X(L.xy[0]), Y(L.xy[1]), eL, k);
    s += '</g>';
    // the person, then the estimates on top; labels go where they collide with nothing
    const lab = labeler(W, H);
    const cx = W / 2, cy = H / 2, lx = X(L.xy[0]), ly = Y(L.xy[1]);
    const bl = step * k;
    lab.block(cx - 13, cy - 13, cx + 13, cy + 13);
    lab.block(lx - 7, ly - 7, lx + 7, ly + 7);
    lab.block(8, H - 40, 20 + Math.max(bl, 40), H - 8);
    s += `<g class="usr" transform="translate(${cx} ${cy})"><circle class="disc" r="11"/><circle class="glyph" cy="-3" r="3.3"/><path class="glyph" d="M-6 7.6a6 5.6 0 0 1 12 0z"/></g>`;
    let gx, gy, bx, by, edge = false;
    if (!compact && snap.grid) {
      gx = X(snap.grid.xy[0]); gy = Y(snap.grid.xy[1]);
      lab.block(gx - 6, gy - 6, gx + 6, gy + 6);
      s += `<circle class="dot3" cx="${gx}" cy="${gy}" r="5"/>`;
    }
    if (!compact && snap.base) {
      bx = X(snap.base.xy[0]); by = Y(snap.base.xy[1]);
      if (!inside(bx, by, 8)) {
        const a = Math.atan2(by - cy, bx - cx), rr = W / 2 - 16;
        bx = cx + rr * Math.cos(a); by = cy + rr * Math.sin(a); edge = true;
      }
      lab.block(bx - 6, by - 6, bx + 6, by + 6);
      s += `<circle class="dot2" cx="${bx}" cy="${by}" r="5"/>`;
    }
    s += `<circle class="dot1" cx="${lx}" cy="${ly}" r="5.5"/>`;
    s += lab.text(['You'], true, [[cx - 17, cy + 4, 'end'], [cx + 17, cy + 4, 'start'], [cx, cy - 19, 'middle'], [cx, cy + 29, 'middle']]);
    s += lab.text(['LUMEN'], true, [[lx + 10, ly - 8, 'start'], [lx + 10, ly + 18, 'start'], [lx - 10, ly - 8, 'end'], [lx - 10, ly + 18, 'end'],
      [lx, ly - 13, 'middle'], [lx, ly + 23, 'middle'], [lx + 12, ly + 4, 'start'], [lx - 12, ly + 4, 'end']]);
    if (bx != null) {
      if (edge) {
        const right = bx > cx, ax = right ? bx - 4 : bx + 4, an = right ? 'end' : 'start';
        s += lab.text(['ESPRIT+RCG', `${fmtM(snap.base.err)} away`], false, [[ax, by + 22, an], [ax, by - 30, an], [right ? bx - 12 : bx + 12, by - 4, an]]);
      } else {
        s += lab.text(['ESPRIT+RCG'], false, [[bx + 9, by + 17, 'start'], [bx - 9, by + 17, 'end'], [bx + 9, by - 8, 'start'], [bx - 9, by - 8, 'end']]);
      }
    }
    snap.sats.forEach((sat, m) => {
      const x = X(sat.footXY[0]), y = Y(sat.footXY[1]);
      if (inside(x, y, 12)) s += lab.text([`${m + 1}`], false, [[x, y + 4, 'middle']], true);
    });
    // scale bar
    s += `<line class="sb" x1="14" x2="${14 + bl}" y1="${H - 16}" y2="${H - 16}"/><text class="t" x="14" y="${H - 24}">${fmtStep(step)}</text>`;
    svg.innerHTML = s;
    if (!compact) {
      $('#close-scale').textContent = `Grid lines every ${fmtStep(step)}`;
      const parts = [`<span class="key" style="background:var(--s1)"></span>LUMEN is ${fmtM(L.err)} off, ${L.z2 <= E.CHI2_95 ? 'inside' : 'outside'} its 95% ellipse`];
      if (snap.grid) parts.push(`<span class="key" style="background:var(--s3)"></span>grid search ${fmtM(snap.grid.err)}`);
      if (snap.base) parts.push(`<span class="key" style="background:var(--s2)"></span>ESPRIT+RCG ${fmtM(snap.base.err)}`);
      $('#close-read').innerHTML = `${parts.join(' · ')}. Gray: each satellite alone.`;
    }
  }

  function drawBeams() {
    const svg = $('#beams');
    const [W] = size(svg);
    if (!W || !snap) return;
    const sat = snap.sats[Math.min(st.sel, snap.sats.length - 1)];
    svg.setAttribute('viewBox', `0 0 ${W} ${W}`);
    const pad = 18, c = (W - 2 * pad) / 16;
    const mx = Math.max(...sat.beams);
    let s = '';
    for (let kx = 0; kx < 16; kx++) {
      for (let ky = 0; ky < 16; ky++) {
        const a = Math.sqrt(sat.beams[kx * 16 + ky] / mx);
        s += `<rect class="cell" x="${(pad + kx * c + 0.75).toFixed(1)}" y="${(pad + (15 - ky) * c + 0.75).toFixed(1)}" width="${(c - 1.5).toFixed(1)}" height="${(c - 1.5).toFixed(1)}" rx="2" fill-opacity="${(0.05 + 0.95 * a).toFixed(3)}"/>`;
      }
    }
    const fx = (sat.u - E.NU[0]) / E.DNU + 0.5, fy = (sat.v - E.NU[0]) / E.DNU + 0.5;
    s += `<circle class="truth" cx="${pad + fx * c}" cy="${pad + (16 - fy) * c}" r="${Math.max(c * 0.75, 7)}"/>`;
    s += `<text class="t" x="${pad}" y="${W - 3}">Beams across →</text><text class="t" x="${pad}" y="13">Beams along ↑</text>`;
    svg.innerHTML = s;
  }

  function drawProfile() {
    const svg = $('#profile');
    const [W] = size(svg);
    if (!W || !snap) return;
    const sat = snap.sats[Math.min(st.sel, snap.sats.length - 1)];
    svg.setAttribute('viewBox', `0 0 ${W} ${W}`);
    const lo = E.NU[0] - E.DNU / 2, hi = E.NU[15] + E.DNU / 2;
    const pl = 8, pr = 8, pt = 30, pb = 34;
    const X = (x) => pl + (x - lo) / (hi - lo) * (W - pl - pr);
    const mx = Math.max(...sat.profX);
    const Y = (v) => W - pb - v / mx * (W - pt - pb);
    const bw = (X(E.DNU) - X(0)) * 0.72;
    const est = sat.nbe[0];
    let s = '';
    const b0 = Math.max(lo, est.x - 2 * est.sd), b1 = Math.min(hi, est.x + 2 * est.sd);
    s += `<rect class="band1" x="${X(b0)}" y="${pt - 8}" width="${Math.max(X(b1) - X(b0), 1.5)}" height="${W - pb - pt + 8}"/>`;
    for (let k = 0; k < 16; k++) {
      const x = X(E.NU[k]), y = Y(sat.profX[k]);
      s += `<rect class="bar1" x="${(x - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${(W - pb - y).toFixed(1)}" rx="2"/>`;
    }
    s += `<line class="axis" x1="${pl}" x2="${W - pr}" y1="${W - pb}" y2="${W - pb}"/>`;
    s += `<line class="est" x1="${X(est.x)}" x2="${X(est.x)}" y1="${pt - 8}" y2="${W - pb}"/>`;
    const right = X(est.x) < W * 0.6;
    s += `<text class="t ink" x="${X(est.x) + (right ? 6 : -6)}" y="${pt - 12}" text-anchor="${right ? 'start' : 'end'}">LUMEN's estimate</text>`;
    const tx = X(sat.u);
    s += `<path class="truth" d="M${tx} ${W - pb + 3}l-6 10h12z"/><text class="t" x="${tx}" y="${W - 6}" text-anchor="middle">true</text>`;
    svg.innerHTML = s;
  }

  function drawPick() {
    $('#pick').innerHTML = snap ? snap.sats.map((_, m) => `<button type="button" data-s="${m}" aria-pressed="${m === st.sel}">Satellite ${m + 1}</button>`).join('') : '';
  }
  function drawAll() {
    drawSky();
    drawClose($('#close'), false);
    drawPick();
    drawBeams();
    drawProfile();
    drawClose($('#fusion'), true);
  }
  // the bar turns light once the dark hero has scrolled away
  new IntersectionObserver(([e]) => $('.top').classList.toggle('past', !e.isIntersecting), { rootMargin: '-52px 0px 0px 0px' }).observe($('.hero'));
  const mapRO = new ResizeObserver(() => requestAnimationFrame(drawAll));
  ['#sky', '#close', '#beams', '#profile', '#fusion'].forEach((s) => mapRO.observe($(s)));

  // ------------------------------------------------------------------------------------------- drawing: statistics
  function drawStats() {
    if (!stats) return;
    const S = stats;
    const rows = [[`<span class="key" style="background:var(--s1)"></span>LUMEN`, fmtM(S.lumen.rmse), pct(S.lumen.cov), fmtM(S.lumen.size)]];
    if (st.grid && S.grid.cov === S.grid.cov) rows.push([`<span class="key" style="background:var(--s3)"></span>Grid search`, fmtM(S.grid.rmse), pct(S.grid.cov), fmtM(S.grid.size)]);
    if (st.base && S.base.rmse === S.base.rmse) rows.push([`<span class="key" style="background:var(--s2)"></span>ESPRIT+RCG`, fmtM(S.base.rmse), 'no ellipse', '–']);
    rows.push([`<span class="key dash"></span>Best possible`, fmtM(S.peb), 'by definition 95%', fmtM(S.size)]);
    $('#stats-tbl tbody').innerHTML = rows.map((r) => `<tr>${r.map((c, i) => `<td${i && /^[\d.,–−]+( ?k?m|%)?$/.test(c) ? ' class="num"' : ''}>${c}</td>`).join('')}</tr>`).join('');
    $('#stats-title').textContent = `Over ${S.n.toLocaleString('en-US')} runs at ${fmtDb(S.snr)}`;
    $('#stats-note').textContent = `${st.M} satellite${st.M > 1 ? 's' : ''}, ${st.random ? 'random spots in the service area' : 'at your position'}, ${S.secs.toFixed(1)} s in your browser`;
  }

  // ------------------------------------------------------------------------------------------- charts
  const XT = [-50, -40, -30, -20, -10, 0, 10, 20];
  function chart(host, cfg) {
    host._cfg = cfg;
    if (!host._ro) {
      host._ro = new ResizeObserver(() => drawChart(host));
      host._ro.observe(host);
      const svg = host.querySelector('svg');
      const hover = (e) => hoverChart(host, e);
      svg.addEventListener('pointermove', hover);
      svg.addEventListener('pointerdown', hover);
      svg.addEventListener('pointerleave', () => { const g = svg.querySelector('.hov'); if (g) g.innerHTML = ''; host.querySelector('.tip').hidden = true; });
    }
    drawChart(host);
  }
  function drawChart(host) {
    const cfg = host._cfg;
    const svg = host.querySelector('svg');
    const W = svg.clientWidth, H = svg.clientHeight;
    if (!cfg || !W || !H) return;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const narrow = W < 470;
    const mg = { l: 54, r: narrow ? 12 : 104, t: 40, b: 44 };
    const px = (x) => mg.l + (x + 50) / 70 * (W - mg.l - mg.r);
    const [ya, yb] = cfg.y;
    const tf = cfg.log ? (v) => Math.log10(v) : (v) => v;
    const py = (v) => H - mg.b - (tf(Math.min(Math.max(v, ya), yb)) - tf(ya)) / (tf(yb) - tf(ya)) * (H - mg.t - mg.b);
    host._sc = { px, py, mg, W, H };
    let s = `<text class="t" x="0" y="14">${esc(cfg.yLab)}</text>`;
    const yt = cfg.log ? [0.1, 1, 10, 100, 1e3, 1e4, 1e5, 1e6].filter((v) => v >= ya && v <= yb) : cfg.yt;
    for (const v of yt) {
      s += `<line class="gl" x1="${mg.l}" x2="${W - mg.r}" y1="${py(v)}" y2="${py(v)}"/><text class="t" x="${mg.l - 8}" y="${py(v) + 4}" text-anchor="end">${cfg.log ? fmtTick(v) : (cfg.tick || cfg.fmt)(v)}</text>`;
    }
    for (const v of XT) s += `<text class="t" x="${px(v)}" y="${H - mg.b + 18}" text-anchor="middle">${minus(v)}</text>`;
    s += `<line class="axis" x1="${mg.l}" x2="${W - mg.r}" y1="${H - mg.b}" y2="${H - mg.b}"/>`;
    s += `<text class="t" x="${(mg.l + W - mg.r) / 2}" y="${H - 6}" text-anchor="middle">Signal strength (dB)</text>`;
    const placed = [];
    for (const r of cfg.refs || []) {
      s += `<line class="ref" x1="${mg.l}" x2="${W - mg.r}" y1="${py(r.y)}" y2="${py(r.y)}"/>`;
      if (!narrow) placed.push(py(r.y));
      s += narrow ? `<text class="t" x="${W - mg.r}" y="${py(r.y) - 6}" text-anchor="end">${esc(r.name)}</text>`
        : `<text class="t" x="${W - mg.r + 8}" y="${py(r.y) + 4}">${esc(r.name)}</text>`;
    }
    if (cfg.mark != null) {
      s += `<line class="now" x1="${px(cfg.mark)}" x2="${px(cfg.mark)}" y1="${mg.t - 6}" y2="${H - mg.b}"/>`;
      s += `<text class="t" x="${px(cfg.mark) + (cfg.mark > 5 ? -5 : 5)}" y="${mg.t - 10}" text-anchor="${cfg.mark > 5 ? 'end' : 'start'}">Your setting</text>`;
    }
    for (const se of cfg.series) {
      const pts = se.v.filter((p) => Number.isFinite(p[1]));
      if (!pts.length) continue;
      s += `<path class="ln${se.dash ? ' d' : ''}" stroke="${se.c}" d="${pts.map((p, i) => `${i ? 'L' : 'M'}${px(p[0]).toFixed(1)} ${py(p[1]).toFixed(1)}`).join('')}"/>`;
      const last = pts[pts.length - 1];
      if (!narrow && last[0] === 20) {
        const y0 = py(last[1]);
        const y = [0, -8, 8, -15, 15, -22, 22].map((d) => y0 + d).find((q) => q > mg.t - 8 && q < H - mg.b && placed.every((p) => Math.abs(p - q) >= 15));
        if (y != null) {
          placed.push(y);
          s += `<text class="t" x="${px(20) + 8}" y="${y + 4}">${esc(se.short || se.name)}</text>`;
        }
      }
    }
    s += '<g class="hov"></g>';
    svg.innerHTML = s;
    host.querySelector('.legend').innerHTML = cfg.series.map((se) => `<span><i class="${se.dash ? 'd' : ''}" style="border-color:${se.c}"></i>${esc(se.name)}</span>`).join('');
  }
  function hoverChart(host, e) {
    const cfg = host._cfg, sc = host._sc;
    if (!cfg || !sc) return;
    const svg = host.querySelector('svg'), tip = host.querySelector('.tip');
    const r = svg.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const xs = [...new Set(cfg.series.flatMap((se) => se.v.filter((p) => Number.isFinite(p[1])).map((p) => p[0])))];
    if (!xs.length) return;
    const x = xs.reduce((a, b) => (Math.abs(sc.px(b) - mx) < Math.abs(sc.px(a) - mx) ? b : a));
    let g = `<line class="cross" x1="${sc.px(x)}" x2="${sc.px(x)}" y1="${sc.mg.t}" y2="${sc.H - sc.mg.b}"/>`;
    let rows = '';
    for (const se of cfg.series) {
      const p = se.v.find((q) => q[0] === x);
      if (!p || !Number.isFinite(p[1])) continue;
      g += `<circle cx="${sc.px(x)}" cy="${sc.py(p[1])}" r="4.5" fill="${se.c}" stroke="var(--ring)" stroke-width="2"/>`;
      rows += `<div><span class="key" style="background:${se.c}"></span>${esc(se.name)} <b>${cfg.fmt(p[1])}</b></div>`;
    }
    svg.querySelector('.hov').innerHTML = g;
    tip.innerHTML = `<div><b>${fmtDb(x)}</b></div>${rows}`;
    tip.hidden = false;
    const tw = tip.offsetWidth;
    tip.style.left = `${sc.px(x) + 14 + tw > sc.W ? sc.px(x) - 14 - tw : sc.px(x) + 14}px`;
    tip.style.top = `${sc.mg.t}px`;
  }
  function tableView(el, xs, cols) {
    el.querySelector('.scroll').innerHTML = `<table class="tbl"><thead><tr><th>Signal (dB)</th>${cols.map((c) => `<th>${esc(c.name)}</th>`).join('')}</tr></thead><tbody>`
      + xs.map((x, i) => `<tr><td>${minus(x)}</td>${cols.map((c) => `<td>${c.fmt(c.v[i])}</td>`).join('')}</tr>`).join('') + '</tbody></table>';
  }
  const fmtPct = (v) => (Number.isFinite(v) ? `${v.toFixed(1)}%` : '–');

  function drawSweep() {
    const P = sweep;
    const xs = P.map((p) => p.snr);
    const z = (f) => P.map((p) => [p.snr, f(p)]);
    const err = [{ name: 'LUMEN', c: 'var(--s1)', v: z((p) => p.lumen.rmse) }];
    const cov = [{ name: 'LUMEN', c: 'var(--s1)', v: z((p) => 100 * p.lumen.cov) }];
    if (st.grid) {
      err.push({ name: 'Grid search', c: 'var(--s3)', v: z((p) => p.grid.rmse) });
      cov.push({ name: 'Grid search', c: 'var(--s3)', v: z((p) => 100 * p.grid.cov) });
    }
    if (st.base) err.push({ name: 'ESPRIT+RCG', c: 'var(--s2)', v: z((p) => p.base.rmse) });
    err.push({ name: 'Best possible', c: 'var(--ink2)', dash: true, v: z((p) => p.peb) });
    chart($('#sw-err'), { series: err, log: true, y: [0.3, 3e5], yLab: 'Position error (RMS)', fmt: fmtM, mark: st.snr });
    chart($('#sw-cov'), { series: cov, y: [0, 100], yt: [0, 25, 50, 75, 100], refs: [{ y: 95, name: 'Goal 95%' }], yLab: 'Runs inside the 95% ellipse', fmt: fmtPct, tick: (v) => `${v}%`, mark: st.snr });
    tableView($('#sw-table'), xs, [...err.map((s) => ({ name: `${s.name}, error`, v: s.v.map((p) => p[1]), fmt: fmtM })),
      ...cov.map((s) => ({ name: `${s.name}, inside ellipse`, v: s.v.map((p) => p[1]), fmt: fmtPct }))]);
    $('#sweep-note').textContent = P.length ? `${sweepTrials()} runs per signal level, ${st.M} satellite${st.M > 1 ? 's' : ''}` : '';
  }

  let paperDoc = null, paperM = 4;
  const PP_SUB = {
    4: 'Figure 2 of the paper: four satellites, 1,000 trials per point, with the delay search and every failure it causes.',
    2: 'The same test with two satellites, 1,000 trials per point; Figure 2 of the paper shows how often their ellipses contain the user.',
  };
  function drawPaper(doc) {
    paperDoc = doc;
    const P = paperM === 2 && doc.M2 ? doc.M2 : doc.M4, xs = P.snr;
    const z = (a, f = (v) => v) => xs.map((x, i) => [x, f(a[i])]);
    const err = [
      { name: 'LUMEN', c: 'var(--s1)', v: z(P.lumen) },
      { name: 'Grid search', c: 'var(--s3)', v: z(P.grid_plug) },
      { name: 'ESPRIT+RCG', c: 'var(--s2)', v: z(P.base) },
    ];
    if (P === doc.M4) { // the black box is trained for the four-satellite snapshot only
      err.push({ name: 'Black-box network', short: 'Black box', c: 'var(--s4)', v: z(P.bb) });
      if (P.bb_moved) err.push({ name: 'Black box, satellites moved 7.8 km', short: 'Moved', c: 'var(--s4)', dash: true, v: z(P.bb_moved) });
    }
    err.push({ name: 'Best possible', c: 'var(--ink2)', dash: true, v: z(P.peb) });
    const cov = [
      { name: 'LUMEN', c: 'var(--s1)', v: z(P.cov_lumen, (v) => 100 * v) },
      { name: 'Grid search', c: 'var(--s3)', v: z(P.cov_grid_plug, (v) => 100 * v) },
    ];
    chart($('#pp-err'), { series: err, log: true, y: [0.3, 3e5], yLab: 'Position error (RMS)', fmt: fmtM });
    chart($('#pp-cov'), { series: cov, y: [0, 100], yt: [0, 25, 50, 75, 100], refs: [{ y: 95, name: 'Goal 95%' }], yLab: 'Runs inside the 95% ellipse', fmt: fmtPct, tick: (v) => `${v}%` });
    tableView($('#pp-table'), xs, [...err.map((s) => ({ name: `${s.name}, error`, v: s.v.map((p) => p[1]), fmt: fmtM })),
      ...cov.map((s) => ({ name: `${s.name}, inside ellipse`, v: s.v.map((p) => p[1]), fmt: fmtPct }))]);
    $('#pp-sub').textContent = PP_SUB[P === doc.M4 ? 4 : 2];
  }
  // four or two satellites in the paper's results
  const ppSeg = $('#pp-m');
  const setPaperM = (m, focus) => {
    paperM = m;
    for (const b of ppSeg.querySelectorAll('button')) {
      const on = +b.dataset.m === m;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    }
    if (paperDoc) drawPaper(paperDoc);
  };
  ppSeg.addEventListener('click', (e) => { const b = e.target.closest('[data-m]'); if (b) setPaperM(+b.dataset.m); });
  ppSeg.addEventListener('keydown', (e) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); setPaperM(paperM === 4 ? 2 : 4, true); }
  });

  // ------------------------------------------------------------------------------------------- downloads and copy
  // On the website or a local server the files sit next to the page; elsewhere (for example a hosted preview)
  // the links point to the copies on the website.
  fetch('assets/LUMEN_paper.pdf', { method: 'HEAD' }).then((r) => { if (!r.ok) throw new Error(); }).catch(() => {
    for (const a of $$('a.dl-paper, a.dl-code')) a.href = SITE + a.getAttribute('href');
  });
  for (const b of $$('.copy')) {
    b.addEventListener('click', async () => {
      const text = $(`#${b.dataset.copy}`).textContent;
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = 'Copied';
      } catch (e) {
        const r = document.createRange();
        r.selectNodeContents($(`#${b.dataset.copy}`));
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        b.textContent = 'Selected';
      }
      setTimeout(() => { b.textContent = 'Copy'; }, 1800);
    });
  }

  // ------------------------------------------------------------------------------------------- start
  async function fetchJSON(url, onBytes) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    if (!r.body || !onBytes) return r.json();
    const rd = r.body.getReader();
    const chunks = [];
    let n = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      chunks.push(value);
      n += value.length;
      onBytes(n);
    }
    const buf = new Uint8Array(n);
    let o = 0;
    for (const c of chunks) { buf.set(c, o); o += c.length; }
    return JSON.parse(new TextDecoder().decode(buf));
  }
  async function start() {
    syncControls();
    const msg = $('#loading');
    fetchJSON('data/paper.json').then(drawPaper).catch(() => { $('#results .sub').textContent += ' (The chart data could not be loaded.)'; });
    try {
      const doc = await fetchJSON('data/nbe.json', (n) => { msg.textContent = `Loading the trained network… ${Math.round(n / 1024)} KB`; });
      net = E.loadNBE(doc);
      msg.textContent = 'Starting the simulator…';
      runSnapshot();
      await runner.init(doc);
      msg.hidden = true;
      refresh();
    } catch (e) {
      msg.textContent = 'The simulator could not start. Reload the page to try again.';
    }
  }
  start();
}
