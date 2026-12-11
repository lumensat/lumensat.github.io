/* LUMEN in the browser.
 *
 * A line-by-line port of the Python package `leopos` (repository root) for the "true delay" receive chain of the
 * paper: the beam-domain signal model, the rank-one front end, the neural beamspace estimator (NBE) with the
 * trained weights, the grid search of the concentrated likelihood, ESPRIT+RCG, the robust Gauss-Newton fusion on the
 * Earth's surface and the position error bound. tests/web/check_engine.js checks it against the Python output.
 *
 * Works as a classic script in a page or a Web Worker (sets self.LumenEngine) and as a Node module.
 */
(function (root) {
  'use strict';

  const PI = Math.PI;
  const RE = 6378.0e3;
  const CFG = Object.freeze({ nsc: 512, nt: 24, rsa: 16, nr: 8, rut: 4, H: 200e3, cover: 100e3 });
  const GAIN = CFG.nsc * CFG.rut * CFG.rut * CFG.rsa * CFG.rsa; // kappa / (SNR (H/r)^2) = N_sc R_ut R_sa
  const RU = CFG.rut * CFG.rut; // 16 UT beams
  const RS = CFG.rsa * CFG.rsa; // 256 satellite beams
  const K = CFG.rsa; // beams per axis
  const CHI2_95 = 5.991;
  const CENTER = [0, 0, RE];
  const REF_OFFSETS_KM = [[-60, 40], [150, 120], [130, -150], [-170, -110], [10, 200], [220, -20]];

  // ------------------------------------------------------------------------------------------- small vectors
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const scl = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const nrm = (a) => Math.sqrt(dot(a, a));
  const unit = (a) => scl(a, 1 / nrm(a));
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

  // ------------------------------------------------------------------------------------------- random numbers
  function makeRng(seed) {
    // xoshiro128** seeded by splitmix32; normal() by Box-Muller
    let s = (seed >>> 0) || 1;
    const sm = () => {
      s = (s + 0x9e3779b9) >>> 0;
      let z = s;
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
      return (z ^ (z >>> 16)) >>> 0;
    };
    let a = sm(), b = sm(), c = sm(), d = sm();
    const next = () => {
      const r = Math.imul(((Math.imul(b, 5) << 7) | (Math.imul(b, 5) >>> 25)), 9) >>> 0;
      const t = (b << 9) >>> 0;
      c = (c ^ a) >>> 0; d = (d ^ b) >>> 0; b = (b ^ c) >>> 0; a = (a ^ d) >>> 0;
      c = (c ^ t) >>> 0; d = ((d << 11) | (d >>> 21)) >>> 0;
      return r;
    };
    let spare = null;
    return {
      u: () => (next() + 0.5) / 4294967296, // (0, 1)
      normal() {
        if (spare !== null) { const v = spare; spare = null; return v; }
        const u1 = (next() + 0.5) / 4294967296, u2 = next() / 4294967296;
        const rr = Math.sqrt(-2 * Math.log(u1));
        spare = rr * Math.sin(2 * PI * u2);
        return rr * Math.cos(2 * PI * u2);
      },
    };
  }

  // ------------------------------------------------------------------------------------------- geometry
  function tangentBasis(p) {
    const n = unit(p);
    const ref = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const e = unit(cross(ref, n));
    return [e, cross(n, e)]; // [east, north]
  }
  const tvec = (U, a, b) => add(scl(U[0], a), scl(U[1], b));
  const tproj = (U, x) => [dot(U[0], x), dot(U[1], x)];

  function expMap(p, t, radius = RE) {
    const nt = nrm(t);
    if (nt < 1e-12) return p.slice();
    const a = nt / radius;
    return add(scl(p, Math.cos(a)), scl(t, radius * Math.sin(a) / nt));
  }

  function logMap(p, x, radius = RE) {
    const n = scl(p, 1 / radius), xn = scl(x, 1 / radius);
    const c = Math.min(1, Math.max(-1, dot(n, xn)));
    const a = Math.acos(c);
    const d = sub(xn, scl(n, c));
    const nd = nrm(d);
    return nd < 1e-15 ? [0, 0, 0] : scl(d, radius * a / nd);
  }

  const UC = tangentBasis(CENTER);
  /** Ground point from (east, north) offsets in metres from the centre of the service area (geodesic). */
  const groundPoint = (east, north) => expMap(CENTER, tvec(UC, east, north));
  /** (east, north) in metres of a ground point, relative to the centre of the service area. */
  const mapXY = (x) => tproj(UC, logMap(CENTER, scl(x, RE / nrm(x))));

  function attitudeTowards(q, target) {
    const z = unit(sub(target, q));
    const ref = Math.abs(z[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const x = unit(cross(ref, z));
    return [x, cross(z, x), z]; // columns: array x, array y, boresight
  }

  function satellite(eastKm, northKm) {
    const ssp = groundPoint(eastKm * 1e3, northKm * 1e3);
    const q = scl(ssp, (RE + CFG.H) / RE);
    return { q, R: attitudeTowards(q, CENTER), east: eastKm, north: northKm };
  }
  const referenceSatellites = (M) => REF_OFFSETS_KM.slice(0, M).map(([e, n]) => satellite(e, n));

  function sampleCap(rng) {
    const rr = CFG.cover * Math.sqrt(rng.u());
    const ang = 2 * PI * rng.u();
    return expMap(CENTER, tvec(UC, rr * Math.cos(ang), rr * Math.sin(ang)));
  }

  /** AOD direction cosines (u, v) at the satellite, slant range r and the rows of d(u, v)/dp. */
  function linkGeometry(p, sat) {
    const d = sub(p, sat.q);
    const r = nrm(d);
    const dn = scl(d, 1 / r);
    const [x, y] = sat.R;
    const u = dot(x, dn), v = dot(y, dn);
    return { u, v, r, dn, J0: scl(sub(x, scl(dn, u)), 1 / r), J1: scl(sub(y, scl(dn, v)), 1 / r) };
  }

  function directionGlobal(sat, u, v) {
    const w = Math.sqrt(Math.max(1 - u * u - v * v, 1e-9));
    const [x, y, z] = sat.R;
    return add(add(scl(x, u), scl(y, v)), scl(z, w));
  }

  function raySphere(q, f, radius = RE) {
    const b = dot(q, f), c = dot(q, q) - radius * radius;
    const disc = b * b - c;
    if (disc >= 0) return { p: add(q, scl(f, -b - Math.sqrt(disc))), hit: true };
    const x = add(q, scl(f, -b));
    return { p: scl(x, radius / nrm(x)), hit: false };
  }

  // ------------------------------------------------------------------------------------------- beams
  function dftGrid(N) {
    const g = new Float64Array(N);
    for (let k = 0; k < N; k++) g[k] = -1 + 2 * k / N;
    return g;
  }
  function sectorStart(N, Kb, x) {
    const g = dftGrid(N);
    let k = 0, best = Infinity;
    for (let i = 0; i < N; i++) { const dd = Math.abs(x - g[i]); if (dd < best) { best = dd; k = i; } }
    return Math.min(Math.max(k - (Kb >> 1), 0), N - Kb);
  }
  const SAT_K0 = sectorStart(CFG.nt, CFG.rsa, 0);
  const NU = dftGrid(CFG.nt).slice(SAT_K0, SAT_K0 + CFG.rsa); // satellite sector, 16 beams
  const NU_UT = dftGrid(CFG.nr);
  const DNU = 2 / CFG.nt;

  /** Dirichlet beam responses b_k(x) and their first two derivatives (torch_phys.beam_all). */
  function beamAll(N, nu, x, b, b1, b2) {
    const N21 = N * N - 1;
    for (let k = 0; k < nu.length; k++) {
      const a = PI * (x - nu[k]);
      const s = Math.sin(a / 2), c = Math.cos(a / 2);
      let D, D1, D2;
      if (Math.abs(s) < 1e-5) {
        D = 1 - N21 * a * a / 24; D1 = -N21 * a / 12; D2 = -N21 / 12;
      } else {
        const S = Math.sin(N * a / 2), C = Math.cos(N * a / 2);
        D = S / (N * s);
        D1 = (0.5 * N * C * s - 0.5 * S * c) / (N * s * s);
        D2 = -N21 / 4 * D - D1 * c / s;
      }
      b[k] = D;
      if (b1) { b1[k] = PI * D1; b2[k] = PI * PI * D2; }
    }
  }

  // scratch buffers for the likelihood (single-threaded use)
  const SB = new Float64Array(K), SB1 = new Float64Array(K), SB2 = new Float64Array(K);

  /** Concentrated log-likelihood F(x) = |b(x)^T y|^2 / ||b(x)||^2 and its first two derivatives (eq. (8)). */
  function cll(yr, yi, x) {
    beamAll(CFG.nt, NU, x, SB, SB1, SB2);
    let zr = 0, zi = 0, z1r = 0, z1i = 0, z2r = 0, z2i = 0, n = 0, n1 = 0, n2a = 0, n2b = 0;
    for (let k = 0; k < K; k++) {
      const b = SB[k], b1 = SB1[k], b2 = SB2[k], r = yr[k], i = yi[k];
      zr += b * r; zi += b * i; z1r += b1 * r; z1i += b1 * i; z2r += b2 * r; z2i += b2 * i;
      n += b * b; n1 += b * b1; n2a += b1 * b1; n2b += b * b2;
    }
    n1 *= 2;
    const n2 = 2 * (n2a + n2b);
    const A = zr * zr + zi * zi;
    const A1 = 2 * (zr * z1r + zi * z1i);
    const A2 = 2 * (z1r * z1r + z1i * z1i + zr * z2r + zi * z2i);
    return {
      F: A / n,
      F1: (A1 * n - A * n1) / (n * n),
      F2: (A2 * n * n - A * n2 * n - 2 * A1 * n1 * n + 2 * A * n1 * n1) / (n * n * n),
    };
  }

  const XLO = NU[0] - DNU / 2, XHI = NU[K - 1] + DNU / 2;
  const clampX = (x) => Math.min(Math.max(x, XLO), XHI);

  /** Newton steps on F from x (leopos.mbest._newton); eta: optional per-step damping. */
  function newton(yr, yi, x, iters, eta) {
    for (let l = 0; l < iters; l++) {
      const { F1, F2 } = cll(yr, yi, x);
      let step = F2 < 0 ? -F1 / F2 : Math.sign(F1) * DNU / 4;
      step = Math.min(Math.max(step, -DNU / 2), DNU / 2);
      x = clampX(x + (eta ? eta[l] : 1) * step);
    }
    return x;
  }

  // ------------------------------------------------------------------------------------------- dense linear algebra
  /** Eigen-decomposition of a real symmetric matrix (JAMA tred2 + tql2). A: array of rows. Returns {d, V}. */
  function symEig(A) {
    const n = A.length;
    const V = A.map((r) => Float64Array.from(r));
    const d = new Float64Array(n), e = new Float64Array(n);
    for (let j = 0; j < n; j++) d[j] = V[n - 1][j];
    for (let i = n - 1; i > 0; i--) {
      let scale = 0, h = 0;
      for (let k = 0; k < i; k++) scale += Math.abs(d[k]);
      if (scale === 0) {
        e[i] = d[i - 1];
        for (let j = 0; j < i; j++) { d[j] = V[i - 1][j]; V[i][j] = 0; V[j][i] = 0; }
      } else {
        for (let k = 0; k < i; k++) { d[k] /= scale; h += d[k] * d[k]; }
        let f = d[i - 1];
        let g = Math.sqrt(h);
        if (f > 0) g = -g;
        e[i] = scale * g;
        h -= f * g;
        d[i - 1] = f - g;
        for (let j = 0; j < i; j++) e[j] = 0;
        for (let j = 0; j < i; j++) {
          f = d[j];
          V[j][i] = f;
          g = e[j] + V[j][j] * f;
          for (let k = j + 1; k <= i - 1; k++) { g += V[k][j] * d[k]; e[k] += V[k][j] * f; }
          e[j] = g;
        }
        f = 0;
        for (let j = 0; j < i; j++) { e[j] /= h; f += e[j] * d[j]; }
        const hh = f / (h + h);
        for (let j = 0; j < i; j++) e[j] -= hh * d[j];
        for (let j = 0; j < i; j++) {
          f = d[j]; g = e[j];
          for (let k = j; k <= i - 1; k++) V[k][j] -= (f * e[k] + g * d[k]);
          d[j] = V[i - 1][j];
          V[i][j] = 0;
        }
      }
      d[i] = h;
    }
    for (let i = 0; i < n - 1; i++) {
      V[n - 1][i] = V[i][i];
      V[i][i] = 1;
      const h = d[i + 1];
      if (h !== 0) {
        for (let k = 0; k <= i; k++) d[k] = V[k][i + 1] / h;
        for (let j = 0; j <= i; j++) {
          let g = 0;
          for (let k = 0; k <= i; k++) g += V[k][i + 1] * V[k][j];
          for (let k = 0; k <= i; k++) V[k][j] -= g * d[k];
        }
      }
      for (let k = 0; k <= i; k++) V[k][i + 1] = 0;
    }
    for (let j = 0; j < n; j++) { d[j] = V[n - 1][j]; V[n - 1][j] = 0; }
    V[n - 1][n - 1] = 1;
    e[0] = 0;
    // tql2
    for (let i = 1; i < n; i++) e[i - 1] = e[i];
    e[n - 1] = 0;
    let f = 0, tst1 = 0;
    const eps = 2 ** -52;
    for (let l = 0; l < n; l++) {
      tst1 = Math.max(tst1, Math.abs(d[l]) + Math.abs(e[l]));
      let m = l;
      while (m < n) { if (Math.abs(e[m]) <= eps * tst1) break; m++; }
      if (m > l) {
        let iter = 0;
        do {
          iter++;
          let g = d[l];
          let p = (d[l + 1] - g) / (2 * e[l]);
          let r = Math.hypot(p, 1);
          if (p < 0) r = -r;
          d[l] = e[l] / (p + r);
          d[l + 1] = e[l] * (p + r);
          const dl1 = d[l + 1];
          let h = g - d[l];
          for (let i = l + 2; i < n; i++) d[i] -= h;
          f += h;
          p = d[m];
          let c = 1, c2 = c, c3 = c, s = 0, s2 = 0;
          const el1 = e[l + 1];
          for (let i = m - 1; i >= l; i--) {
            c3 = c2; c2 = c; s2 = s;
            g = c * e[i]; h = c * p;
            r = Math.hypot(p, e[i]);
            e[i + 1] = s * r;
            s = e[i] / r; c = p / r;
            p = c * d[i] - s * g;
            d[i + 1] = h + s * (c * g + s * d[i]);
            for (let k = 0; k < n; k++) {
              h = V[k][i + 1];
              V[k][i + 1] = s * V[k][i] + c * h;
              V[k][i] = c * V[k][i] - s * h;
            }
          }
          p = -s * s2 * c3 * el1 * e[l] / dl1;
          e[l] = s * p;
          d[l] = c * p;
        } while (Math.abs(e[l]) > eps * tst1 && iter < 60);
      }
      d[l] += f;
      e[l] = 0;
    }
    return { d, V };
  }

  /** Largest eigenvalue and its eigenvector of a Hermitian n x n matrix (Hr + j Hi, row-major Float64Arrays). */
  function hermTop(Hr, Hi, n) {
    const A = [];
    for (let i = 0; i < 2 * n; i++) A.push(new Float64Array(2 * n));
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const r = Hr[i * n + j], im = Hi[i * n + j];
        A[i][j] = r; A[i + n][j + n] = r; A[i][j + n] = -im; A[i + n][j] = im;
      }
    }
    const { d, V } = symEig(A);
    let k = 0;
    for (let i = 1; i < 2 * n; i++) if (d[i] > d[k]) k = i;
    const vr = new Float64Array(n), vi = new Float64Array(n);
    let s = 0;
    for (let i = 0; i < n; i++) { vr[i] = V[i][k]; vi[i] = V[i + n][k]; s += vr[i] * vr[i] + vi[i] * vi[i]; }
    s = 1 / Math.sqrt(s);
    for (let i = 0; i < n; i++) { vr[i] *= s; vi[i] *= s; }
    return { w: d[k], vr, vi };
  }

  function inv2(S) {
    const det = S[0] * S[3] - S[1] * S[2];
    return [S[3] / det, -S[1] / det, -S[2] / det, S[0] / det];
  }
  function eig2max(S) {
    const tr = (S[0] + S[3]) / 2, df = (S[0] - S[3]) / 2;
    return tr + Math.sqrt(df * df + S[1] * S[2]);
  }
  /** Solve A x = b for a small dense system (Gaussian elimination with partial pivoting). */
  function solve(A, b) {
    const n = b.length;
    const M = A.map((r, i) => [...r, b[i]]);
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = c + 1; r < n; r++) {
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    const x = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) {
      let s = M[r][n];
      for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
      x[r] = s / M[r][r];
    }
    return x;
  }

  // ------------------------------------------------------------------------------------------- signal model
  /**
   * G = c b_ut b_sa^T + N (true-delay chain, leopos.fullchain.simulate_G_aligned) for one satellite.
   * Returns {Gr, Gi (16 x 256 row-major), kappa, u, v, th1, th2, r, kx0, ky0}.
   */
  function simulateG(p, sat, az, snrDb, rng) {
    const lg = linkGeometry(p, sat);
    const Ut = tangentBasis(p);
    const ca = Math.cos(az), sa = Math.sin(az);
    const xut = add(scl(Ut[0], ca), scl(Ut[1], sa));
    const yut = add(scl(Ut[0], -sa), scl(Ut[1], ca));
    const th1 = -dot(lg.dn, xut), th2 = -dot(lg.dn, yut);
    const kx0 = sectorStart(CFG.nr, CFG.rut, th1), ky0 = sectorStart(CFG.nr, CFG.rut, th2);
    const bx = new Float64Array(K), by = new Float64Array(K);
    beamAll(CFG.nt, NU, lg.u, bx); beamAll(CFG.nt, NU, lg.v, by);
    const bux = new Float64Array(CFG.rut), buy = new Float64Array(CFG.rut);
    beamAll(CFG.nr, NU_UT.subarray(kx0, kx0 + CFG.rut), th1, bux);
    beamAll(CFG.nr, NU_UT.subarray(ky0, ky0 + CFG.rut), th2, buy);
    const kappa = GAIN * 10 ** (snrDb / 10) * (CFG.H / lg.r) ** 2;
    const ph = 2 * PI * rng.u();
    const cr = Math.sqrt(kappa) * Math.cos(ph), ci = Math.sqrt(kappa) * Math.sin(ph);
    const Gr = new Float64Array(RU * RS), Gi = new Float64Array(RU * RS);
    const h = Math.SQRT1_2;
    for (let i = 0; i < RU; i++) {
      const bu = bux[i >> 2] * buy[i & 3];
      for (let j = 0; j < RS; j++) {
        const g = bu * bx[j >> 4] * by[j & 15];
        Gr[i * RS + j] = cr * g + h * rng.normal();
        Gi[i * RS + j] = ci * g + h * rng.normal();
      }
    }
    return { Gr, Gi, kappa, u: lg.u, v: lg.v, th1, th2, r: lg.r, kx0, ky0 };
  }

  /** Rank-one front end (torch_phys.frontend): mode vectors yx, yy (unit noise per entry) and the SNR estimate. */
  function frontend(Gr, Gi) {
    const Hr = new Float64Array(RU * RU), Hi = new Float64Array(RU * RU);
    let tot = 0;
    for (let a = 0; a < RU; a++) {
      for (let b = a; b < RU; b++) {
        let sr = 0, si = 0;
        const oa = a * RS, ob = b * RS;
        for (let j = 0; j < RS; j++) {
          const ar = Gr[oa + j], ai = Gi[oa + j], br = Gr[ob + j], bi = Gi[ob + j];
          sr += ar * br + ai * bi; si += ai * br - ar * bi; // G[a,j] conj(G[b,j])
        }
        Hr[a * RU + b] = sr; Hi[a * RU + b] = si; Hr[b * RU + a] = sr; Hi[b * RU + a] = -si;
      }
      tot += Hr[a * RU + a];
    }
    const top = hermTop(Hr, Hi, RU);
    // s = G^T conj(uh): s_j = sum_i G[i,j] conj(uh_i)
    const sr = new Float64Array(RS), si = new Float64Array(RS);
    for (let i = 0; i < RU; i++) {
      const ur = top.vr[i], ui = -top.vi[i];
      for (let j = 0; j < RS; j++) {
        const gr = Gr[i * RS + j], gi = Gi[i * RS + j];
        sr[j] += gr * ur - gi * ui; si[j] += gr * ui + gi * ur;
      }
    }
    // B = reshape(s, 16, 16); top singular triplet from B B^H
    const Br = new Float64Array(K * K), Bi = new Float64Array(K * K);
    for (let a = 0; a < K; a++) {
      for (let b = a; b < K; b++) {
        let pr = 0, pi = 0;
        for (let j = 0; j < K; j++) {
          const ar = sr[a * K + j], ai = si[a * K + j], br = sr[b * K + j], bi = si[b * K + j];
          pr += ar * br + ai * bi; pi += ai * br - ar * bi;
        }
        Br[a * K + b] = pr; Bi[a * K + b] = pi; Br[b * K + a] = pr; Bi[b * K + a] = -pi;
      }
    }
    const t2 = hermTop(Br, Bi, K);
    const S0 = Math.sqrt(Math.max(t2.w, 0));
    const yxr = new Float64Array(K), yxi = new Float64Array(K), yyr = new Float64Array(K), yyi = new Float64Array(K);
    for (let a = 0; a < K; a++) { yxr[a] = t2.vr[a] * S0; yxi[a] = t2.vi[a] * S0; }
    // yy = S0 Vh0 = U0^H B  (row vector): yy_j = sum_a conj(U0_a) B[a, j]
    for (let a = 0; a < K; a++) {
      const ur = t2.vr[a], ui = -t2.vi[a];
      for (let j = 0; j < K; j++) {
        const br = sr[a * K + j], bi = si[a * K + j];
        yyr[j] += ur * br - ui * bi; yyi[j] += ur * bi + ui * br;
      }
    }
    const sigma2 = Math.max((tot - top.w) / (RU * RS - RU - RS + 1), 1e-12);
    const snrEntry = Math.max(top.w - (RU + RS) * sigma2, 1e-12) / (RU * RS * sigma2);
    return { yxr, yxi, yyr, yyi, sigma2, snrEntry, sr, si };
  }

  // ------------------------------------------------------------------------------------------- NBE
  function b64bytes(s) {
    if (typeof atob === 'function') {
      const bin = atob(s);
      const u = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      return u;
    }
    return new Uint8Array(Buffer.from(s, 'base64'));
  }

  function loadNBE(doc) {
    const T = {};
    for (const [k, t] of Object.entries(doc.tensors)) {
      const bytes = b64bytes(t.data);
      const src = doc.dtype === 'float64' ? new Float64Array(bytes.buffer, bytes.byteOffset, bytes.length / 8)
        : new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
      T[k] = { shape: t.shape, w: Float64Array.from(src) };
    }
    const conv = [0, 2, 4, 6, 8].map((i) => ({ W: T[`cnn.${i}.weight`].w, b: T[`cnn.${i}.bias`].w, shape: T[`cnn.${i}.weight`].shape }));
    const lin = [0, 2, 4].map((i) => ({ W: T[`unc.${i}.weight`].w, b: T[`unc.${i}.bias`].w, shape: T[`unc.${i}.weight`].shape }));
    const nl = doc.n_newton || 3;
    return { conv, lin, damp_a: T.damp_a.w, damp_b: T.damp_b.w, nNewton: nl };
  }

  const silu = (x) => x / (1 + Math.exp(-x));
  const sigmoid = (x) => 1 / (1 + Math.exp(-x));

  function conv1d(X, cin, layer, act) {
    const [cout, , ks] = layer.shape;
    const pad = (ks - 1) >> 1;
    const Y = new Float64Array(cout * K);
    for (let o = 0; o < cout; o++) {
      const yo = o * K;
      for (let t = 0; t < K; t++) Y[yo + t] = layer.b[o];
      for (let i = 0; i < cin; i++) {
        const xi = i * K, wo = (o * cin + i) * ks;
        for (let j = 0; j < ks; j++) {
          const w = layer.W[wo + j], off = j - pad;
          const t0 = Math.max(0, -off), t1 = Math.min(K, K - off);
          for (let t = t0; t < t1; t++) Y[yo + t] += w * X[xi + t + off];
        }
      }
      if (act) for (let t = 0; t < K; t++) Y[yo + t] = silu(Y[yo + t]);
    }
    return Y;
  }

  function linear(x, layer, act) {
    const [out, inp] = layer.shape;
    const y = new Float64Array(out);
    for (let o = 0; o < out; o++) {
      let s = layer.b[o];
      for (let i = 0; i < inp; i++) s += layer.W[o * inp + i] * x[i];
      y[o] = act ? silu(s) : s;
    }
    return y;
  }

  /** Uncertainty head: log-variance = -log(observed information) + learned correction. */
  function nbeHead(net, yr, yi, x, logsnr, gap, ent) {
    const { F, F2 } = cll(yr, yi, x);
    const info = Math.max(-F2, 1e-6);
    let e2 = 0;
    for (let k = 0; k < K; k++) e2 += yr[k] * yr[k] + yi[k] * yi[k];
    const resid = Math.max(e2 - F, 1e-6) / (K - 1);
    const feats = [Math.log10(info) / 5, logsnr / 5, Math.log10(resid), ent, Math.log10(gap + 1e-3) / 5, x / 0.6];
    let h = linear(feats, net.lin[0], true);
    h = linear(h, net.lin[1], true);
    const corr = linear(h, net.lin[2], false)[0];
    return { logvar: Math.min(Math.max(-Math.log(info) + corr, -40), 2), info };
  }

  /** NBE1D.forward for one mode vector y (yr + j yi, 16 beams): direction cosine and log-variance. */
  function nbe(net, yr, yi) {
    let k = 0, best = -1;
    for (let i = 0; i < K; i++) { const m = yr[i] * yr[i] + yi[i] * yi[i]; if (m > best) { best = m; k = i; } }
    const pr = yr[k], pi = yi[k], pk2 = pr * pr + pi * pi;
    const logsnr = Math.log10(pk2 + 1e-12);
    const X = new Float64Array(4 * K);
    for (let i = 0; i < K; i++) {
      // y conj(pk) / |pk|^2
      X[i] = (yr[i] * pr + yi[i] * pi) / (pk2 + 1e-30);
      X[K + i] = (yi[i] * pr - yr[i] * pi) / (pk2 + 1e-30);
      X[2 * K + i] = logsnr / 5;
      X[3 * K + i] = (i - (K - 1) / 2) / (K / 2);
    }
    let h = conv1d(X, 4, net.conv[0], true);
    h = conv1d(h, 48, net.conv[1], true);
    h = conv1d(h, 48, net.conv[2], true);
    h = conv1d(h, 48, net.conv[3], true);
    const out = conv1d(h, 48, net.conv[4], false);
    const logit = out.subarray(0, K), off = new Float64Array(K);
    let lmax = -Infinity;
    for (let i = 0; i < K; i++) { off[i] = Math.tanh(out[K + i]); if (logit[i] > lmax) lmax = logit[i]; }
    let z = 0;
    const p = new Float64Array(K);
    for (let i = 0; i < K; i++) { p[i] = Math.exp(logit[i] - lmax); z += p[i]; }
    let x0 = 0, ent = 0;
    for (let i = 0; i < K; i++) {
      p[i] /= z;
      x0 += p[i] * (NU[i] + off[i] * DNU);
      ent -= p[i] * Math.log(p[i] + 1e-12);
    }
    // top-2 beams of the CNN, refined by the unfolded Newton layers with learned damping
    let t0 = 0;
    for (let i = 1; i < K; i++) if (logit[i] > logit[t0]) t0 = i;
    let t1 = t0 === 0 ? 1 : 0;
    for (let i = 0; i < K; i++) if (i !== t0 && logit[i] > logit[t1]) t1 = i;
    const eta = [];
    for (let l = 0; l < net.nNewton; l++) eta.push(sigmoid(net.damp_a[l] * (logsnr - 2) + net.damp_b[l]));
    const xa = newton(yr, yi, NU[t0] + off[t0] * DNU, net.nNewton, eta);
    const xb = newton(yr, yi, NU[t1] + off[t1] * DNU, net.nNewton, eta);
    const Fa = cll(yr, yi, xa).F, Fb = cll(yr, yi, xb).F;
    const x = Fa >= Fb ? xa : xb;
    const gap = Math.abs(Fa - Fb);
    const hd = nbeHead(net, yr, yi, x, logsnr, gap, ent);
    return { x, logvar: hd.logvar, info: hd.info, x0, gap, ent, logsnr, prob: p, off };
  }

  // ------------------------------------------------------------------------------------------- model-based estimators
  const GRID_N = 16 * K + 1;
  const GRID = new Float64Array(GRID_N);
  const GRID_B = new Float64Array(GRID_N * K);
  const GRID_NRM = new Float64Array(GRID_N);
  for (let g = 0; g < GRID_N; g++) {
    GRID[g] = XLO + (XHI - XLO) * g / (GRID_N - 1);
    const b = GRID_B.subarray(g * K, (g + 1) * K);
    beamAll(CFG.nt, NU, GRID[g], b);
    let s = 0;
    for (let k = 0; k < K; k++) s += b[k] * b[k];
    GRID_NRM[g] = s;
  }

  /** Global maximiser of F on the sector (grid step = 1/16 beam, then 6 Newton steps); plug-in precision -F''. */
  function gridML(yr, yi) {
    let gb = 0, Fb = -1;
    for (let g = 0; g < GRID_N; g++) {
      let zr = 0, zi = 0;
      const o = g * K;
      for (let k = 0; k < K; k++) { zr += GRID_B[o + k] * yr[k]; zi += GRID_B[o + k] * yi[k]; }
      const F = (zr * zr + zi * zi) / GRID_NRM[g];
      if (F > Fb) { Fb = F; gb = g; }
    }
    const x = newton(yr, yi, GRID[gb], 6);
    return { x, info: Math.max(-cll(yr, yi, x).F2, 1e-6) };
  }

  const BETA = Array.from(NU, (n) => PI * n);
  /** Single-source real-valued DFT-beamspace ESPRIT from a complex mode vector (baselines.beamspace_esprit_1d). */
  function esprit1d(er, ei) {
    let k = 0, best = -1;
    for (let i = 0; i < K; i++) { const m = er[i] * er[i] + ei[i] * ei[i]; if (m > best) { best = m; k = i; } }
    const pr = er[k], pi = ei[k], pa = Math.sqrt(best) + 1e-30;
    const ar = new Float64Array(K), ai = new Float64Array(K);
    let s11 = 0, s12 = 0, s22 = 0;
    for (let i = 0; i < K; i++) {
      ar[i] = (er[i] * pr + ei[i] * pi) / pa;
      ai[i] = (ei[i] * pr - er[i] * pi) / pa;
      s11 += ar[i] * ar[i]; s12 += ar[i] * ai[i]; s22 += ai[i] * ai[i];
    }
    // principal right singular vector (c, s) of E = [ar ai]
    const th = 0.5 * Math.atan2(2 * s12, s11 - s22);
    const c = Math.cos(th), s = Math.sin(th);
    const r = new Float64Array(K);
    for (let i = 0; i < K; i++) r[i] = c * ar[i] + s * ai[i];
    let aa = 0, ab = 0;
    for (let i = 0; i < K - 1; i++) {
      const a = Math.cos(BETA[i] / 2) * r[i] + Math.cos(BETA[i + 1] / 2) * r[i + 1];
      const b = Math.sin(BETA[i] / 2) * r[i] + Math.sin(BETA[i + 1] / 2) * r[i + 1];
      aa += a * a; ab += a * b;
    }
    return 2 / PI * Math.atan(ab / (aa + 1e-30));
  }

  /** (u, v) from G via the HOSVD of the beam-domain tensor and beamspace ESPRIT (baselines.tensor_esprit). */
  function tensorEsprit(Gr, Gi) {
    const H1r = new Float64Array(K * K), H1i = new Float64Array(K * K);
    const H2r = new Float64Array(K * K), H2i = new Float64Array(K * K);
    for (let i = 0; i < RU; i++) {
      const o = i * RS;
      for (let a = 0; a < K; a++) {
        for (let b = a; b < K; b++) {
          let r1 = 0, i1 = 0, r2 = 0, i2 = 0;
          for (let c = 0; c < K; c++) {
            // mode 1: T[a, c, i] conj(T[b, c, i]),  T[kx, ky, i] = G[i, kx*16 + ky]
            let xr = Gr[o + a * K + c], xi = Gi[o + a * K + c], yr = Gr[o + b * K + c], yi = Gi[o + b * K + c];
            r1 += xr * yr + xi * yi; i1 += xi * yr - xr * yi;
            // mode 2: T[c, a, i] conj(T[c, b, i])
            xr = Gr[o + c * K + a]; xi = Gi[o + c * K + a]; yr = Gr[o + c * K + b]; yi = Gi[o + c * K + b];
            r2 += xr * yr + xi * yi; i2 += xi * yr - xr * yi;
          }
          H1r[a * K + b] += r1; H1i[a * K + b] += i1; H2r[a * K + b] += r2; H2i[a * K + b] += i2;
        }
      }
    }
    for (let a = 0; a < K; a++) {
      for (let b = a + 1; b < K; b++) {
        H1r[b * K + a] = H1r[a * K + b]; H1i[b * K + a] = -H1i[a * K + b];
        H2r[b * K + a] = H2r[a * K + b]; H2i[b * K + a] = -H2i[a * K + b];
      }
    }
    const e1 = hermTop(H1r, H1i, K), e2 = hermTop(H2r, H2i, K);
    return [esprit1d(e1.vr, e1.vi), esprit1d(e2.vr, e2.vi)];
  }

  // ------------------------------------------------------------------------------------------- positioning
  function lsLines(sats, dirs, w) {
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b = [0, 0, 0];
    sats.forEach((s, m) => {
      const f = dirs[m];
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          const P = (i === j ? 1 : 0) - f[i] * f[j];
          A[i][j] += w[m] * P;
          b[i] += w[m] * P * s.q[j];
        }
      }
    });
    return solve(A, b);
  }

  /** Riemannian conjugate gradient on the Earth sphere (baselines.rcg_sphere). */
  function rcgSphere(sats, dirs, w, x0, maxIter = 35, tol = 1e-12, c1 = 1e-4) {
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b = [0, 0, 0];
    sats.forEach((s, m) => {
      const f = dirs[m], q = scl(s.q, 1 / RE);
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          const P = (i === j ? 1 : 0) - f[i] * f[j];
          A[i][j] += w[m] * P;
          b[i] += w[m] * P * q[j];
        }
      }
    });
    const tr = A[0][0] + A[1][1] + A[2][2];
    for (let i = 0; i < 3; i++) { b[i] /= tr; for (let j = 0; j < 3; j++) A[i][j] /= tr; }
    const mul = (x) => [dot(A[0], x), dot(A[1], x), dot(A[2], x)];
    const cg = (x) => { const Ax = mul(x); return [dot(x, Ax) - 2 * dot(b, x), scl(sub(Ax, b), 2)]; };
    let x = unit(x0);
    let [fx, eg] = cg(x);
    let g = sub(eg, scl(x, dot(eg, x)));
    let D = scl(g, -1);
    for (let it = 1; it <= maxIter; it++) {
      if (nrm(g) < tol) break;
      const dAd = dot(D, mul(D));
      let beta = dAd > 0 ? -dot(eg, D) / (2 * dAd) : 1;
      let slope = dot(g, D);
      if (slope >= 0) { D = scl(g, -1); slope = dot(g, D); }
      let xn, fn, egn;
      for (let k = 0; k < 30; k++) {
        xn = unit(add(x, scl(D, beta)));
        [fn, egn] = cg(xn);
        if (fn <= fx + c1 * beta * slope) break;
        beta *= 0.5;
      }
      const gn = sub(egn, scl(xn, dot(egn, xn)));
      const TD = sub(D, scl(xn, dot(D, xn)));
      const Tg = sub(g, scl(xn, dot(g, xn)));
      const y = sub(gn, Tg);
      const den = dot(TD, y);
      const gam = Math.abs(den) > 1e-300 ? Math.max(dot(gn, y) / den, 0) : 0;
      D = add(scl(gn, -1), scl(TD, gam));
      x = xn; fx = fn; eg = egn; g = gn;
    }
    return scl(x, RE);
  }

  /** ESPRIT+RCG positioning chain with SNR weights (baselines.baseline_position). */
  function baselinePosition(sats, uv, w) {
    const dirs = sats.map((s, m) => directionGlobal(s, uv[m][0], uv[m][1]));
    if (sats.length === 1) return raySphere(sats[0].q, dirs[0]).p;
    return rcgSphere(sats, dirs, w, lsLines(sats, dirs, w));
  }

  /** A = d(u, v)/d(tangent displacement) at p (2 x 2, row-major) for one satellite. */
  function tangentJac(p, s, U) {
    const lg = linkGeometry(p, s);
    return { lg, A: [dot(lg.J0, U[0]), dot(lg.J0, U[1]), dot(lg.J1, U[0]), dot(lg.J1, U[1])] };
  }
  // A^T diag(l) A
  const ata = (A, l) => [
    l[0] * A[0] * A[0] + l[1] * A[2] * A[2], l[0] * A[0] * A[1] + l[1] * A[2] * A[3],
    l[0] * A[0] * A[1] + l[1] * A[2] * A[3], l[0] * A[1] * A[1] + l[1] * A[3] * A[3]];

  function gnSteps(p, sats, uv, lam, w, nIter) {
    for (let it = 0; it < nIter; it++) {
      const U = tangentBasis(p);
      const H = [0, 0, 0, 0], g = [0, 0];
      sats.forEach((s, m) => {
        const { lg, A } = tangentJac(p, s, U);
        const r0 = uv[m][0] - lg.u, r1 = uv[m][1] - lg.v;
        const h = ata(A, lam[m]);
        for (let i = 0; i < 4; i++) H[i] += w[m] * h[i];
        g[0] += w[m] * (A[0] * lam[m][0] * r0 + A[2] * lam[m][1] * r1);
        g[1] += w[m] * (A[1] * lam[m][0] * r0 + A[3] * lam[m][1] * r1);
      });
      const reg = 1e-12 * (H[0] + H[3]);
      const Hi = inv2([H[0] + reg, H[1], H[2], H[3] + reg]);
      let dx = [Hi[0] * g[0] + Hi[1] * g[1], Hi[2] * g[0] + Hi[3] * g[1]];
      const ndx = Math.hypot(dx[0], dx[1]);
      if (!Number.isFinite(ndx)) break;
      if (ndx > 3e5) dx = [dx[0] * 3e5 / ndx, dx[1] * 3e5 / ndx];
      p = expMap(p, tvec(U, dx[0], dx[1]));
    }
    return p;
  }

  /**
   * Uncertainty-weighted fusion on the Earth's surface (fusion.manifold_fusion, robust Student-t reweighting).
   * uv: per satellite [u, v]; lam: per satellite diagonal precisions [lu, lv]. Returns {p, Sig (2x2, tangent
   * basis U at p), U, w, foot (per-satellite ray-sphere points)}.
   */
  function fuse(sats, uv, lam, robust = true, dof = 4, nIrls = 3, nIter = 2) {
    const M = sats.length;
    const foot = [], wts = [];
    sats.forEach((s, m) => {
      const pm = raySphere(s.q, directionGlobal(s, uv[m][0], uv[m][1])).p;
      foot.push(pm);
      const { A } = tangentJac(pm, s, tangentBasis(pm));
      const h = ata(A, lam[m]);
      wts.push(h[0] + h[3]);
    });
    let p = [0, 0, 0];
    foot.forEach((pm, m) => { p = add(p, scl(pm, wts[m])); });
    p = scl(p, RE / nrm(p)); // precision-weighted mean of the footprints, back on the sphere
    let w = new Array(M).fill(1);
    p = gnSteps(p, sats, uv, lam, w, nIter);
    if (robust && M > 1) {
      for (let r = 0; r < nIrls; r++) {
        w = sats.map((s, m) => {
          const lg = linkGeometry(p, s);
          const r0 = uv[m][0] - lg.u, r1 = uv[m][1] - lg.v;
          const d2 = r0 * r0 * lam[m][0] + r1 * r1 * lam[m][1];
          return Math.min(1, (dof + 2) / (dof + d2));
        });
        p = gnSteps(p, sats, uv, lam, w, nIter);
      }
    }
    const U = tangentBasis(p);
    const H = [0, 0, 0, 0];
    sats.forEach((s, m) => {
      const { A } = tangentJac(p, s, U);
      const h = ata(A, lam[m]);
      for (let i = 0; i < 4; i++) H[i] += w[m] * h[i];
    });
    return { p, Sig: inv2(H), U, w, foot };
  }

  /** 2x2 equivalent Fisher information of (u, v) for one satellite (crb.efim_uv; unit noise variance). */
  function efimUV(link) {
    const mk = (N, nu, x) => {
      const b = new Float64Array(nu.length), b1 = new Float64Array(nu.length), b2 = new Float64Array(nu.length);
      beamAll(N, nu, x, b, b1, b2);
      return [b, b1];
    };
    const modes = [mk(CFG.nt, NU, link.u), mk(CFG.nt, NU, link.v),
      mk(CFG.nr, NU_UT.subarray(link.kx0, link.kx0 + CFG.rut), link.th1),
      mk(CFG.nr, NU_UT.subarray(link.ky0, link.ky0 + CFG.rut), link.th2)];
    const c = Math.sqrt(link.kappa);
    const params = [[0, c, 0], [1, c, 0], [2, c, 0], [3, c, 0], [-1, 1, 0], [-1, 0, 1]]; // (mode, Re coef, Im coef)
    const J = params.map(() => new Array(6).fill(0));
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++) {
        let prod = 1;
        for (let k = 0; k < 4; k++) {
          const vi = params[i][0] === k ? modes[k][1] : modes[k][0];
          const vj = params[j][0] === k ? modes[k][1] : modes[k][0];
          let s = 0;
          for (let t = 0; t < vi.length; t++) s += vi[t] * vj[t];
          prod *= s;
        }
        // 2 Re(conj(ci) cj prod)
        J[i][j] = 2 * (params[i][1] * params[j][1] + params[i][2] * params[j][2]) * prod;
      }
    }
    const C = J.slice(2).map((r) => r.slice(2));
    const B0 = J[0].slice(2), B1 = J[1].slice(2);
    const x0 = solve(C, B0), x1 = solve(C, B1);
    const d = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
    return [J[0][0] - d(B0, x0), J[0][1] - d(B0, x1), J[1][0] - d(B1, x0), J[1][1] - d(B1, x1)];
  }

  /** Position error bound with the altitude constraint (crb.peb): {peb, Sc (2x2), a95}. */
  function positionBound(p, sats, efims) {
    const U = tangentBasis(p);
    const H = [0, 0, 0, 0];
    sats.forEach((s, m) => {
      const { A } = tangentJac(p, s, U);
      const Jm = efims[m];
      // A^T J A
      const t = [Jm[0] * A[0] + Jm[1] * A[2], Jm[0] * A[1] + Jm[1] * A[3], Jm[2] * A[0] + Jm[3] * A[2], Jm[2] * A[1] + Jm[3] * A[3]];
      H[0] += A[0] * t[0] + A[2] * t[2]; H[1] += A[0] * t[1] + A[2] * t[3];
      H[2] += A[1] * t[0] + A[3] * t[2]; H[3] += A[1] * t[1] + A[3] * t[3];
    });
    const Sc = inv2(H);
    return { peb: Math.sqrt(Sc[0] + Sc[3]), Sc, a95: Math.sqrt(CHI2_95 * Math.max(eig2max(Sc), 0)) };
  }

  function ellipseStats(p, est) {
    const e = sub(est.p, p);
    const et = tproj(est.U, e);
    const Si = inv2(est.Sig);
    const z2 = et[0] * (Si[0] * et[0] + Si[1] * et[1]) + et[1] * (Si[2] * et[0] + Si[3] * et[1]);
    return { err: nrm(e), z2, a95: Math.sqrt(CHI2_95 * Math.max(eig2max(est.Sig), 0)) };
  }

  // ------------------------------------------------------------------------------------------- one snapshot
  /**
   * Runs the whole chain for one snapshot.
   * opt: {sats, snrDb, user ([east, north] m) or null for a random point in the service area,
   *       methods: {grid, base}, detail}
   */
  function snapshot(net, opt, rng) {
    const sats = opt.sats;
    const M = sats.length;
    const p = opt.user ? groundPoint(opt.user[0], opt.user[1]) : sampleCap(rng);
    const az = 2 * PI * rng.u();
    const links = [], fes = [], est = [];
    for (let m = 0; m < M; m++) {
      const L = simulateG(p, sats[m], az, opt.snrDb, rng);
      const fe = frontend(L.Gr, L.Gi);
      const ax = nbe(net, fe.yxr, fe.yxi), ay = nbe(net, fe.yyr, fe.yyi);
      const e = { nbe: [ax, ay] };
      if (opt.methods.grid) e.grid = [gridML(fe.yxr, fe.yxi), gridML(fe.yyr, fe.yyi)];
      if (opt.methods.base) e.esp = tensorEsprit(L.Gr, L.Gi);
      links.push(L); fes.push(fe); est.push(e);
    }
    const out = { M };
    const lumen = fuse(sats, est.map((e) => [e.nbe[0].x, e.nbe[1].x]),
      est.map((e) => [Math.exp(-e.nbe[0].logvar), Math.exp(-e.nbe[1].logvar)]));
    out.lumen = ellipseStats(p, lumen);
    let grid = null;
    if (opt.methods.grid) {
      grid = fuse(sats, est.map((e) => [e.grid[0].x, e.grid[1].x]), est.map((e) => [e.grid[0].info, e.grid[1].info]));
      out.grid = ellipseStats(p, grid);
    }
    let base = null;
    if (opt.methods.base) {
      base = baselinePosition(sats, est.map((e) => e.esp), fes.map((f) => f.snrEntry));
      out.base = { err: nrm(sub(base, p)) };
    }
    const bound = positionBound(p, sats, links.map(efimUV));
    out.peb = bound.peb;
    out.a95crb = bound.a95;
    if (opt.detail) {
      const Up = tangentBasis(p);
      const loc = (x) => tproj(Up, sub(x, p)); // metres from the user, local east/north
      const rot = (est2) => { // covariance in the user's tangent basis (bases differ by << 1e-3 rad)
        const R = [dot(Up[0], est2.U[0]), dot(Up[0], est2.U[1]), dot(Up[1], est2.U[0]), dot(Up[1], est2.U[1])];
        const S = est2.Sig;
        const RS_ = [R[0] * S[0] + R[1] * S[2], R[0] * S[1] + R[1] * S[3], R[2] * S[0] + R[3] * S[2], R[2] * S[1] + R[3] * S[3]];
        return [RS_[0] * R[0] + RS_[1] * R[1], RS_[0] * R[2] + RS_[1] * R[3], RS_[2] * R[0] + RS_[3] * R[1], RS_[2] * R[2] + RS_[3] * R[3]];
      };
      out.user = mapXY(p);
      out.lumen.xy = loc(lumen.p); out.lumen.cov = rot(lumen); out.lumen.w = lumen.w;
      if (grid) { out.grid.xy = loc(grid.p); out.grid.cov = rot(grid); }
      if (base) out.base.xy = loc(base);
      out.bound = { cov: bound.Sc };
      out.sats = sats.map((s, m) => {
        const e = est[m], f = fes[m];
        // ground footprint of this satellite alone, with its own 95% ellipse
        const pm = lumen.foot[m];
        const Um = tangentBasis(pm);
        const { A } = tangentJac(pm, s, Um);
        const Sm = inv2(ata(A, [Math.exp(-e.nbe[0].logvar), Math.exp(-e.nbe[1].logvar)]));
        const beams = new Float64Array(RS);
        for (let j = 0; j < RS; j++) beams[j] = f.sr[j] * f.sr[j] + f.si[j] * f.si[j];
        const prof = (yr, yi) => Array.from(yr, (v, i) => Math.hypot(v, yi[i]));
        return {
          east: s.east, north: s.north, u: links[m].u, v: links[m].v, r: links[m].r,
          snrEntry: f.snrEntry, footXY: loc(pm), footCov: Sm,
          beams: Array.from(beams), profX: prof(f.yxr, f.yxi), profY: prof(f.yyr, f.yyi),
          nbe: e.nbe.map((a) => ({ x: a.x, sd: Math.exp(a.logvar / 2), x0: a.x0 })),
          grid: e.grid ? e.grid.map((a) => ({ x: a.x, sd: 1 / Math.sqrt(a.info) })) : null,
          esp: e.esp || null,
        };
      });
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------- Monte Carlo
  /**
   * A batch of independent snapshots, run a few at a time (so that a page or worker stays responsive).
   * opt: {sats: [[east, north] km, ...], snrDb, user ([east, north] m) or null, methods}
   */
  function makeJob(net, opt, seed) {
    const sats = opt.sats.map(([e, n]) => satellite(e, n));
    const rng = makeRng(seed);
    const o = { sats, snrDb: opt.snrDb, user: opt.user, methods: opt.methods };
    const res = { lumenErr: [], lumenZ2: [], lumenA95: [], gridErr: [], gridZ2: [], gridA95: [], baseErr: [], peb: [], a95crb: [] };
    return {
      res,
      done: 0,
      step(n) {
        for (let i = 0; i < n; i++) {
          const s = snapshot(net, o, rng);
          res.lumenErr.push(s.lumen.err); res.lumenZ2.push(s.lumen.z2); res.lumenA95.push(s.lumen.a95);
          if (s.grid) { res.gridErr.push(s.grid.err); res.gridZ2.push(s.grid.z2); res.gridA95.push(s.grid.a95); }
          if (s.base) res.baseErr.push(s.base.err);
          res.peb.push(s.peb); res.a95crb.push(s.a95crb);
          this.done++;
        }
      },
    };
  }

  const api = {
    CFG, RE, CHI2_95, NU, DNU, REF_OFFSETS_KM,
    makeRng, loadNBE, referenceSatellites, satellite, groundPoint, mapXY, tangentBasis,
    simulateG, frontend, nbe, gridML, tensorEsprit, baselinePosition, fuse, efimUV, positionBound, snapshot, makeJob,
    cll, symEig, hermTop, linkGeometry,
  };
  root.LumenEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
