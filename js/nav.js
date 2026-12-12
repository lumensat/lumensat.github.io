// The menu shows where you are: the link of the section in view is bold and bright, the others are gray, and a
// thin line glides from link to link, both when a link is clicked and while the page scrolls.
(() => {
  const strip = document.querySelector('.top .links');
  if (!strip) return;
  const links = [...strip.querySelectorAll('a[href^="#"]')];
  const secs = links.map((a) => document.querySelector(a.getAttribute('href')));
  const bar = document.querySelector('.top');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const line = document.createElement('span');
  line.className = 'ind';
  line.setAttribute('aria-hidden', 'true');
  strip.append(line);
  strip.classList.add('spy');

  let cur = -1; // index of the current link, -1 on the cover
  let lock = -1, lockUntil = 0; // after a click, the clicked link stays current until the page gets there

  function place(jump) {
    if (cur < 0) { line.classList.remove('on'); return; }
    const a = links[cur];
    if (jump) line.style.transition = 'opacity 0.3s, background-color 0.3s'; // appear in place, no glide
    line.style.width = `${a.offsetWidth}px`;
    line.style.transform = `translateX(${a.offsetLeft}px)`;
    if (jump) { void line.offsetWidth; line.style.transition = ''; }
    line.classList.add('on');
  }

  function setCur(i) {
    if (i === cur) return;
    const appear = cur < 0;
    cur = i;
    links.forEach((a, k) => (k === i ? a.setAttribute('aria-current', 'location') : a.removeAttribute('aria-current')));
    strip.classList.toggle('has-cur', i >= 0); // on the cover no link is current and none is grayed
    place(appear);
    if (i >= 0 && strip.scrollWidth > strip.clientWidth + 1) { // keep the link in view when the menu scrolls sideways
      const a = links[i];
      strip.scrollTo({ left: Math.max(0, a.offsetLeft - (strip.clientWidth - a.offsetWidth) / 2), behavior: reduce.matches ? 'auto' : 'smooth' });
    }
  }

  function spy() {
    const top = bar.offsetHeight;
    if (lock >= 0) {
      const s = secs[lock];
      if (performance.now() < lockUntil && s && Math.abs(s.getBoundingClientRect().top - top) > 2) return;
      lock = -1;
    }
    const y = top + innerHeight * 0.35; // a section is current once its top passes 35% of the screen
    let i = -1;
    secs.forEach((s, k) => { if (s && s.getBoundingClientRect().top <= y) i = k; });
    if (i >= 0 && innerHeight + scrollY >= document.documentElement.scrollHeight - 2) i = secs.length - 1; // page end
    setCur(i);
  }

  let queued = false;
  const onScroll = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; spy(); });
  };
  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('scrollend', spy);
  links.forEach((a, k) => a.addEventListener('click', () => {
    lock = k;
    lockUntil = performance.now() + 1800;
    setCur(k);
    setTimeout(spy, 1850); // settle on the section in view if the page could not get there
  }));
  for (const ev of ['wheel', 'touchstart']) addEventListener(ev, () => { lock = -1; }, { passive: true });
  addEventListener('resize', () => place(true));
  if (document.fonts) document.fonts.ready.then(() => place(true));
  spy();
})();
