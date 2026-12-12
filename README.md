# LUMEN: finding you from satellite beams

An interactive website that explains LUMEN to a general audience: how several internet satellites in low orbit can
locate a user from the directions of their beams, with no shared clock, and how LUMEN says how sure it is with a
95% confidence ellipse. Visitors move the satellites and the user, change the signal strength and compare LUMEN with
a grid search and with the classic subspace method, ESPRIT+RCG. Everything runs in the browser.

**Live site:** https://lumensat.github.io

## The paper

J. Jalali, M. Darabi and N. Devroye, "LUMEN: Learned Uncertainty-Aware Manifold Estimation for Satellite Positioning
in Massive MIMO Multi-LEO Networks," preprint, 2026.

- PDF: https://lumensat.github.io/assets/LUMEN_paper.pdf
- Code: https://lumensat.github.io/assets/LUMEN_code.zip (the Python simulation: the library, the trained networks
  and the scripts that rerun every result of the paper and of this site, written out as CSV files)

```bibtex
@misc{jalali2026lumen,
  title  = {{LUMEN}: Learned Uncertainty-Aware Manifold Estimation for Satellite Positioning in Massive {MIMO}
            Multi-{LEO} Networks},
  author = {Jalali, Jalal and Darabi, Mostafa and Devroye, Natasha},
  year   = {2026},
  note   = {Preprint},
  url    = {https://lumensat.github.io}
}
```

## About the site

A static site with no build step:

- `index.html` and `css/site.css`: the page, with the LUMEN mark (a letter L in two pieces, a stem and a curved
  blade meeting at a cut corner), which is also the first letter of the name in the menu, on the cover and in the
  footer;
- `assets/authors/`: the authors' photos (Natasha Devroye's photo loads from her UIC lab page, with her initials
  as a fallback); `assets/juliaspace-logo.png`: the JuliaSpace logo for the "Powered by JuliaSpace LLC" lines;
- `favicon.svg`, `favicon.ico`, `favicon-32.png`, `apple-touch-icon.png`: the browser-tab and home-screen icons;
- `js/hero3d.js`: the moving 3D cover (a globe of land dots from Natural Earth, satellites on their orbits and the
  beams that find the user), drawn with three.js r149 (`js/vendor/three.min.js`, MIT licence in
  `js/vendor/three.LICENSE`); without WebGL, or with reduced motion, the page shows a still picture instead;
- `js/engine.js`: a JavaScript port of the paper's simulation (the receiver front end, the trained neural beamspace
  estimator, the fusion on the Earth's surface, ESPRIT+RCG and the position error bound);
- `js/worker.js`: runs the Monte Carlo trials in background threads; `js/app.js`: the controls, maps and charts;
- `js/nav.js`: the menu marks the section in view (bold, with a line that glides to it);
- `js/results.js`: the "All results" section, with every figure and table of the paper and the tests that did not
  fit in it;
- `data/nbe.json`: the 33,945 weights of the trained network; `data/paper.json`: the curves of Fig. 2 of the paper;
  `data/results.json`: the data of the "All results" section;
- `assets/`: the paper and the code download.

The simulator starts each trial at the true signal delay; the paper's full receiver also searches for the delay,
which costs LUMEN about 0.05 dB. The JavaScript port agrees with the paper's Python code stage by stage, and its
Monte Carlo statistics agree with the paper's within the trial noise. Every chart and table in "All results" comes
from the same simulations as the paper; the code download reruns them.

To view the site locally, run `python -m http.server` in this folder and open http://localhost:8000.
