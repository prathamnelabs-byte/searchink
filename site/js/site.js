/* SearchInk — site.js. No dependencies. */
(function () {
  'use strict';

  /* Only this script may hide content, and it reveals it again — so a missing
     or blocked script leaves the page fully visible instead of blank. */
  document.documentElement.classList.add('js');

  var year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());

  /* header gains its rule once the page has scrolled */
  var header = document.getElementById('header');
  function onScroll() {
    if (!header) return;
    header.classList.toggle('is-stuck', window.scrollY > 8);
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* mobile menu */
  var toggle = document.getElementById('navToggle');
  var nav = document.getElementById('nav');
  if (toggle && nav) {
    toggle.addEventListener('click', function () {
      var open = nav.classList.toggle('nav__open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    nav.querySelectorAll('.nav__links a').forEach(function (a) {
      a.addEventListener('click', function () {
        nav.classList.remove('nav__open');
        toggle.setAttribute('aria-expanded', 'false');
      });
    });
  }

  /* screenshot tabs */
  var tabs = Array.prototype.slice.call(document.querySelectorAll('.shots__tab'));
  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () {
      tabs.forEach(function (t) {
        t.setAttribute('aria-selected', 'false');
        var panel = document.getElementById(t.getAttribute('aria-controls'));
        if (panel) { panel.classList.remove('is-active'); panel.hidden = true; }
      });
      tab.setAttribute('aria-selected', 'true');
      var mine = document.getElementById(tab.getAttribute('aria-controls'));
      if (mine) { mine.classList.add('is-active'); mine.hidden = false; }
    });
  });

  /* Reveal on scroll — with two guarantees, because an invisible section is a
     far worse outcome than a missing animation:
       1. anything already in the viewport is shown immediately, and
       2. a timer shows everything else if the observer never fires. */
  var items = Array.prototype.slice.call(document.querySelectorAll('[data-reveal]'));

  function show(el) { el.classList.add('in'); }
  function showAll() { items.forEach(show); }

  if ('IntersectionObserver' in window && items.length) {
    var vh = window.innerHeight || document.documentElement.clientHeight;
    items.forEach(function (el) {
      var r = el.getBoundingClientRect();
      if (r.top < vh && r.bottom > 0) show(el);
    });

    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { show(e.target); io.unobserve(e.target); }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.05 });
    items.forEach(function (el) {
      if (!el.classList.contains('in')) io.observe(el);
    });

    /* an anchor jump can land past several sections at once */
    window.addEventListener('hashchange', function () {
      setTimeout(function () {
        items.forEach(function (el) {
          var r = el.getBoundingClientRect();
          if (r.top < window.innerHeight && r.bottom > 0) show(el);
        });
      }, 120);
    });

    setTimeout(showAll, 2500);
  } else {
    showAll();
  }

  /* copy the sample */
  var copy = document.querySelector('[data-copy]');
  if (copy) {
    copy.addEventListener('click', function () {
      var target = document.querySelector(copy.getAttribute('data-copy'));
      if (!target) return;
      var text = target.innerText;
      var done = function () {
        var old = copy.textContent;
        copy.textContent = 'Copied';
        setTimeout(function () { copy.textContent = old; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, done);
      } else {
        var ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); } catch (e) {}
        document.body.removeChild(ta); done();
      }
    });
  }
})();

