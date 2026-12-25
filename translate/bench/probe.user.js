// ==UserScript==
// @name         tl latency probe
// @namespace    tl
// @version      3
// @updateURL    http://127.0.0.1:8090/bench/probe.user.js
// @downloadURL  http://127.0.0.1:8090/bench/probe.user.js
// @description  Logs page-load and translation latency on Papago and tl to the local tl collector (timings only).
// @match        https://papago.naver.com/*
// @match        http://127.0.0.1:8090/*
// @match        http://localhost:8090/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// ==/UserScript==
//
// What it records (sent to http://127.0.0.1:8090/api/bench, appended to a local JSONL file):
//   load:      ttfb, domInteractive, FCP, LCP, "usable" (the source box exists, is visible and enabled),
//              long-task time before usable, request count and bytes until usable.
//   translate: from the last keystroke of a burst of typing to the first visible change of the output
//              (keyToFirst), and to the output settling (keyToSettled: no change for SETTLE_MS),
//              plus the network requests made in between. Text lengths only, not the text,
//              unless LOG_TEXT is set to true below.
(function () {
  'use strict';
  const COLLECTOR = 'http://127.0.0.1:8090/api/bench';
  const LOG_TEXT = false;   // true: also log the source and output text
  const DEBUG = false;      // true: console.log what the probe finds and sends
  const SETTLE_MS = 1200;   // output unchanged this long = translation finished
  const site = location.hostname.includes('papago') ? 'papago' : 'tl';
  const t0wall = Date.now() - performance.now();

  // Where the source box and the output are. Papago's ids are known from its page (#txtSource /
  // #txtTarget); the fallbacks keep working if they change: the first visible textarea or
  // contenteditable is the source, and an element whose id/class/aria-label says target/result/output.
  const SEL = {
    papago: {src: '#txtSource, textarea#sourceEditArea, [id*="Source" i] textarea, textarea',
             out: '#txtTarget, #targetEditArea, [id*="target" i], [class*="target" i] [class*="text" i], [aria-label*="translat" i]'},
    tl: {src: '#src', out: '#out'},
  }[site];

  const log = (...a) => DEBUG && console.log('[tl-probe]', ...a);
  function send(rec) {
    rec.site = site; rec.ts = new Date().toISOString(); rec.ua = navigator.userAgent.match(/(Chrome|Firefox)\/[\d.]+/)?.[0];
    log('send', rec);
    const body = JSON.stringify(rec);
    if (typeof GM_xmlhttpRequest === 'function') {
      GM_xmlhttpRequest({method: 'POST', url: COLLECTOR, data: body, headers: {'Content-Type': 'application/json'}});
    } else {
      fetch(COLLECTOR, {method: 'POST', body, headers: {'Content-Type': 'application/json'}, keepalive: true}).catch(() => {});
    }
  }
  const desc = el => el ? (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
    (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : '')) : null;
  const EDITABLE = 'textarea, input[type="text"], input:not([type]), [contenteditable=""], [contenteditable="true"], [role="textbox"]';
  const big = el => { const b = el.getBoundingClientRect(); return b.width >= 120 && b.height >= 28; };
  const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const pick = sel => { for (const el of document.querySelectorAll(sel)) if (visible(el)) return el; return null; };
  const textOf = el => el ? (el.value ?? el.innerText ?? el.textContent ?? '') : '';
  const r = x => x == null ? null : Math.round(x);

  // ---- page load ---------------------------------------------------------
  let fcp = null, lcp = null, longTasks = 0, usableAt = null;
  try {
    new PerformanceObserver(l => l.getEntries().forEach(e => { if (e.name === 'first-contentful-paint') fcp = e.startTime; })).observe({type: 'paint', buffered: true});
    new PerformanceObserver(l => l.getEntries().forEach(e => { lcp = e.startTime; })).observe({type: 'largest-contentful-paint', buffered: true});
    new PerformanceObserver(l => l.getEntries().forEach(e => { if (usableAt == null) longTasks += e.duration; })).observe({type: 'longtask', buffered: true});
  } catch (e) { /* older browser */ }

  // usable = a visible, enabled text box big enough to type into is on the page (selector-free, so it
  // keeps working when the site changes its markup)
  function sourceBox() {
    const s = pick(SEL.src);
    if (s) return s;
    for (const el of document.querySelectorAll(EDITABLE)) if (visible(el) && big(el) && !el.disabled && !el.readOnly) return el;
    return null;
  }
  function checkUsable() {
    if (usableAt != null) return true;
    const s = sourceBox();
    if (s && !s.disabled && !s.readOnly) {
      // usable = the frame in which the box is first there and enabled
      usableAt = performance.now();
      log('usable', usableAt, s);
      return true;
    }
    return false;
  }
  const mo = new MutationObserver(() => { if (checkUsable()) mo.disconnect(); });
  mo.observe(document, {childList: true, subtree: true, attributes: true});

  addEventListener('load', () => setTimeout(() => {
    checkUsable();
    const nav = performance.getEntriesByType('navigation')[0] || {};
    const res = performance.getEntriesByType('resource').filter(e => usableAt == null || e.startTime <= usableAt);
    send({type: 'load', ttfb: r(nav.responseStart), domInteractive: r(nav.domInteractive), dcl: r(nav.domContentLoadedEventEnd),
      load: r(nav.loadEventEnd), fcp: r(fcp), lcp: r(lcp), usable: r(usableAt), longTaskMs: r(longTasks),
      requests: res.length, kb: Math.round(res.reduce((a, e) => a + (e.transferSize || 0), 0) / 1024) + Math.round((nav.transferSize || 0) / 1024),
      navType: nav.type, cached: nav.transferSize === 0, usableEl: desc(sourceBox())});
    // which editable elements the page has (tag/id/class only), to check what the probe latched onto
    send({type: 'dom', editables: [...document.querySelectorAll(EDITABLE)].filter(visible).slice(0, 8).map(desc)});
  }, 1500)); // after load: LCP and late paints are in

  // ---- translations ------------------------------------------------------
  // A burst = input events less than SETTLE_MS apart, in whatever editable element the user types into.
  // The output is the first element outside it whose text changes after the last keystroke (changes in
  // the same frame as a keystroke, like a character counter, are ignored); on tl, #out.
  let lastKey = 0, burstText = '', srcEl = null, outEl = null, firstAt = 0, lastChange = 0, settleTimer = 0, watching = false;
  const isEditable = el => el && el.nodeType === 1 && (el.matches(EDITABLE) || el.isContentEditable);

  document.addEventListener('input', e => {
    let t = e.target;
    while (t && !isEditable(t)) t = t.parentElement;
    if (!t) return;
    if (t.isContentEditable) while (t.parentElement && t.parentElement.isContentEditable) t = t.parentElement;
    srcEl = t;
    // The output: another text box on the page (Papago has two: source and translation), else
    // found per burst from the first text that changes (see outMo).
    const other = [...document.querySelectorAll(EDITABLE)].find(e => visible(e) && big(e) && e !== t && !t.contains(e) && !e.contains(t));
    if (site === 'tl') outEl = document.getElementById('out');
    else if (other) outEl = other;
    else if (!watching) outEl = null;
    lastKey = performance.now();
    burstText = textOf(t);
    watching = true;
    firstAt = 0; lastChange = 0; // measured from the last keystroke of the burst
    clearTimeout(settleTimer);
    settleTimer = setTimeout(finish, SETTLE_MS * 3); // give up if nothing ever changes
  }, true);

  const outMo = new MutationObserver(muts => {
    if (!watching) return;
    const now = performance.now();
    if (now - lastKey < 30) return; // same frame as the keystroke: counters, echoes
    let el = null;
    for (const m of muts) {
      const n = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!n || (srcEl && (srcEl.contains(n) || n.contains(srcEl)))) continue;
      if (site === 'tl' && !n.closest('#out')) continue;
      if (outEl && !outEl.contains(n)) continue; // the output is known: only its changes count
      const txt = (n.innerText || n.textContent || '').trim();
      if (!outEl && (txt.length < 3 || /^[\d,\s/]+$/.test(txt))) continue; // counters, labels
      if (!txt && !outEl) continue;
      el = n; break;
    }
    if (!el) return;
    if (!outEl) outEl = el;
    requestAnimationFrame(() => { // on screen
      const shown = performance.now();
      if (!firstAt) firstAt = shown;
      lastChange = shown;
      clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, SETTLE_MS);
    });
  });
  outMo.observe(document, {childList: true, subtree: true, characterData: true});

  function finish() {
    if (!watching) return;
    watching = false;
    const out = textOf(outEl);
    if (!burstText.trim()) return;
    const reqs = performance.getEntriesByType('resource').filter(e => e.startTime >= lastKey - 50 && e.startTime <= (lastChange || lastKey) + 50 &&
      (e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest'));
    const rec = {type: 'translate', keyToFirst: firstAt ? r(firstAt - lastKey) : null, keyToSettled: lastChange ? r(lastChange - lastKey) : null,
      srcLen: burstText.length, outLen: out.length, hangul: /[가-힣]/.test(burstText),
      requests: reqs.length, netMs: reqs.length ? r(Math.max(...reqs.map(e => e.responseEnd)) - Math.min(...reqs.map(e => e.startTime))) : null,
      srcEl: desc(srcEl), outEl: desc(outEl)};
    if (LOG_TEXT) { rec.text = burstText; rec.out = out; }
    send(rec);
  }
  log('probe active on', site, 'selectors', SEL);
})();
