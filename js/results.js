/* LUMEN website: "All results". Every table of the paper, the direction accuracy and the extra tests, drawn from
   data/results.json, which scripts/web/export_web_data.py writes from the CSV files of the simulation code. */
{
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fin = (v) => typeof v === 'number' && Number.isFinite(v);

  // ------------------------------------------------------------------------------------------- formatting
  const minus = (v) => (v < 0 ? '−' : '') + Math.abs(v);
  const fmtDb = (v) => `${minus(v)} dB`;
  function fmtM(m) {
    if (!fin(m)) return '–';
    if (m >= 1e5) return `${Math.round(m / 1e3).toLocaleString('en-US')} km`;
    if (m >= 1e3) return `${(m / 1e3).toFixed(m >= 1e4 ? 0 : 1)} km`;
    if (m >= 100) return `${Math.round(m)} m`;
    if (m >= 1) return `${m.toPrecision(3)} m`;
    if (m >= 0.01) return `${Math.round(m * 100)} cm`;
    return `${(m * 1000).toFixed(1)} mm`;
  }
  const tickM = (m) => (m >= 1e3 ? `${(m / 1e3).toLocaleString('en-US')} km` : m >= 1 ? `${m} m` : `${Math.round(m * 100)} cm`);
  const fmtX = (v) => (fin(v) ? `${v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v).toLocaleString('en-US')}×` : '–');
  const tickX = (v) => `${v.toLocaleString('en-US')}×`;
  const fmtPct = (v) => (fin(v) ? `${Math.round(v)}%` : '–');
  const fmtPct1 = (v) => (fin(v) ? (v > 0 && v < 10 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`) : '–');
  const fmtSig = (v) => (fin(v) ? (v >= 100 ? Math.round(v).toLocaleString('en-US') : String(+v.toPrecision(3))) : '–');
  const tickNum = (v) => (v >= 1 ? v.toLocaleString('en-US') : String(+v.toPrecision(1)));
  const fmtThr = (v) => (fin(v) ? `${minus(+v.toFixed(1))} dB` : '–');

  // ------------------------------------------------------------------------------------------- axes
  const decades = (lo, hi) => {
    const t = [];
    for (let e = Math.ceil(Math.log10(lo) - 1e-9); e <= Math.floor(Math.log10(hi) + 1e-9); e++) t.push(+(10 ** e).toPrecision(1));
    return t;
  };
  /** A linear or logarithmic axis that maps [min, max] onto the pixels [p0, p1]; values outside are clamped. */
  function axis(a, p0, p1) {
    const tf = a.log ? Math.log10 : (v) => v;
    const t0 = tf(a.min), t1 = tf(a.max);
    const f = (v) => p0 + (tf(Math.min(Math.max(v, a.min), a.max)) - t0) / (t1 - t0) * (p1 - p0);
    f.ticks = a.ticks || (a.log ? decades(a.min, a.max) : []);
    f.fmt = a.fmt || String;
    return f;
  }
  function snrAxis(lo, hi) {
    const step = hi - lo <= 30 ? 5 : 10, ticks = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
    return { min: lo, max: hi, ticks, fmt: minus, label: 'Signal strength (dB)', tip: fmtDb };
  }
  const ratioAxis = (lo, hi) => ({ log: true, min: lo, max: hi, label: 'Position error ÷ best possible', fmt: tickX, tip: fmtX });
  const pctAxis = (label) => ({ min: 0, max: 100, ticks: [0, 25, 50, 75, 100], label, fmt: (v) => `${v}%`, tip: fmtPct });

  // ------------------------------------------------------------------------------------------- charts
  /** A point marker: o filled circle with a surface ring, ring hollow circle, x cross. */
  function marker(kind, x, y, c, r = 4) {
    const X = x.toFixed(1), Y = y.toFixed(1);
    if (kind === 'x') return `<path class="mk cross" style="stroke:${c}" d="M${x - r} ${y - r}L${x + r} ${y + r}M${x - r} ${y + r}L${x + r} ${y - r}"/>`;
    if (kind === 'ring') return `<circle class="mk hollow" style="stroke:${c}" cx="${X}" cy="${Y}" r="${r}"/>`;
    return `<circle class="mk" fill="${c}" cx="${X}" cy="${Y}" r="${r}"/>`;
  }
  function swatch(se) {
    const line = se.dots || se.noLine ? '' : `<line class="ln${se.dash ? ` ${se.dash}` : ''}" x1="1" x2="19" y1="6" y2="6" stroke="${se.c}"/>`;
    const mk = se.dots ? `<circle cx="10" cy="6" r="3.5" fill="${se.c}" fill-opacity="${Math.max(se.op ?? 0.6, 0.6)}"/>`
      : se.mark ? marker(se.mark, 10, 6, se.c, 3.5) : '';
    return `<svg width="20" height="12" aria-hidden="true">${line}${mk}</svg>`;
  }
  /** Draws a chart into a .chart host (legend, svg and tooltip inside) and redraws it whenever its size changes. */
  function plot(host, cfg) {
    host._cfg = cfg;
    if (!host._ro) {
      host._ro = new ResizeObserver(() => draw(host));
      host._ro.observe(host);
      const svg = $('svg', host);
      const hv = (e) => hover(host, e);
      svg.addEventListener('pointermove', hv);
      svg.addEventListener('pointerdown', hv);
      svg.addEventListener('pointerleave', () => unhover(host));
    }
    draw(host);
  }
  function unhover(host) {
    const g = $('.hov', host);
    if (g) g.innerHTML = '';
    $('.tip', host).hidden = true;
  }
  const inX = (cfg, x) => fin(x) && x >= cfg.x.min && x <= cfg.x.max;
  const okY = (cfg, y) => fin(y) && (!cfg.y.log || y > 0);
  function draw(host) {
    const cfg = host._cfg, svg = $('svg', host);
    const W = svg.clientWidth, H = svg.clientHeight;
    if (!cfg || !W || !H) return;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const mg = { l: cfg.ml || 56, r: 16, t: 34, b: 46 };
    const X = axis(cfg.x, mg.l, W - mg.r), Y = axis(cfg.y, H - mg.b, mg.t);
    host._sc = { X, Y, mg, W, H };
    let s = `<text class="t" x="0" y="14">${esc(cfg.y.label)}</text>`;
    for (const v of Y.ticks) {
      s += `<line class="gl" x1="${mg.l}" x2="${W - mg.r}" y1="${Y(v)}" y2="${Y(v)}"/><text class="t" x="${mg.l - 8}" y="${Y(v) + 4}" text-anchor="end">${esc(Y.fmt(v))}</text>`;
    }
    for (const v of X.ticks) {
      if (cfg.x.log) s += `<line class="gl" x1="${X(v)}" x2="${X(v)}" y1="${mg.t}" y2="${H - mg.b}"/>`;
      s += `<text class="t" x="${X(v)}" y="${H - mg.b + 18}" text-anchor="middle">${esc(X.fmt(v))}</text>`;
    }
    s += `<line class="axis" x1="${mg.l}" x2="${W - mg.r}" y1="${H - mg.b}" y2="${H - mg.b}"/>`;
    s += `<text class="t" x="${(mg.l + W - mg.r) / 2}" y="${H - 6}" text-anchor="middle">${esc(cfg.x.label)}</text>`;
    for (const r of cfg.refs || []) {
      s += `<line class="ref" x1="${mg.l}" x2="${W - mg.r}" y1="${Y(r.y)}" y2="${Y(r.y)}"/>`;
      if (!r.inLegend) s += `<text class="t" x="${W - mg.r}" y="${Y(r.y) - 6}" text-anchor="end">${esc(r.name)}</text>`;
    }
    if (cfg.slope) { // the line y = k x, cut to the plot area (straight on log-log axes too)
      const k = cfg.slope.k;
      const x0 = Math.max(cfg.x.min, cfg.y.min / k), x1 = Math.min(cfg.x.max, cfg.y.max / k);
      if (x1 > x0) s += `<line class="ref ink" x1="${X(x0)}" y1="${Y(k * x0)}" x2="${X(x1)}" y2="${Y(k * x1)}"/>`;
    }
    for (const se of cfg.series) {
      const pts = se.v.filter((p) => inX(cfg, p[0]) && okY(cfg, p[1]));
      if (!pts.length) continue;
      if (se.dots) {
        s += `<g class="dots" fill="${se.c}" fill-opacity="${se.op ?? 0.55}">${pts.map((p) => `<circle cx="${X(p[0]).toFixed(1)}" cy="${Y(p[1]).toFixed(1)}" r="${se.r || 2.2}"/>`).join('')}</g>`;
        continue;
      }
      if (!se.noLine) {
        s += `<path class="ln${se.dash ? ` ${se.dash}` : ''}" stroke="${se.c}" d="${pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join('')}"/>`;
      }
      if (se.mark) for (const p of pts) s += marker(se.mark, X(p[0]), Y(p[1]), se.c, se.r || 4);
    }
    s += '<g class="hov"></g>';
    svg.innerHTML = s;
    $('.legend', host).innerHTML = cfg.series.map((se) => `<span>${swatch(se)}${esc(se.name)}</span>`).join('')
      + (cfg.slope ? `<span>${swatch({ c: 'var(--ink)', dash: 'd' })}${esc(cfg.slope.name)}</span>` : '')
      + (cfg.refs || []).filter((r) => r.inLegend).map((r) => `<span>${swatch({ c: 'var(--ink2)', dash: 'd' })}${esc(r.name)}</span>`).join('');
  }
  function hover(host, e) {
    const cfg = host._cfg, sc = host._sc;
    if (!cfg || !sc) return;
    const svg = $('svg', host), tip = $('.tip', host);
    const r = svg.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    let g, html, ax, ay;
    if (cfg.hover === 'pt') { // the nearest point
      let best = null, bd = 30 * 30;
      for (const se of cfg.series) {
        for (const p of se.v) {
          if (!inX(cfg, p[0]) || !okY(cfg, p[1])) continue;
          const dx = sc.X(p[0]) - mx, dy = sc.Y(p[1]) - my, d = dx * dx + dy * dy;
          if (d < bd) { bd = d; best = { se, p }; }
        }
      }
      if (!best) { unhover(host); return; }
      ax = sc.X(best.p[0]); ay = sc.Y(best.p[1]);
      g = `<circle cx="${ax}" cy="${ay}" r="7" fill="none" stroke="var(--ink)" stroke-width="1.5"/>`;
      html = cfg.ptTip(best.se, best.p);
    } else { // every series at the nearest x
      const xs = [...new Set(cfg.series.flatMap((se) => se.v.filter((p) => inX(cfg, p[0]) && okY(cfg, p[1])).map((p) => p[0])))];
      if (!xs.length) return;
      const x = xs.reduce((a, b) => (Math.abs(sc.X(b) - mx) < Math.abs(sc.X(a) - mx) ? b : a));
      ax = sc.X(x); ay = sc.mg.t;
      g = `<line class="cross" x1="${ax}" x2="${ax}" y1="${sc.mg.t}" y2="${sc.H - sc.mg.b}"/>`;
      let rows = '';
      for (const se of cfg.series) {
        const p = se.v.find((q) => q[0] === x);
        if (!p || !okY(cfg, p[1])) continue;
        g += `<circle cx="${ax}" cy="${sc.Y(p[1])}" r="4.5" fill="${se.c}" stroke="var(--ring)" stroke-width="2"/>`;
        rows += `<div>${swatch(se)} ${esc(se.name)} <b>${esc(cfg.y.tip(p[1]))}</b></div>`;
      }
      html = `<div><b>${esc(cfg.x.tip(x))}</b></div>${rows}`;
    }
    $('.hov', host).innerHTML = g;
    tip.innerHTML = html;
    tip.hidden = false;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    tip.style.left = `${ax + 14 + tw > sc.W ? Math.max(0, ax - 14 - tw) : ax + 14}px`;
    tip.style.top = `${cfg.hover === 'pt' ? Math.max(0, Math.min(ay - th / 2, sc.H - th)) : ay}px`;
  }

  // ------------------------------------------------------------------------------------------- tables
  /** heads: header rows, each a list of strings or { t, span }; rows: { cells } with strings or { t, b }, or { grp }. */
  function table(el, heads, rows, cls = '') {
    const cell = (c) => (typeof c === 'object' && c ? (c.b ? `<b>${esc(c.t)}</b>` : esc(c.t)) : esc(c));
    const th = heads.map((hr) => `<tr>${hr.map((h, i) => {
      const o = typeof h === 'string' ? { t: h } : h;
      return `<th${o.span ? ` colspan="${o.span}" class="span"` : i ? ' class="num"' : ''}>${esc(o.t)}</th>`;
    }).join('')}</tr>`).join('');
    const n = heads[heads.length - 1].length;
    el.innerHTML = `<table class="tbl${cls ? ` ${cls}` : ''}"><thead>${th}</thead><tbody>${rows.map((r) => (r.grp != null
      ? `<tr class="grp"><td colspan="${n}">${esc(r.grp)}</td></tr>`
      : `<tr${r.best ? ' class="best"' : ''}>${r.cells.map((c, i) => `<td${i ? ' class="num"' : ''}>${cell(c)}</td>`).join('')}</tr>`)).join('')}</tbody></table>`;
  }
  /** The "Show the numbers" table of a chart over SNR. */
  function snrTable(el, xs, cols) {
    table(el, [['Signal (dB)', ...cols.map((c) => c.name)]], xs.map((x, i) => ({ cells: [minus(x), ...cols.map((c) => c.fmt(c.v[i]))] })));
  }
  const colsOf = (series, fmt) => series.map((se) => ({ name: se.name, v: se.v.map((p) => p[1]), fmt }));

  // ------------------------------------------------------------------------------------------- the results
  function build(R) {
    const pairs = (xs, ys, f = (v) => v) => xs.map((x, i) => [x, fin(ys[i]) ? f(ys[i]) : NaN]);

    // directions: the AOD error of one satellite, in beam spacings
    {
      const A = R.angles, xs = A.snr, b = (v) => v / R.dnu;
      const S = [
        { name: "LUMEN's network", c: 'var(--s1)', v: pairs(xs, A.nbe_ang, b) },
        { name: 'Grid search', c: 'var(--s3)', v: pairs(xs, A.grid_ang, b) },
        { name: 'ESPRIT', c: 'var(--s2)', v: pairs(xs, A.esp_ang, b) },
        { name: 'Best possible', c: 'var(--ink2)', dash: 'd', v: pairs(xs, A.crb_ang, b) },
      ];
      plot($('#x-dir'), { x: snrAxis(-50, 20), y: { log: true, min: 1e-5, max: 10, label: 'Direction error, in beam spacings (RMS)', fmt: tickNum, tip: fmtSig }, series: S });
      snrTable($('#t-dir .scroll'), xs, colsOf(S, fmtSig));
    }

    // Table I, split into its two parts
    const T1 = R.table1;
    const t1row = (r, name, best) => r && ({ best, cells: [best ? { t: name, b: true } : name, fmtM(r.rmse_0), fmtM(r.rmse_35), fmtM(r.rmse_40), fmtPct(r.cov_40), fmtM(r.a95_40)] });
    const t1head = [['', 'Error, 0 dB', 'Error, −35 dB', 'Error, −40 dB', 'Inside the ellipse', 'Ellipse size']];
    const bound = T1.find((r) => r.group === 'Bound');
    const byName = (n) => T1.find((r) => r.method === n);

    // search or learning: same weights, different AOD estimators
    {
      const E = R.estimators, xs = E.snr;
      const S = [
        { name: 'ESPRIT', c: 'var(--s2)', v: pairs(xs, E.esp) },
        { name: "LUMEN's network", c: 'var(--s1)', v: pairs(xs, E.nbe) },
        { name: 'Grid search', c: 'var(--s3)', v: pairs(xs, E.grid) },
        { name: 'Newton, two starts', c: 'var(--s7)', dash: 'dd', v: pairs(xs, E.two) },
        { name: 'Newton, strongest beam', c: 'var(--s5)', dash: 'd', v: pairs(xs, E.peak) },
        { name: 'CNN only (coarse)', c: 'var(--s6)', v: pairs(xs, E.cnn) },
      ];
      plot($('#x-search'), { x: snrAxis(-45, 10), y: ratioAxis(0.8, 300), series: S, refs: [{ y: 1, name: 'Best possible', inLegend: true }] });
      snrTable($('#t-search .scroll'), xs, colsOf(S, fmtX));
      table($('#tab1a'), t1head, [
        t1row(bound, 'Best possible'),
        { grp: 'Same weights (curvature) and fusion, different direction finders' },
        t1row(byName('ESPRIT'), 'ESPRIT'),
        t1row(byName('Strongest beam + Newton'), 'Newton, strongest beam'),
        t1row(byName('Two-start Newton'), 'Newton, two starts'),
        t1row(byName('Grid search (ML)'), 'Grid search'),
        t1row(byName('CNN only'), 'CNN only'),
        t1row(byName('NBE'), "LUMEN's network"),
        { grp: 'The classic method' },
        t1row(byName('ESPRIT+RCG'), 'ESPRIT+RCG'),
      ].filter(Boolean));
    }

    // weights: same NBE angles, different weights, with and without the robust (Student-t) step
    {
      const Wt = R.weights, xs = Wt.snr;
      const mk = (st) => [
        { name: 'Learned (LUMEN)', c: 'var(--s1)', v: pairs(xs, Wt[`learn${st}`]) },
        { name: 'Curvature', c: 'var(--s3)', v: pairs(xs, Wt[`plug${st}`]) },
        { name: 'SNR-based', c: 'var(--s4)', v: pairs(xs, Wt[`snr${st}`]) },
        { name: 'Equal', c: 'var(--ink2)', v: pairs(xs, Wt[`eq${st}`]) },
        { name: 'True Fisher information', c: 'var(--ink)', dash: 'd', v: pairs(xs, Wt[`orac${st}`]) },
      ];
      const S1 = mk(1), S0 = mk(0);
      plot($('#x-w1'), { x: snrAxis(-45, -20), y: ratioAxis(0.8, 200), series: S1, refs: [{ y: 1, name: 'Best possible' }] });
      plot($('#x-w0'), { x: snrAxis(-45, -20), y: ratioAxis(0.8, 200), series: S0, refs: [{ y: 1, name: 'Best possible' }] });
      snrTable($('#t-weights .scroll'), xs, [...colsOf(S1, fmtX).map((c) => ({ ...c, name: `${c.name}, robust` })),
        ...colsOf(S0, fmtX).map((c) => ({ ...c, name: `${c.name}, not robust` }))]);
      table($('#tab1b'), t1head, [
        t1row(bound, 'Best possible'),
        { grp: "Same directions (LUMEN's network), different weights" },
        t1row(byName('Equal'), 'Equal'),
        t1row(byName('SNR-based'), 'SNR-based'),
        t1row(byName('True EFIM (oracle)'), 'True Fisher information'),
        t1row(byName('Learned, without Student-t'), 'Learned, without the robust step'),
        t1row(byName('Learned (LUMEN)'), 'LUMEN (learned, robust)', true),
      ].filter(Boolean));
    }

    // ellipses: coverage and size for three kinds of uncertainty
    {
      const El = R.ellipses, xs = El.snr;
      const sets = (pre) => [
        { name: 'Learned (LUMEN)', c: 'var(--s1)', v: pairs(xs, El[`${pre}_learn`]) },
        { name: 'Curvature', c: 'var(--s3)', v: pairs(xs, El[`${pre}_plug`]) },
        { name: 'True Fisher information', c: 'var(--ink)', dash: 'd', v: pairs(xs, El[`${pre}_orac`]) },
      ];
      const C = sets('cov'), Z = sets('size');
      plot($('#x-cov'), { x: snrAxis(-45, 20), y: pctAxis('Share of runs'), series: C, refs: [{ y: 95, name: 'Goal 95%' }] });
      plot($('#x-size'), { x: snrAxis(-45, 20), y: { log: true, min: 0.8, max: 100, label: 'Ellipse size ÷ best possible ellipse', fmt: tickX, tip: fmtX }, series: Z, refs: [{ y: 1, name: 'Best possible' }] });
      snrTable($('#t-ell .scroll'), xs, [...colsOf(C, fmtPct).map((c) => ({ ...c, name: `${c.name}, inside` })),
        ...colsOf(Z, fmtX).map((c) => ({ ...c, name: `${c.name}, size` }))]);
    }

    // warnings: error against ellipse size in ten groups, and single AOD estimates at -40 dB
    {
      const levels = [-35, -40, -42.5, -45];
      const S = levels.map((s, i) => ({
        name: fmtDb(s), c: `var(--o${i + 1})`, mark: 'o', r: 3.5,
        v: R.groups.filter((g) => g.snr === s).map((g) => [1e3 * g.a95, 1e3 * g.rmse, g]),
      }));
      plot($('#x-groups'), {
        x: { log: true, min: 200, max: 4e5, label: 'Median size of the 95% ellipse in the group', fmt: tickM },
        y: { log: true, min: 100, max: 3e5, label: 'Position error in the group (RMS)', fmt: tickM },
        series: S, hover: 'pt', ml: 60,
        ptTip: (se, p) => `<div><b>${esc(se.name)}, group ${p[2].group} of 10</b></div><div>Ellipse ${fmtM(p[0])}, error ${fmtM(p[1])}</div><div>${fmtPct(p[2].cov)} of fixes inside their ellipse</div>`,
      });
      const rel = R.scatter.reliable, amb = R.scatter.ambiguous;
      const sc = (key) => [
        { name: 'Right beam', c: 'var(--ink2)', dots: true, op: 0.3, r: 2, v: rel.err.map((e, i) => [rel[key][i], e]) },
        { name: 'Wrong beam', c: 'var(--s5)', dots: true, op: 0.7, r: 2.4, v: amb.err.map((e, i) => [amb[key][i], e]) },
      ];
      const scCfg = (key) => ({
        x: { log: true, min: 0.01, max: 100, label: 'Predicted spread (beam spacings)', fmt: tickNum },
        y: { log: true, min: 1e-5, max: 30, label: 'Actual error (beam spacings)', fmt: tickNum },
        series: sc(key), slope: { k: 1.96, name: 'Edge of the 95% interval' }, hover: 'pt', ml: 62,
        ptTip: (se, p) => `<div><b>${esc(se.name)}</b></div><div>Predicted spread ${fmtSig(p[0])}, actual error ${fmtSig(p[1])}</div><div>${p[1] <= 1.96 * p[0] ? 'Inside' : 'Outside'} its 95% interval</div>`,
      });
      plot($('#x-sc-plug'), scCfg('plug'));
      plot($('#x-sc-learn'), scCfg('learn'));
      const inside = (set, key) => 100 * set.err.filter((e, i) => e <= 1.96 * set[key][i]).length / set.err.length;
      const det = $('.scroll', $('#t-warn'));
      det.innerHTML = '<div class="g1"></div><div class="g2"></div>';
      table($('.g1', det), [['Estimates at −40 dB', 'Curvature', 'Learned (LUMEN)']], [
        { cells: ['Wrong beam, inside the 95% interval', fmtPct(inside(amb, 'plug')), fmtPct(inside(amb, 'learn'))] },
        { cells: ['Right beam, inside the 95% interval', fmtPct(inside(rel, 'plug')), fmtPct(inside(rel, 'learn'))] },
      ]);
      table($('.g2', det), [['Signal (dB)', 'Group', 'Ellipse size', 'Error', 'Inside']],
        R.groups.map((g) => ({ cells: [minus(g.snr), String(g.group), fmtM(1e3 * g.a95), fmtM(1e3 * g.rmse), fmtPct(g.cov)] })));
    }

    // delay search
    {
      const F = R.delay_failures, C = R.delay_cost;
      const S1 = [
        { name: 'Strongest beam pair (LUMEN)', c: 'var(--s1)', mark: 'o', r: 3.5, v: pairs(F.snr, F.pair) },
        { name: 'Total power', c: 'var(--s5)', mark: 'o', r: 3.5, v: pairs(F.snr, F.total) },
      ];
      const S2 = [
        { name: 'LUMEN', c: 'var(--s1)', v: pairs(C.snr, C.lumen) },
        { name: 'LUMEN, true delay', c: 'var(--s1)', dash: 'dt', v: pairs(C.snr, C.lumen_true) },
        { name: 'ESPRIT+RCG', c: 'var(--s2)', v: pairs(C.snr, C.base) },
        { name: 'ESPRIT+RCG, true delay', c: 'var(--s2)', dash: 'dt', v: pairs(C.snr, C.base_true) },
      ];
      plot($('#x-dfail'), { x: snrAxis(-45, -25), y: { ...pctAxis('Searches off by more than one sample'), tip: fmtPct1 }, series: S1 });
      plot($('#x-dcost'), { x: snrAxis(-45, 10), y: ratioAxis(0.8, 150), series: S2, refs: [{ y: 1, name: 'Best possible', inLegend: true }] });
      const det = $('.scroll', $('#t-delay'));
      det.innerHTML = '<div class="g1"></div><div class="g2"></div>';
      snrTable($('.g1', det), F.snr, colsOf(S1, fmtPct1));
      snrTable($('.g2', det), C.snr, colsOf(S2, fmtX));
      const names = { LUMEN: 'LUMEN', 'Grid search, plug-in': 'Grid search', 'ESPRIT+RCG': 'ESPRIT+RCG' };
      table($('#tabthr'), [['', 'With the delay search', 'At the true delay', 'Two satellites']],
        R.thresholds.map((r) => ({ best: r.method === 'LUMEN', cells: [r.method === 'LUMEN' ? { t: 'LUMEN', b: true } : names[r.method] || r.method, fmtThr(r.delay_search), fmtThr(r.true_delay), fmtThr(r.delay_search_M2)] })));
    }

    // new constellations (Table II)
    {
      const T2 = R.table2;
      const cAx = { min: 0.5, max: 6.5, ticks: [1, 2, 3, 4, 5, 6], fmt: String, label: 'Satellites', tip: (m) => `${m} satellite${m > 1 ? 's' : ''}` };
      const ser = (s) => [
        { name: 'LUMEN', c: 'var(--s1)', mark: 'o', v: T2.map((r) => [r.M, r[`lumen_${s}`]]) },
        { name: 'ESPRIT+RCG', c: 'var(--s2)', mark: 'o', v: T2.map((r) => [r.M, r[`base_${s}`]]) },
        { name: 'Best possible', c: 'var(--ink2)', dash: 'd', v: T2.map((r) => [r.M, r[`peb_${s}`]]) },
      ];
      plot($('#x-c0'), { x: cAx, y: { log: true, min: 4, max: 40, ticks: [5, 10, 20, 40], label: 'Position error (RMS)', fmt: tickM, tip: fmtM }, series: ser(0) });
      plot($('#x-c35'), { x: cAx, y: { log: true, min: 200, max: 1e5, label: 'Position error (RMS)', fmt: tickM, tip: fmtM }, series: ser(35) });
      const pair = (r, s) => {
        const b = r[`base_${s}`], l = r[`lumen_${s}`];
        return [{ t: fmtM(b), b: b < l }, { t: fmtM(l), b: l <= b }];
      };
      table($('#tab2'), [['', { t: '0 dB', span: 4 }, { t: '−35 dB', span: 4 }],
        ['Satellites', 'Best possible', 'ESPRIT+RCG', 'LUMEN', 'Inside the ellipse', 'Best possible', 'ESPRIT+RCG', 'LUMEN', 'Inside the ellipse']],
      T2.map((r) => ({ cells: [String(r.M), fmtM(r.peb_0), ...pair(r, 0), fmtPct(r.cov_0), fmtM(r.peb_35), ...pair(r, 35), fmtPct(r.cov_35)] })), 'compact');
    }

    // imperfect antennas: fixed phase-error patterns (one dot per pattern) and Table III
    {
      const Fx = R.fixed, cats = [20, 0, -35, -40];
      const aAx = { min: 0.5, max: 4.5, ticks: [1, 2, 3, 4], fmt: (v) => fmtDb(cats[v - 1]), label: 'Signal strength' };
      const ser = (key) => [
        { name: 'Grid search', c: 'var(--s3)', mark: 'x', noLine: true, v: Fx.grid.map((r) => [r.x, r[key], r]) },
        { name: 'LUMEN, trained on ideal arrays', c: 'var(--s1)', mark: 'ring', noLine: true, v: Fx.ideal.map((r) => [r.x, r[key], r]) },
        { name: 'LUMEN, retrained', c: 'var(--s1)', mark: 'o', noLine: true, v: Fx.retrained.map((r) => [r.x, r[key], r]) },
      ];
      const ptTip = (se, p) => `<div><b>${esc(se.name)}</b></div><div>Pattern ${p[2].pattern} at ${fmtDb(p[2].snr)}</div><div>Error ${fmtM(p[2].rmse)}, ${fmtPct(p[2].cov)} inside the ellipse</div>`;
      plot($('#x-a-err'), { x: aAx, y: { log: true, min: 8, max: 2e4, ticks: [10, 100, 1000, 10000], label: 'Position error (RMS)', fmt: tickM }, series: ser('rmse'), hover: 'pt', ptTip });
      plot($('#x-a-cov'), { x: aAx, y: pctAxis('Share of runs'), series: ser('cov'), refs: [{ y: 95, name: 'Goal 95%', inLegend: true }], hover: 'pt', ptTip });
      const names = { 'Strongest beam, plug-in': 'Newton, strongest beam', 'Grid search, plug-in': 'Grid search', 'LUMEN, ideal': 'LUMEN, trained on ideal arrays', 'LUMEN, retrained': 'LUMEN, retrained' };
      table($('#tab3'), [['', { t: 'Redrawn in every trial', span: 4 }, { t: 'Fixed per satellite, median of 10 patterns', span: 4 }],
        ['', 'Error, 0 dB', 'Error, −40 dB', 'Inside, 0 dB', 'Inside, −40 dB', 'Error, 0 dB', 'Error, −40 dB', 'Inside, 0 dB', 'Inside, −40 dB']],
      R.table3.map((r) => {
        const best = r.method === 'LUMEN, retrained', n = names[r.method] || r.method;
        return { best, cells: [best ? { t: n, b: true } : n, fmtM(r.redrawn_rmse_0), fmtM(r.redrawn_rmse_40), fmtPct(r.redrawn_cov_0), fmtPct(r.redrawn_cov_40),
          fmtM(r.fixed_rmse_med_0), fmtM(r.fixed_rmse_med_40), fmtPct(r.fixed_cov_med_0), fmtPct(r.fixed_cov_med_40)] };
      }), 'compact');
    }
  }

  // ------------------------------------------------------------------------------------------- tabs
  const tabs = $$('#explore [role=tab]');
  function select(t, focus) {
    for (const b of tabs) {
      const on = b === t;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      $(`#${b.getAttribute('aria-controls')}`).hidden = !on;
    }
    if (focus) t.focus({ preventScroll: true });
    const strip = t.parentElement; // keep the chosen tab in view inside the scrolling strip
    if (t.offsetLeft < strip.scrollLeft || t.offsetLeft + t.offsetWidth > strip.scrollLeft + strip.clientWidth) {
      strip.scrollTo({ left: Math.max(0, t.offsetLeft - 24), behavior: 'smooth' });
    }
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => select(t));
    t.addEventListener('keydown', (e) => {
      const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (j == null) return;
      e.preventDefault();
      select(tabs[(j + tabs.length) % tabs.length], true);
    });
  });
  const deep = tabs.find((t) => `#${t.getAttribute('aria-controls')}` === location.hash);
  if (deep) select(deep);

  fetch('data/results.json')
    .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(build)
    .catch(() => { $('#explore-err').hidden = false; });
}