/* ---------------------------------------------------------------- demo dialog */
(function () {
  var dialog = document.getElementById('demo-dialog');
  var form = document.getElementById('demo-form');
  if (!dialog || !form) return;

  var fields = form.querySelector('[data-fields]');
  var done = form.querySelector('[data-done]');
  var notice = form.querySelector('[data-connection-notice]');

  function open(e) {
    if (e) e.preventDefault();
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    var first = form.querySelector('#demo-name');
    if (first) setTimeout(function () { first.focus(); }, 60);
  }

  function close() {
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }

  document.querySelectorAll('[data-open-demo]').forEach(function (b) {
    b.addEventListener('click', open);
  });
  form.querySelectorAll('[data-close-demo]').forEach(function (b) {
    b.addEventListener('click', close);
  });
  dialog.addEventListener('click', function (e) {
    if (e.target === dialog) close();   /* backdrop */
  });

  /* Netlify Forms: post the encoded form to the page path, then confirm in place */
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var data = new FormData(form);
    if (!String(data.get('name') || '').trim() || !String(data.get('email') || '').trim()) {
      if (notice) notice.textContent = 'A name and a work email are needed.';
      return;
    }
    if (notice) notice.textContent = 'Sending…';
    var body = new URLSearchParams();
    data.forEach(function (v, k) { body.append(k, v); });

    fetch('/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        if (fields) fields.hidden = true;
        if (done) done.hidden = false;
      })
      .catch(function () {
        /* A static host without form handling would fail here; fall back to a
           plain submit so the request is not silently lost. */
        if (notice) notice.textContent = 'Could not send from here — opening a direct email instead.';
        var to = 'hello@searchink.in';
        var subject = encodeURIComponent('SearchInk demo request');
        var text = encodeURIComponent(
          'Name: ' + (data.get('name') || '') + '\n' +
          'Email: ' + (data.get('email') || '') + '\n' +
          'Company: ' + (data.get('company') || '') + '\n\n' +
          (data.get('message') || ''));
        window.location.href = 'mailto:' + to + '?subject=' + subject + '&body=' + text;
      });
  });
})();

/* ---------------------------------------------------------------- motion */
(function () {
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* header progress line */
  var header = document.getElementById('header');
  function progress() {
    if (!header) return;
    var h = document.documentElement.scrollHeight - window.innerHeight;
    var p = h > 0 ? Math.min(100, Math.max(0, (window.scrollY / h) * 100)) : 0;
    header.style.setProperty('--progress', p.toFixed(2) + '%');
  }
  window.addEventListener('scroll', progress, { passive: true });
  progress();

  /* the hero screenshot drifts slightly behind the scroll */
  var shot = document.querySelector('.hero__shot');
  if (shot && !reduce) {
    window.addEventListener('scroll', function () {
      var y = window.scrollY;
      if (y < 900) shot.style.transform = 'translate3d(0,' + (y * 0.06).toFixed(1) + 'px,0)';
    }, { passive: true });
  }

  /* card sheen follows the pointer */
  document.querySelectorAll('.card, .offer, .step-card, .dd').forEach(function (el) {
    el.addEventListener('pointermove', function (e) {
      var r = el.getBoundingClientRect();
      el.style.setProperty('--mx', ((e.clientX - r.left) / r.width * 100).toFixed(1) + '%');
      el.style.setProperty('--my', ((e.clientY - r.top) / r.height * 100).toFixed(1) + '%');
    });
  });

  /* counters settle upward once, when they come into view */
  var nums = Array.prototype.slice.call(document.querySelectorAll('[data-count]'));
  function settle(el) {
    var target = Number(el.getAttribute('data-count')) || 0;
    var comma = el.getAttribute('data-format') === 'comma';
    if (reduce) { el.textContent = comma ? target.toLocaleString('en-US') : String(target); return; }
    var start = performance.now(), dur = 1100;
    function tick(now) {
      var t = Math.min(1, (now - start) / dur);
      var eased = 1 - Math.pow(1 - t, 3);
      var v = Math.round(target * eased);
      el.textContent = comma ? v.toLocaleString('en-US') : String(v);
      if (t < 1) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }
  if ('IntersectionObserver' in window && nums.length) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { settle(e.target); io.unobserve(e.target); }
      });
    }, { threshold: 0.6 });
    nums.forEach(function (n) { io.observe(n); });
  } else {
    nums.forEach(settle);
  }
})();

/* ---------------------------------------------------------------- pricing toggle */
(function () {
  var buttons = Array.prototype.slice.call(document.querySelectorAll('[data-billing]'));
  if (!buttons.length) return;

  function apply(mode) {
    buttons.forEach(function (b) {
      b.classList.toggle('is-on', b.getAttribute('data-billing') === mode);
    });
    document.querySelectorAll('.price-value').forEach(function (el) {
      var v = el.getAttribute('data-' + mode);
      if (v) el.textContent = v;
    });
    document.querySelectorAll('.plan__per').forEach(function (el) {
      var v = el.getAttribute('data-' + mode);
      if (v) el.textContent = v;
    });
  }

  buttons.forEach(function (b) {
    b.addEventListener('click', function () { apply(b.getAttribute('data-billing')); });
  });
})();
