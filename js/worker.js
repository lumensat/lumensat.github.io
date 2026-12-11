/* Runs Monte Carlo batches of the LUMEN simulator off the page's main thread. */
importScripts('engine.js');
const E = self.LumenEngine;
let net = null;
let current = 0;

self.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'init') {
    net = E.loadNBE(m.nbe);
    self.postMessage({ type: 'ready' });
  } else if (m.type === 'cancel') {
    current = 0;
  } else if (m.type === 'run') {
    current = m.id;
    const job = E.makeJob(net, m.opt, m.seed);
    const tick = () => {
      if (current !== m.id) return; // superseded or cancelled
      job.step(Math.min(m.chunk || 8, m.trials - job.done));
      if (job.done < m.trials) {
        self.postMessage({ type: 'progress', id: m.id, done: job.done });
        setTimeout(tick, 0);
      } else {
        self.postMessage({ type: 'done', id: m.id, res: job.res });
      }
    };
    tick();
  }
};
