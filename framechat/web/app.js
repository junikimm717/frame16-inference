import { html, render, useState, useEffect, useRef, useMemo } from '/vendor/preact-htm.js';
import { renderMarkdownBlocks } from '/md.js?v=12';

// Persistent WebSocket manager for /api/ws:
// - Streams completions over one open socket with server Ping/Pong liveness detection
// - Explicit stop sends {"id", "cancel": true}; closing tab/losing signal aborts upstream on server
let ws = null, wsSeq = 0, wsRetry = 250, wsTimer = 0, wsActive = null;
function openWS() {
  if (typeof WebSocket === 'undefined') return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(wsTimer);
  try {
    const u = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/ws';
    const sock = ws = new WebSocket(u);
    sock.onopen = () => { wsRetry = 250; };
    sock.onmessage = e => {
      if (!wsActive) return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.id !== wsActive.id) return;
      wsActive.onMsg(m);
    };
    sock.onclose = sock.onerror = () => {
      if (ws === sock) ws = null;
      if (wsActive && wsActive.sock === sock) {
        const a = wsActive;
        wsActive = null;
        a.onDrop();
      }
      if (!document.hidden) {
        clearTimeout(wsTimer);
        wsTimer = setTimeout(openWS, wsRetry);
        wsRetry = Math.min(5000, wsRetry * 2);
      }
    };
  } catch {}
}
openWS();
addEventListener('online', () => { wsRetry = 250; openWS(); });
addEventListener('focus', () => { wsRetry = 250; openWS(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { wsRetry = 250; openWS(); } });

const STORAGE_KEY = 'framechat-v1';
const SETTINGS_KEY = 'framechat-settings-v1';
const IS_TOUCH = matchMedia('(pointer: coarse)').matches;
const UI_VERSION = 28;

const TEMP_PRESETS = [
  { id: 'balanced', label: 'T=1.0', temp: 1.0, top_p: 0.95, top_k: 20, min_p: 0.0, presence_penalty: 0.4 },
  { id: 'code', label: 'T=0.6', temp: 0.6, top_p: 0.95, top_k: 20, min_p: 0.0, presence_penalty: 0.0 },
  { id: 'precise', label: 'T=0.3', temp: 0.3, top_p: 0.85, top_k: 20, min_p: 0.0, presence_penalty: 0.0 },
  { id: 'greedy', label: 'T=0', temp: 0.0, top_p: 1.0, top_k: 1, min_p: 0.0, presence_penalty: 0.0 },
];

const THINK_LEVELS = [
  { id: 'off',   label: 'NoThink', desc: 'Reasoning disabled (off)' },
  { id: 'low',   label: 'Low',     desc: 'Light reasoning effort (low)' },
  { id: 'high',  label: 'Think',   desc: 'High reasoning effort (default)' },
  { id: 'xhigh', label: 'Think++', desc: 'Extra-high reasoning effort (xhigh)' },
];

const STARTERS = [
  '한국에서 혼자 여행하기 좋은 도시 3곳 추천해 줘.',
  'Write a clean lock-free SPSC ring buffer in C++20.',
  'Explain how speculative decoding with EAGLE-3 MTP works.',
  '오늘 저녁 뭐 먹을지 5초 안에 결정해 줘.',
];

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

const validEffort = e => THINK_LEVELS.some(l => l.id === e);
const validPreset = p => TEMP_PRESETS.some(t => t.id === p);

// Thinking level and temperature belong to the chat. `settings` holds the last used pair, which new chats start from.
function chatPrefs(chat, settings) {
  return {
    effort: validEffort(chat?.effort) ? chat.effort : settings.effort,
    preset: validPreset(chat?.preset) ? chat.preset : (validPreset(settings.preset) ? settings.preset : TEMP_PRESETS[0].id),
  };
}

function makeChat(prefs, extra) {
  return { id: uid(), title: 'New chat', messages: [], updatedAt: Date.now(), effort: prefs.effort, preset: prefs.preset, ...extra };
}

function loadChats() {
  const settings = loadSettings();
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (Array.isArray(raw) && raw.length) {
      // chats saved before v28 have no settings of their own: use the level of their last reply
      return raw.map(c => {
        if (validEffort(c.effort) && validPreset(c.preset)) return c;
        const last = (c.messages || []).findLast(m => m.role === 'assistant' && validEffort(m.thinkEffort));
        return { ...c, ...chatPrefs({ effort: c.effort || last?.thinkEffort, preset: c.preset }, settings) };
      });
    }
  } catch {}
  return [makeChat(chatPrefs(null, settings))];
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    const effort = THINK_LEVELS.some(l => l.id === saved.effort)
      ? saved.effort
      : (saved.thinking === false ? 'off' : 'high');
    return {
      thinking: effort !== 'off',
      effort,
      preset: 'balanced',
      systemPrompt: '',
      ...saved,
      thinking: effort !== 'off',
      effort,
    };
  } catch {
    return { thinking: true, effort: 'high', preset: 'balanced', systemPrompt: '' };
  }
}

function ContextRing({ used, limit }) {
  const max = limit > 0 ? limit : 102400;
  const ratio = Math.max(0, Math.min(1, used / max));
  const pct = ratio * 100;
  const r = 9;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - ratio);
  const state = pct >= 85 ? 'crit' : pct >= 60 ? 'warn' : 'ok';
  const pctText = pct >= 10 ? `${Math.round(pct)}%` : pct > 0 ? `${pct.toFixed(1)}%` : '0%';
  const tip = `Context window: ${Math.round(used).toLocaleString()} / ${max.toLocaleString()} tokens (${pct.toFixed(1)}%)`;

  return html`
    <div class="ctx-ring ${state}" title=${tip} aria-label=${tip}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <circle class="ctx-track" cx="12" cy="12" r=${r} />
        ${ratio > 0 && html`
          <circle
            class="ctx-fill"
            cx="12"
            cy="12"
            r=${r}
            stroke-dasharray=${circ.toFixed(2)}
            stroke-dashoffset=${dashOffset.toFixed(2)}
            transform="rotate(-90 12 12)"
          />
        `}
      </svg>
      <span class="ctx-pct">${pctText}</span>
    </div>
  `;
}

// Parse fallback inline <think>...</think> tags if reasoning_content isn't separated.
function splitThink(raw) {
  const s = raw.indexOf('<think>');
  if (s === -1) return { think: '', text: raw, inThink: false };
  const e = raw.indexOf('</think>', s + 7);
  if (e === -1) return { think: raw.slice(s + 7), text: raw.slice(0, s), inThink: true };
  return {
    think: raw.slice(s + 7, e),
    text: (raw.slice(0, s) + raw.slice(e + 8)).replace(/^\n+/, ''),
    inThink: false,
  };
}

const THINK_STREAM_WINDOW = 4200;

function ThinkingBlock({ text, streaming, durationMs }) {
  const [open, setOpen] = useState(streaming);
  const manualRef = useRef(false);
  const bodyRef = useRef(null);

  useEffect(() => {
    if (manualRef.current) return;
    setOpen(streaming);
  }, [streaming]);

  let displayText = text;
  let hiddenChars = 0;
  if (streaming && text && text.length > THINK_STREAM_WINDOW + 400) {
    let cut = text.length - THINK_STREAM_WINDOW;
    const nl = text.indexOf('\n', cut);
    if (nl !== -1 && nl - cut < 240) cut = nl + 1;
    hiddenChars = cut;
    displayText = text.slice(cut);
  }

  useEffect(() => {
    if (!open || !streaming || !bodyRef.current) return;
    const raf = requestAnimationFrame(() => {
      if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [displayText, open, streaming]);

  const toggle = () => {
    manualRef.current = true;
    setOpen(o => !o);
  };

  const label = streaming
    ? `Thinking… (${((durationMs || 0) / 1000).toFixed(1)}s)`
    : `Thought${durationMs ? ` for ${(durationMs / 1000).toFixed(1)}s` : ''}`;

  return html`
    <div class="think-box ${streaming ? 'active' : ''} ${open ? 'open' : ''}">
      <button type="button" class="think-head" onClick=${toggle} aria-expanded=${open}>
        ${streaming ? html`<i class="think-pulse"></i>` : html`
          <svg class="think-chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        `}
        <span>${label}</span>
      </button>
      ${open && html`
        <div class="think-body" ref=${bodyRef}>
          ${hiddenChars > 0 && html`<div class="think-trunc">… ${(hiddenChars / 1000).toFixed(1)}K earlier chars hidden while streaming (expand after completion to view all) …</div>`}
          ${displayText}${streaming && html`<i class="caret"></i>`}
        </div>
      `}
    </div>
  `;
}

function GearMeter({ gear, avgGear }) {
  const g = Math.max(1, Math.min(7, Math.round(gear || 1)));
  const lvl = g >= 5 ? 'hi' : g >= 3 ? 'mid' : 'lo';
  const tip = `Live speculative gear G${g} (${g} draft${g > 1 ? 's' : ''} → ${g + 1} tok/step${avgGear ? ` · avg G${avgGear.toFixed(1)}` : ''})`;
  return html`
    <span class="gear-meter ${lvl}" title=${tip} aria-label=${tip}>
      <span class="gear-bars" aria-hidden="true">
        ${[1, 2, 3, 4, 5, 6, 7].map(n => html`<i class="gb b${n} ${n <= g ? 'on' : ''}"></i>`)}
      </span>
      <b class="gear-lbl">G${g}</b>
    </span>
  `;
}

const CHART_METRICS = [
  { key: 'tps',   label: 'tok/s',    idx: 2, color: 'var(--acc)',     fmt: v => `${v.toFixed(1)} tok/s`, short: v => v.toFixed(0), avgKey: 'tps' },
  { key: 'steps', label: 'st/s',     idx: 3, color: 'var(--hl-type)', fmt: v => `${v.toFixed(1)} st/s`,  short: v => v.toFixed(0), avgKey: 'stepsPerSec' },
  { key: 'spec',  label: 'spec %',   idx: 4, color: 'var(--acc2)',    fmt: v => `${v.toFixed(0)}%`,      short: v => `${v.toFixed(0)}%`, domain: [0, 100], avgFn: s => (s?.draftN > 0 ? (100 * s.draftAcc) / s.draftN : null) },
  { key: 'gear',  label: 'gear',     idx: 6, color: 'var(--warn)',    fmt: v => `G${v.toFixed(1)}`,      short: v => `G${v.toFixed(0)}`, domain: [1, 7], ticks: [1, 2, 3, 4, 5, 6, 7], avgKey: 'avgGear' },
  { key: 'tst',   label: 'tok/step', idx: 5, color: 'var(--hl-kw)',   fmt: v => `${v.toFixed(2)} t/st`,  short: v => v.toFixed(1), avgKey: 'tokPerStep' },
];

function D3MetricPlot({ series, metric, xMode, stats, height, hoverIdx, onHover }) {
  const hostRef = useRef(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.floor(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  useEffect(() => {
    const el = hostRef.current;
    const d3 = window.d3;
    if (!el || !d3 || !series?.length || width < 60) return;

    const m = { top: 14, right: 14, bottom: 22, left: 40 };
    const iw = Math.max(40, width - m.left - m.right);
    const ih = Math.max(40, height - m.top - m.bottom);
    const xIdx = xMode === 'tok' ? 1 : 0;
    const yIdx = metric.idx;

    const xExtent = d3.extent(series, d => d[xIdx]);
    const xMin = xExtent[0] ?? 0;
    const xMax = xExtent[1] > xMin ? xExtent[1] : xMin + 1;

    let yDomain;
    if (metric.domain) {
      yDomain = metric.domain;
    } else {
      const yMax = d3.max(series, d => d[yIdx]) || 1;
      yDomain = [0, Math.max(1, yMax * 1.14)];
    }

    const xScale = d3.scaleLinear().domain([xMin, xMax]).range([0, iw]);
    const yScale = d3.scaleLinear().domain(yDomain).range([ih, 0]);
    if (!metric.domain) yScale.nice(4);

    const root = d3.select(el);
    root.selectAll('*').remove();

    const gradId = `fcg-${metric.key}-${Math.random().toString(36).slice(2, 8)}`;
    const svg = root.append('svg')
      .attr('width', width)
      .attr('height', height)
      .attr('class', 'd3-svg')
      .attr('role', 'img')
      .attr('aria-label', `${metric.label} over turn`);

    const defs = svg.append('defs');
    const grad = defs.append('linearGradient')
      .attr('id', gradId)
      .attr('x1', '0%').attr('y1', '0%')
      .attr('x2', '0%').attr('y2', '100%');
    grad.append('stop').attr('offset', '0%').style('stop-color', metric.color).attr('stop-opacity', 0.28);
    grad.append('stop').attr('offset', '100%').style('stop-color', metric.color).attr('stop-opacity', 0.02);

    const g = svg.append('g').attr('transform', `translate(${m.left},${m.top})`);

    // Subtle shaded Think phase regions when turn includes both thinking and writing
    const hasThink = series.some(d => d[7] === 1);
    const hasWrite = series.some(d => d[7] === 0);
    if (hasThink) {
      const spans = [];
      let start = null;
      for (let i = 0; i < series.length; i++) {
        if (series[i][7] === 1 && start == null) start = series[i][xIdx];
        if (series[i][7] === 0 && start != null) {
          spans.push([start, series[i][xIdx]]);
          start = null;
        }
      }
      if (start != null) spans.push([start, series[series.length - 1][xIdx]]);
      for (const [s0, s1] of spans) {
        const rx = xScale(s0);
        const rw = Math.max(2, xScale(s1) - rx);
        g.append('rect')
          .attr('class', 'd3-think-band')
          .attr('x', rx)
          .attr('y', 0)
          .attr('width', rw)
          .attr('height', ih);
        if (hasWrite && rw >= 34) {
          g.append('text')
            .attr('class', 'd3-phase-lbl')
            .attr('x', rx + 4)
            .attr('y', 10)
            .text('THINK');
        }
      }
    }

    // Horizontal gridlines
    const yTicks = metric.ticks || yScale.ticks(height >= 140 ? 4 : 3);
    g.append('g')
      .attr('class', 'd3-grid')
      .selectAll('line')
      .data(yTicks)
      .join('line')
      .attr('x1', 0)
      .attr('x2', iw)
      .attr('y1', d => yScale(d))
      .attr('y2', d => yScale(d));

    // Area + Line
    const areaGen = d3.area()
      .x(d => xScale(d[xIdx]))
      .y0(ih)
      .y1(d => yScale(d[yIdx]))
      .curve(d3.curveMonotoneX);

    const lineGen = d3.line()
      .x(d => xScale(d[xIdx]))
      .y(d => yScale(d[yIdx]))
      .curve(d3.curveMonotoneX);

    g.append('path')
      .datum(series)
      .attr('fill', `url(#${gradId})`)
      .attr('d', areaGen);

    g.append('path')
      .datum(series)
      .attr('fill', 'none')
      .attr('stroke', metric.color)
      .attr('stroke-width', 1.85)
      .attr('stroke-linejoin', 'round')
      .attr('stroke-linecap', 'round')
      .attr('d', lineGen);

    // Dashed turn-average reference line
    const avgVal = metric.avgFn ? metric.avgFn(stats) : (metric.avgKey ? stats?.[metric.avgKey] : null);
    if (avgVal != null && Number.isFinite(avgVal) && avgVal >= yScale.domain()[0] && avgVal <= yScale.domain()[1]) {
      const ay = yScale(avgVal);
      g.append('line')
        .attr('class', 'd3-avg-line')
        .attr('x1', 0)
        .attr('x2', iw)
        .attr('y1', ay)
        .attr('y2', ay)
        .attr('stroke', metric.color);
      g.append('text')
        .attr('class', 'd3-avg-lbl')
        .attr('x', iw - 2)
        .attr('y', ay > 13 ? ay - 3 : ay + 10)
        .attr('text-anchor', 'end')
        .attr('fill', metric.color)
        .text(`avg ${metric.fmt(avgVal)}`);
    }

    // Axes
    const xAxis = d3.axisBottom(xScale)
      .ticks(Math.max(3, Math.min(7, Math.floor(iw / 72))))
      .tickSizeOuter(0)
      .tickFormat(v => xMode === 'tok' ? `${Math.round(v)}t` : `${v >= 10 ? v.toFixed(0) : v.toFixed(1)}s`);
    const yAxis = d3.axisLeft(yScale)
      .tickValues(yTicks)
      .tickSizeOuter(0)
      .tickFormat(metric.short);

    g.append('g')
      .attr('class', 'd3-axis')
      .attr('transform', `translate(0,${ih})`)
      .call(xAxis);

    g.append('g')
      .attr('class', 'd3-axis')
      .call(yAxis);

    // Synchronized crosshair + dot
    const crossLine = g.append('line')
      .attr('class', 'd3-cross')
      .attr('y1', 0)
      .attr('y2', ih)
      .style('display', 'none');

    const crossDot = g.append('circle')
      .attr('class', 'd3-dot')
      .attr('r', 3.5)
      .attr('fill', metric.color)
      .style('display', 'none');

    // Store updater on element so hoverIdx updates don't rebuild the SVG
    el._updateCrosshair = idx => {
      if (idx == null || idx < 0 || idx >= series.length) {
        crossLine.style('display', 'none');
        crossDot.style('display', 'none');
        return;
      }
      const pt = series[idx];
      const cx = xScale(pt[xIdx]);
      const cy = yScale(pt[yIdx]);
      crossLine.attr('x1', cx).attr('x2', cx).style('display', null);
      crossDot.attr('cx', cx).attr('cy', cy).style('display', null);
    };
    el._updateCrosshair(hoverIdx);

    // Interactive pointer hover / touch scrub
    const bisect = d3.bisector(d => d[xIdx]).center;
    const handlePointer = event => {
      const [px] = d3.pointer(event, g.node());
      const xVal = xScale.invert(Math.max(0, Math.min(iw, px)));
      const idx = Math.max(0, Math.min(series.length - 1, bisect(series, xVal)));
      onHover(idx);
    };

    g.append('rect')
      .attr('class', 'd3-overlay')
      .attr('width', iw)
      .attr('height', ih)
      .on('pointermove', handlePointer)
      .on('pointerdown', handlePointer)
      .on('pointerleave', () => onHover(null));
  }, [series, metric.key, xMode, width, height, stats]);

  useEffect(() => {
    const el = hostRef.current;
    if (el && el._updateCrosshair) el._updateCrosshair(hoverIdx);
  }, [hoverIdx]);

  return html`<div class="d3-plot-host" ref=${hostRef} style=${{ minHeight: `${height}px` }}></div>`;
}

function TurnCharts({ stats, activeMetric, onSelectMetric, onClose }) {
  const [xMode, setXMode] = useState('time');
  const [hoverIdx, setHoverIdx] = useState(null);
  const panelRef = useRef(null);
  const series = stats?.series;
  const isAll = activeMetric === 'all';

  useEffect(() => {
    if (!series || series.length < 3) return;
    let r1 = 0, r2 = 0;
    r1 = requestAnimationFrame(() => {
      r2 = requestAnimationFrame(() => {
        panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    });
    return () => { cancelAnimationFrame(r1); cancelAnimationFrame(r2); };
  }, [isAll]);

  if (!series || series.length < 3) return null;

  const visibleMetrics = isAll
    ? CHART_METRICS.slice(0, 4) // tok/s, st/s, spec %, gear
    : [CHART_METRICS.find(m => m.key === activeMetric) || CHART_METRICS[0]];

  const pt = hoverIdx != null ? series[hoverIdx] : null;
  const singleM = !isAll ? visibleMetrics[0] : null;
  const singleVals = singleM ? series.map(d => d[singleM.idx]) : null;
  const sMin = singleVals ? Math.min(...singleVals) : 0;
  const sMax = singleVals ? Math.max(...singleVals) : 0;
  const sAvg = singleM ? (singleM.avgFn ? singleM.avgFn(stats) : stats?.[singleM.avgKey]) : null;

  return html`
    <div class="charts-panel" ref=${panelRef}>
      <div class="charts-head">
        <div class="charts-tabs" role="tablist" aria-label="Telemetry metric">
          <button type="button" class="ctab ${isAll ? 'on' : ''}" onClick=${() => onSelectMetric('all')}>All</button>
          ${CHART_METRICS.map(m => html`
            <button
              type="button"
              class="ctab ${activeMetric === m.key ? 'on' : ''}"
              style=${activeMetric === m.key ? { '--ctab-c': m.color } : undefined}
              onClick=${() => onSelectMetric(m.key)}
            >
              ${m.label}
            </button>
          `)}
        </div>
        <div class="charts-ctrls">
          <button
            type="button"
            class="ctab-mini"
            title="Toggle X-axis between elapsed seconds and token index"
            onClick=${() => setXMode(x => (x === 'time' ? 'tok' : 'time'))}
          >
            x: ${xMode === 'time' ? 'time' : 'tokens'}
          </button>
          <button type="button" class="ctab-close" title="Close charts" aria-label="Close charts" onClick=${onClose}>×</button>
        </div>
      </div>

      <div class="charts-readout">
        ${pt ? html`
          <span class="cr-pos"><b>${pt[0].toFixed(1)}s</b> · ${pt[1]} tok${pt[7] === 1 ? html` <em class="cr-think">Think</em>` : html` <em class="cr-write">Write</em>`}</span>
          <span style="color:var(--acc)"><b>${pt[2].toFixed(1)}</b> tok/s</span>
          <span style="color:var(--hl-type)"><b>${pt[3].toFixed(1)}</b> st/s</span>
          <span style="color:var(--acc2)"><b>${pt[4].toFixed(0)}%</b> spec</span>
          <span style="color:var(--warn)"><b>G${pt[6].toFixed(1)}</b></span>
          <span style="color:var(--hl-kw)"><b>${pt[5].toFixed(2)}</b> t/st</span>
        ` : singleM ? html`
          <span>min <b>${singleM.fmt(sMin)}</b></span>
          ${sAvg != null && html`<span>· avg <b>${singleM.fmt(sAvg)}</b></span>`}
          <span>· max <b>${singleM.fmt(sMax)}</b></span>
          <span class="cr-hint">· hover or drag to inspect</span>
        ` : html`
          <span class="cr-hint">Synchronized turn telemetry (${series.length} samples · hover or drag any chart)</span>
        `}
      </div>

      <div class="charts-grid ${isAll ? 'multi' : 'single'}">
        ${visibleMetrics.map(m => html`
          <div class="chart-card" key=${m.key}>
            ${isAll && html`
              <div class="chart-card-head">
                <button type="button" class="chart-card-title" onClick=${() => onSelectMetric(m.key)} title=${`Expand ${m.label}`}>
                  <i class="cc-dot" style=${{ background: m.color }}></i>
                  <span>${m.label}</span>
                </button>
                <span class="chart-card-val" style=${{ color: m.color }}>
                  ${pt ? m.fmt(pt[m.idx]) : (() => {
                    const av = m.avgFn ? m.avgFn(stats) : stats?.[m.avgKey];
                    return av != null ? `avg ${m.fmt(av)}` : '';
                  })()}
                </span>
              </div>
            `}
            <${D3MetricPlot}
              series=${series}
              metric=${m}
              xMode=${xMode}
              stats=${stats}
              height=${isAll ? 108 : 172}
              hoverIdx=${hoverIdx}
              onHover=${setHoverIdx}
            />
          </div>
        `)}
      </div>
    </div>
  `;
}

function MetricsBar({ stats, streaming, msgContent, skippedThinking, thinkEffort, isLast, onRegenerate }) {
  const [copied, setCopied] = useState(false);
  const [chartMetric, setChartMetric] = useState(null);

  const onCopyMsg = () => {
    navigator.clipboard.writeText(msgContent || '').then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1100);
    }).catch(() => {});
  };

  const hasSpec = stats && stats.draftN > 0;
  const specPct = hasSpec ? (100 * stats.draftAcc / stats.draftN) : null;
  const specClass = specPct == null ? '' : specPct >= 60 ? 'good' : specPct >= 40 ? 'mid' : 'low';
  const stepClass = !stats?.stepsPerSec ? '' : stats.stepsPerSec >= 50 ? 'good' : stats.stepsPerSec >= 35 ? 'mid' : 'low';
  const hasCharts = !streaming && Array.isArray(stats?.series) && stats.series.length >= 3;

  const toggleChart = key => {
    if (!hasCharts) return;
    setChartMetric(cur => (cur === key ? null : key));
  };

  return html`
    <div class="msg-meta-wrap">
      <div class="msg-meta ${streaming ? 'live' : ''}">
        ${stats && html`
          <div class="metrics-pills">
            ${stats.tps > 0 && html`
              <span
                class="mpill tps ${hasCharts ? 'clickable' : ''} ${chartMetric === 'tps' ? 'active' : ''}"
                onClick=${() => toggleChart('tps')}
                title=${hasCharts ? 'Click to expand tok/s D3 chart' : 'Decode speed & ms/token'}
              >
                <b>${stats.tps.toFixed(1)}</b> tok/s${stats.msPerTok ? ` (${stats.msPerTok.toFixed(1)}ms)` : ''}
              </span>
            `}
            ${stats.stepsPerSec > 0 && html`
              <span
                class="mpill steps ${stepClass} ${hasCharts ? 'clickable' : ''} ${chartMetric === 'steps' ? 'active' : ''}"
                onClick=${() => toggleChart('steps')}
                title=${hasCharts ? 'Click to expand steps/s D3 chart' : 'Target model forward passes per second & ms/step'}
              >
                <b>${stats.stepsPerSec.toFixed(1)}</b> st/s${stats.msPerStep ? ` (${stats.msPerStep.toFixed(1)}ms)` : ''}
              </span>
            `}
            ${hasSpec && html`
              <span
                class="mpill spec ${specClass} ${hasCharts ? 'clickable' : ''} ${chartMetric === 'spec' ? 'active' : ''}"
                onClick=${() => toggleChart('spec')}
                title=${hasCharts ? 'Click to expand spec % D3 chart' : 'MTP speculation acceptance (accepted / drafted · tokens per target step)'}
              >
                spec <b>${specPct.toFixed(0)}%</b> ${stats.draftAcc}/${stats.draftN}${stats.tokPerStep ? ` · ${stats.tokPerStep.toFixed(2)} t/st` : ''}
              </span>
            `}
            ${stats.avgGear > 0 && html`
              <span
                class="mpill gear ${stats.avgGear >= 4.0 ? 'hi' : stats.avgGear >= 2.3 ? 'mid' : ''} ${hasCharts ? 'clickable' : ''} ${chartMetric === 'gear' ? 'active' : ''}"
                onClick=${() => toggleChart('gear')}
                title=${(hasCharts ? 'Click to expand gear D3 chart · ' : '') + (stats.gearHist
                  ? `Average draft gear G${stats.avgGear.toFixed(2)} (${stats.gearHist.map((c, idx) => `G${idx + 1}:${c}`).join(' · ')} steps)`
                  : `Average draft gear G${stats.avgGear.toFixed(2)}`)}
              >
                gear <b>G${stats.avgGear.toFixed(1)}</b>
              </span>
            `}
            ${hasCharts && html`
              <button
                type="button"
                class="mpill chart-toggle ${chartMetric ? 'active' : ''}"
                onClick=${() => setChartMetric(cur => (cur ? null : 'all'))}
                title=${chartMetric ? 'Close telemetry charts' : 'Expand all synchronized D3 telemetry charts for this turn'}
                aria-expanded=${Boolean(chartMetric)}
              >
                <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="1.5 11.5 5.5 7.5 8.5 9.5 14.5 3.5" />
                </svg>
                <span>charts</span>
              </button>
            `}
            ${stats.ttft != null && html`
              <span class="mpill" title="Time to first token">ttft ${Math.round(stats.ttft)}ms</span>
            `}
            ${(stats.promptN > 0 || stats.cacheN > 0) && html`
              <span class="mpill" title="Prompt prefill speed · new / cached prompt tokens">
                pp ${stats.promptTps ? Math.round(stats.promptTps) + ' t/s ' : ''}(${stats.promptN}${stats.cacheN ? `+${stats.cacheN}c` : ''})
              </span>
            `}
            ${stats.tokens > 0 && html`
              <span class="mpill">${stats.tokens} tok</span>
            `}
            ${skippedThinking && html`
              <span class="mpill warn" title=${`Thinking (${thinkEffort || 'high'}) was requested, but the model emitted empty reasoning and went straight to the answer`}>no think</span>
            `}
          </div>
        `}
        <div class="meta-actions">
          ${!streaming && msgContent && html`
            <button type="button" class="meta-btn" onClick=${onCopyMsg}>
              ${copied ? 'copied' : 'copy'}
            </button>
          `}
          ${!streaming && isLast && html`
            <button type="button" class="meta-btn" onClick=${onRegenerate}>retry</button>
          `}
        </div>
      </div>
      ${hasCharts && chartMetric && html`
        <${TurnCharts}
          stats=${stats}
          activeMetric=${chartMetric}
          onSelectMetric=${setChartMetric}
          onClose=${() => setChartMetric(null)}
        />
      `}
    </div>
  `;
}

function MdBlock({ htmlStr }) {
  return useMemo(
    () => html`<div class="md-blk" dangerouslySetInnerHTML=${{ __html: htmlStr }} />`,
    [htmlStr]
  );
}

function MessageItem({ msg, isLast, streaming, onRegenerate }) {
  const blocks = useMemo(() => renderMarkdownBlocks(msg.content || ''), [msg.content]);

  return useMemo(() => {
    const onBodyClick = e => {
      const btn = e.target.closest('[data-copy]');
      if (!btn) return;
      const code = btn.closest('.code-wrap')?.querySelector('pre code')?.textContent || '';
      navigator.clipboard.writeText(code).then(() => {
        btn.textContent = 'copied';
        setTimeout(() => { btn.textContent = 'copy'; }, 1100);
      }).catch(() => {});
    };

    if (msg.role === 'user') {
      return html`
        <div class="msg user settled">
          <div class="bubble">${msg.content}</div>
        </div>
      `;
    }

    const thinkingActive = streaming && msg.thinking && !msg.content;
    const stats = msg.stats;

    return html`
      <div class="msg assistant ${streaming ? '' : 'settled'}">
        <div class="bubble">
          ${msg.thinking && html`
            <${ThinkingBlock}
              text=${msg.thinking}
              streaming=${thinkingActive}
              durationMs=${msg.thinkMs}
            />
          `}
          ${msg.error
            ? html`<div class="err-banner">${msg.error}</div>`
            : html`
              <div class="md" onClick=${onBodyClick}>
                ${blocks.map((b, idx) => html`<${MdBlock} key=${idx} htmlStr=${b} />`)}
              </div>
              ${streaming && !thinkingActive && html`<i class="caret"></i>`}
            `
          }
        </div>
        ${!streaming && html`
          <${MetricsBar}
            stats=${stats}
            streaming=${false}
            msgContent=${msg.content}
            skippedThinking=${Boolean(msg.thinkRequested && !msg.thinking && msg.content && !msg.error)}
            thinkEffort=${msg.thinkEffort}
            isLast=${isLast}
            onRegenerate=${onRegenerate}
          />
        `}
      </div>
    `;
  }, [msg, blocks, isLast, streaming]);
}

function App() {
  const [chats, setChats] = useState(loadChats);
  const [activeId, setActiveId] = useState(() => loadChats()[0].id);
  const [tempChat, setTempChat] = useState(null); // ephemeral chat, never saved to localStorage
  const [settings, setSettings] = useState(loadSettings);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [health, setHealth] = useState({ ok: false, model: 'connecting…', n_ctx: 0 });
  const [hw, setHw] = useState(null);
  const [showJump, setShowJump] = useState(false);
  const [kbdOpen, setKbdOpen] = useState(false);

  const acRef = useRef(null);
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const stickBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const scrollRafRef = useRef(0);
  const touchStartRef = useRef(null);
  const vvhRef = useRef(window.innerHeight || 0);
  const chatsRef = useRef(chats);
  chatsRef.current = chats;

  const isTemp = tempChat != null;
  const activeChat = tempChat || chats.find(c => c.id === activeId) || chats[0];
  const prefs = chatPrefs(activeChat, settings);

  // Persist non-temporary chats ONLY when idle (never run synchronous JSON.stringify + localStorage during 30fps streaming!)
  useEffect(() => {
    const saveNow = list => {
      const clean = list.filter(c => !c.temp).slice(0, 40);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
      } catch {
        // QuotaExceededError fallback on huge histories: keep latest 15 chats and trim old thinking blobs
        try {
          const slim = clean.slice(0, 15).map((c, ci) => ci < 2 ? c : ({
            ...c,
            messages: c.messages.map(m => m.thinking && m.thinking.length > 4000 ? { ...m, thinking: m.thinking.slice(0, 4000) + '\n…(trimmed)' } : m),
          }));
          localStorage.setItem(STORAGE_KEY, JSON.stringify(slim));
        } catch {}
      }
    };
    if (streaming) return;
    const t = setTimeout(() => saveNow(chatsRef.current), 180);
    return () => clearTimeout(t);
  }, [chats, streaming]);

  useEffect(() => {
    const onHide = () => {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(chatsRef.current.filter(c => !c.temp).slice(0, 40))); } catch {}
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);
  useEffect(() => {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
  }, [settings]);

  // Poll health once at load and every 30s
  useEffect(() => {
    let alive = true;
    const poll = () => {
      fetch('/api/health')
        .then(r => r.json())
        .then(d => {
          if (!alive) return;
          setHealth(d);
          if (d?.ui_version && d.ui_version !== UI_VERSION && !acRef.current) {
            const rk = `framechat.reloaded.v${d.ui_version}`;
            if (!sessionStorage.getItem(rk)) {
              sessionStorage.setItem(rk, '1');
              location.reload();
            }
          }
        })
        .catch(() => { if (alive) setHealth({ ok: false, model: 'offline', n_ctx: 0 }); });
    };
    poll();
    const id = setInterval(poll, 30000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // Poll hardware telemetry (500ms while streaming, 2.5s idle, paused when hidden)
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const interval = streaming ? 500 : 2500;
    const poll = () => {
      if (!alive) return;
      if (document.hidden) {
        timer = setTimeout(poll, 2500);
        return;
      }
      fetch('/api/telemetry')
        .then(r => r.json())
        .then(d => { if (alive) setHw(d && d.ok ? d : null); })
        .catch(() => { if (alive) setHw(null); })
        .finally(() => { if (alive) timer = setTimeout(poll, interval); });
    };
    poll();
    const onVis = () => { if (!document.hidden) { clearTimeout(timer); poll(); } };
    document.addEventListener('visibilitychange', onVis);
    return () => { alive = false; clearTimeout(timer); document.removeEventListener('visibilitychange', onVis); };
  }, [streaming]);

  // Track iOS Safari / mobile visualViewport so the layout shrinks cleanly above the on-screen keyboard
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    let raf = 0;
    const syncViewport = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const h = vv ? vv.height : window.innerHeight;
        const top = vv ? Math.max(0, vv.offsetTop) : 0;
        vvhRef.current = h;
        root.style.setProperty('--vvh', `${Math.round(h)}px`);
        root.style.setProperty('--vv-top', `${Math.round(top)}px`);
        // Keyboard is open when visualViewport shrinks substantially below layout innerHeight
        const isKbd = Boolean(vv && (window.innerHeight - vv.height) > 110);
        setKbdOpen(prev => {
          if (prev !== isKbd) root.classList.toggle('kbd-open', isKbd);
          return isKbd;
        });
        if (isKbd && window.scrollY !== 0) {
          window.scrollTo(0, 0);
        }
        if (stickBottomRef.current && listRef.current) {
          const el = listRef.current;
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
          lastScrollTopRef.current = el.scrollTop;
          lastScrollHeightRef.current = el.scrollHeight;
        }
      });
    };
    syncViewport();
    if (vv) {
      vv.addEventListener('resize', syncViewport);
      vv.addEventListener('scroll', syncViewport);
    }
    window.addEventListener('resize', syncViewport);
    return () => {
      cancelAnimationFrame(raf);
      if (vv) {
        vv.removeEventListener('resize', syncViewport);
        vv.removeEventListener('scroll', syncViewport);
      }
      window.removeEventListener('resize', syncViewport);
      root.classList.remove('kbd-open');
    };
  }, []);

  // Auto-resize composer textarea without losing scroll position / cursor on iOS
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const maxH = kbdOpen
      ? Math.max(84, Math.min(132, Math.floor((vvhRef.current || 320) * 0.34)))
      : 180;
    const prevScroll = el.scrollTop;
    const prevH = el.style.height;
    el.style.height = '0px';
    const nextH = `${Math.max(26, Math.min(maxH, el.scrollHeight))}px`;
    el.style.height = nextH;
    if (prevH !== nextH || prevScroll > 0) {
      el.scrollTop = prevScroll;
    }
  }, [input, kbdOpen]);

  const pinToBottom = () => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
  };

  // Reset sticky tracking when switching chats
  useEffect(() => {
    stickBottomRef.current = true;
    setShowJump(false);
    lastScrollTopRef.current = 0;
    lastScrollHeightRef.current = 0;
    pinToBottom();
  }, [activeId, isTemp]);

  // Keep scrolled to bottom while streaming unless user scrolled up (coalesced in rAF to avoid forced sync layout)
  useEffect(() => {
    if (!stickBottomRef.current) return;
    cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(pinToBottom);
  }, [activeChat?.messages, streaming]);

  const onMessagesWheel = e => {
    const el = listRef.current;
    if (!el || e.deltaY >= -2 || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
    if (el.scrollHeight > el.clientHeight + 8) {
      stickBottomRef.current = false;
      setShowJump(true);
    }
  };

  const onMessagesTouchStart = e => {
    const t = e.touches?.[0];
    touchStartRef.current = t ? { x: t.clientX, y: t.clientY } : null;
  };

  const onMessagesTouchMove = e => {
    const el = listRef.current;
    const start = touchStartRef.current;
    const t = e.touches?.[0];
    if (!el || !start || !t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    // Only vertical downward drag (scrolling up toward earlier messages); ignore horizontal code/math swipes
    if (dy > 8 && dy > Math.abs(dx) * 1.2 && el.scrollHeight > el.clientHeight + 8) {
      stickBottomRef.current = false;
      setShowJump(true);
    }
  };

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const curTop = el.scrollTop;
    const curH = el.scrollHeight;
    const gap = curH - curTop - el.clientHeight;
    const prevTop = lastScrollTopRef.current;
    const prevH = lastScrollHeightRef.current;
    lastScrollTopRef.current = curTop;
    lastScrollHeightRef.current = curH;

    if (gap < 48) {
      stickBottomRef.current = true;
      setShowJump(false);
      return;
    }
    // Only disengage auto-scroll on genuine upward scroll, never when
    // scrollHeight outpaces a queued programmatic scroll event or shrinks
    // (e.g., ThinkingBlock auto-collapsing).
    const shrunk = curH < prevH - 4;
    if (!shrunk && curTop < prevTop - 4) {
      stickBottomRef.current = false;
      setShowJump(true);
    } else if (!stickBottomRef.current) {
      setShowJump(true);
    }
  };

  const scrollToBottom = () => {
    const el = listRef.current;
    if (!el) return;
    stickBottomRef.current = true;
    setShowJump(false);
    if (streaming) {
      pinToBottom();
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  };

  const updateChat = (chatId, fn) => {
    setTempChat(prev => (prev && prev.id === chatId ? fn(prev) : prev));
    setChats(prev => prev.map(c => (c.id === chatId ? fn(c) : c)));
  };

  const newChat = () => {
    if (streaming && acRef.current) acRef.current.abort();
    setTempChat(null);
    const c = makeChat(prefs);
    setChats(prev => [c, ...prev]);
    setActiveId(c.id);
    setSidebarOpen(false);
    if (!IS_TOUCH) setTimeout(() => inputRef.current?.focus(), 50);
  };

  const toggleTempChat = () => {
    if (streaming && acRef.current) acRef.current.abort();
    if (tempChat) {
      setTempChat(null);
    } else {
      setTempChat(makeChat(prefs, { id: 'tmp-' + uid(), temp: true, title: 'Temporary chat' }));
      setSidebarOpen(false);
    }
    if (!IS_TOUCH) setTimeout(() => inputRef.current?.focus(), 50);
  };

  const clearTempChat = () => {
    if (streaming && acRef.current) acRef.current.abort();
    setTempChat(makeChat(prefs, { id: 'tmp-' + uid(), temp: true, title: 'Temporary chat' }));
    if (!IS_TOUCH) setTimeout(() => inputRef.current?.focus(), 50);
  };

  const deleteChat = (id, e) => {
    e.stopPropagation();
    if (id === activeId && streaming && acRef.current) acRef.current.abort();
    setChats(prev => {
      const next = prev.filter(c => c.id !== id);
      if (!next.length) {
        const fresh = makeChat(prefs);
        setActiveId(fresh.id);
        return [fresh];
      }
      if (id === activeId) setActiveId(next[0].id);
      return next;
    });
  };

  const stopStream = () => {
    if (acRef.current) acRef.current.abort();
  };

  const runCompletion = async (chatId, history, { effort, preset: presetId }) => {
    const ac = new AbortController();
    acRef.current = ac;
    setStreaming(true);
    stickBottomRef.current = true;

    const aId = uid();
    updateChat(chatId, c => ({
      ...c,
      updatedAt: Date.now(),
      messages: [...history, {
        id: aId,
        role: 'assistant',
        content: '',
        thinking: '',
        thinkMs: 0,
        thinkRequested: effort !== 'off',
        thinkEffort: effort,
        stats: null,
      }],
    }));

    const preset = TEMP_PRESETS.find(p => p.id === presetId) || TEMP_PRESETS[0];
    const apiMessages = [];
    if (settings.systemPrompt.trim()) {
      apiMessages.push({ role: 'system', content: settings.systemPrompt.trim() });
    }
    for (const m of history) {
      const msg = { role: m.role, content: m.content };
      // Preserve prior assistant reasoning so Qwen4's chat template (preserve_thinking=true)
      // does not inject empty <think></think> blocks that suppress thinking on Turn 2+
      // and invalidate the KV prompt prefix cache.
      if (m.role === 'assistant' && m.thinking) {
        msg.reasoning_content = m.thinking;
      }
      apiMessages.push(msg);
    }

    const t0 = performance.now();
    let firstTokAt = null;
    let thinkStart = null;
    let thinkMs = 0;
    let rawContent = '';
    let reasoning = '';
    let tokCount = 0;
    let serverTimings = null;
    let prevDraftN = 0;
    let prevMs = 0;
    let stepCount = 0;
    let curGear = 0;
    const gearHist = [0, 0, 0, 0, 0, 0, 0];
    const winSamples = [];
    const chartWin = [];
    const rawSeries = [];
    let lastSeriesMs = -1;

    const recordSeriesPoint = (ms, gt, st, dn, da, isThink, forcePt) => {
      if (ms <= 0 || gt <= 0) return;
      const last = chartWin[chartWin.length - 1];
      if (!last || ms > last.ms || gt > last.gt) {
        chartWin.push({ ms, gt, st, dn, da });
        while (chartWin.length > 2 && (ms - chartWin[1].ms) >= 600) {
          chartWin.shift();
        }
      }
      const minGap = ms < 1500 ? 100 : 250;
      if (!forcePt && lastSeriesMs >= 0 && (ms - lastSeriesMs) < minGap) return;
      if (forcePt && lastSeriesMs >= 0 && Math.abs(ms - lastSeriesMs) < 15) return;

      const base = chartWin[0];
      const dMs = base ? (ms - base.ms) : 0;
      const dTok = base ? (gt - base.gt) : 0;
      const dSteps = base ? (st - base.st) : 0;
      const dDraftN = base ? (dn - base.dn) : 0;
      const dDraftAcc = base ? (da - base.da) : 0;

      const useWin = dMs >= 120 && dTok >= 2;
      const effMs = useWin ? dMs : ms;
      const effTok = useWin ? dTok : gt;
      const effSteps = useWin ? dSteps : st;
      const effDraftN = useWin ? dDraftN : dn;
      const effDraftAcc = useWin ? dDraftAcc : da;
      if (effMs <= 0) return;

      const ptTps = +(effTok * 1000 / effMs).toFixed(1);
      const ptStps = effSteps > 0 ? +(effSteps * 1000 / effMs).toFixed(1) : 0;
      const ptSpec = effDraftN > 0 ? +(100 * effDraftAcc / effDraftN).toFixed(1) : (dn > 0 ? +(100 * da / dn).toFixed(1) : 0);
      const ptTst = effSteps > 0 ? +(effTok / effSteps).toFixed(2) : 0;
      const ptGear = effSteps > 0 && effDraftN > 0
        ? +Math.max(1, Math.min(7, effDraftN / effSteps)).toFixed(2)
        : (curGear || 1);

      rawSeries.push([+(ms / 1000).toFixed(2), gt + 1, ptTps, ptStps, ptSpec, ptTst, ptGear, isThink ? 1 : 0]);
      lastSeriesMs = ms;
    };

    const finalizeSeries = () => {
      if (serverTimings) {
        const ms = serverTimings.predicted_ms || 0;
        const pn = serverTimings.predicted_n || 0;
        const dn = serverTimings.draft_n || 0;
        const da = serverTimings.draft_n_accepted || 0;
        const gt = pn > 1 ? pn - 1 : 0;
        const st = stepCount > 0 ? stepCount : (gt > 0 ? (da > 0 ? Math.max(1, gt - da) : gt) : 0);
        recordSeriesPoint(ms, gt, st, dn, da, Boolean(reasoning && !rawContent), true);
      }
      if (rawSeries.length <= 180) return rawSeries.slice();
      const out = [];
      const maxPts = 180;
      const step = (rawSeries.length - 1) / (maxPts - 1);
      for (let i = 0; i < maxPts; i++) {
        out.push(rawSeries[Math.round(i * step)]);
      }
      return out;
    };

    const patchAssistant = (content, thinking, stats, error) => {
      updateChat(chatId, c => ({
        ...c,
        messages: c.messages.map(m =>
          m.id === aId ? { ...m, content, thinking, thinkMs, stats, error } : m
        ),
      }));
    };

    try {
      const chatTemplateKwargs = effort === 'off'
        ? { enable_thinking: false, preserve_thinking: true }
        : { enable_thinking: true, preserve_thinking: true, reasoning_effort: effort };
      const reqBody = {
        messages: apiMessages,
        stream: true,
        timings_per_token: true,
        cache_prompt: true,
        temperature: preset.temp,
        top_p: preset.top_p,
        top_k: preset.top_k,
        min_p: preset.min_p,
        presence_penalty: preset.presence_penalty,
        chat_template_kwargs: chatTemplateKwargs,
      };

      let lastPaint = 0;

      const flushUI = (force, isFinal = false) => {
        const now = performance.now();
        const minPaint = (rawContent.length + reasoning.length) > 12000 ? 50 : 32;
        if (!force && now - lastPaint < minPaint) return;
        lastPaint = now;
        let showThink = reasoning;
        let showText = rawContent;
        if (!reasoning && rawContent.includes('<think>')) {
          const sp = splitThink(rawContent);
          showThink = sp.think;
          showText = sp.text;
        }
        const elapsedSec = Math.max(0.05, (now - (firstTokAt || t0)) / 1000);
        const predN = serverTimings?.predicted_n || tokCount;
        const draftN = serverTimings?.draft_n || 0;
        const draftAcc = serverTimings?.draft_n_accepted || 0;
        const genTok = predN > 1 ? predN - 1 : 0;
        const steps = genTok > 0 ? (draftAcc > 0 ? Math.max(1, genTok - draftAcc) : genTok) : 0;
        const tps = serverTimings?.predicted_per_second || (tokCount > 1 ? (tokCount - 1) / elapsedSec : 0);
        const predMs = serverTimings?.predicted_ms || 0;
        const tokPerStep = draftN > 0 && steps > 0 ? genTok / steps : 0;
        const avgGear = draftN > 0 && steps > 0 ? draftN / steps : 0;
        const stepsPerSec = steps > 0
          ? (predMs >= 5 ? (steps * 1000) / predMs : (tps > 0 && tokPerStep > 0 ? tps / tokPerStep : steps / elapsedSec))
          : 0;
        let live = null;
        if (winSamples.length >= 2) {
          const first = winSamples[0];
          const last = winSamples[winSamples.length - 1];
          const dMs = last.ms - first.ms;
          const dTok = last.gt - first.gt;
          const dSteps = last.st - first.st;
          const dDraftN = last.dn - first.dn;
          const dDraftAcc = last.da - first.da;
          if (dMs >= 350 && dTok >= 4) {
            live = {
              tps: (dTok * 1000) / dMs,
              msPerTok: dMs / dTok,
              stepsPerSec: dSteps > 0 ? (dSteps * 1000) / dMs : 0,
              specPct: dDraftN > 0 ? Math.round((100 * dDraftAcc) / dDraftN) : null,
              tokPerStep: dDraftN > 0 && dSteps > 0 ? dTok / dSteps : 0,
            };
          }
        }
        const stats = {
          ttft: firstTokAt != null ? firstTokAt - t0 : null,
          tokens: predN,
          tps,
          msPerTok: serverTimings?.predicted_per_token_ms || (tps > 0 ? 1000 / tps : 0),
          steps,
          stepsPerSec,
          msPerStep: stepsPerSec > 0 ? 1000 / stepsPerSec : 0,
          draftN,
          draftAcc,
          tokPerStep,
          curGear,
          avgGear,
          gearHist: gearHist.slice(),
          live: isFinal ? null : live,
          series: isFinal ? finalizeSeries() : null,
          promptN: serverTimings?.prompt_n || 0,
          cacheN: serverTimings?.cache_n || 0,
          promptTps: serverTimings?.prompt_per_second || 0,
        };
        patchAssistant(showText, showThink, stats, null);
      };

      const processEvent = ev => {
        if (!ev) return;
        if (ev.error) throw new Error(ev.error.message || JSON.stringify(ev.error));
        if (ev.timings) {
          serverTimings = ev.timings;
          const dn = ev.timings.draft_n || 0;
          const da = ev.timings.draft_n_accepted || 0;
          const ms = ev.timings.predicted_ms || 0;
          const pn = ev.timings.predicted_n || 0;
          const gt = pn > 1 ? pn - 1 : 0;
          if (dn > prevDraftN) {
            const dk = dn - prevDraftN;
            prevDraftN = dn;
            stepCount++;
            if (dk >= 1 && dk <= 7) {
              curGear = dk;
              gearHist[dk - 1]++;
            }
          } else if (dn === 0 && ms > prevMs && gt > 0) {
            stepCount++;
          }
          if (ms > prevMs) prevMs = ms;
          const st = stepCount > 0 ? stepCount : (gt > 0 ? (da > 0 ? Math.max(1, gt - da) : gt) : 0);
          if (ms > 0 && gt > 0) {
            const last = winSamples[winSamples.length - 1];
            if (!last || ms > last.ms || gt > last.gt) {
              winSamples.push({ ms, gt, st, dn, da });
              while (winSamples.length > 2 && (ms - winSamples[1].ms) >= 1500) {
                winSamples.shift();
              }
            }
          }
        }
        const d = ev.choices?.[0]?.delta;
        if (d) {
          const now = performance.now();
          if (d.reasoning_content) {
            if (firstTokAt == null) firstTokAt = now;
            if (thinkStart == null) thinkStart = now;
            thinkMs = now - thinkStart;
            reasoning += d.reasoning_content;
            tokCount++;
          }
          if (d.content) {
            if (firstTokAt == null) firstTokAt = now;
            if (thinkStart != null && !rawContent) thinkMs = now - thinkStart;
            rawContent += d.content;
            tokCount++;
          }
        }
        if (ev.timings) {
          const dn = ev.timings.draft_n || 0;
          const da = ev.timings.draft_n_accepted || 0;
          const ms = ev.timings.predicted_ms || 0;
          const pn = ev.timings.predicted_n || 0;
          const gt = pn > 1 ? pn - 1 : 0;
          const st = stepCount > 0 ? stepCount : (gt > 0 ? (da > 0 ? Math.max(1, gt - da) : gt) : 0);
          const inThinkPhase = Boolean(reasoning && !rawContent) || (rawContent.includes('<think>') && !rawContent.includes('</think>'));
          recordSeriesPoint(ms, gt, st, dn, da, inThinkPhase, false);
        }
        if (!d) return;
        flushUI(false);
      };

      const runHTTP = async () => {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ac.signal,
          body: JSON.stringify(reqBody),
        });
        if (!res.ok || !res.body) {
          const errText = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}${errText ? ': ' + errText.slice(0, 160) : ''}`);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const processLine = line => {
          const s = line.trim();
          if (!s.startsWith('data:')) return;
          const payload = s.slice(5).trim();
          if (!payload || payload === '[DONE]') return;
          try { processEvent(JSON.parse(payload)); } catch (e) { if (e instanceof SyntaxError) return; throw e; }
        };
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            processLine(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
          }
        }
        if (buf.trim()) processLine(buf);
      };

      if (ws && ws.readyState === WebSocket.OPEN) {
        const sock = ws;
        const id = ++wsSeq;
        await new Promise((resolve, reject) => {
          let settled = false;
          const done = fn => { if (settled) return; settled = true; if (wsActive && wsActive.id === id) wsActive = null; fn(); };
          ac.signal.addEventListener('abort', () => {
            if (sock.readyState === WebSocket.OPEN) {
              try { sock.send(JSON.stringify({ id, cancel: true })); } catch {}
            }
            done(() => reject(new DOMException('Aborted', 'AbortError')));
          }, { once: true });
          wsActive = {
            id, sock,
            onMsg(m) {
              try {
                if (m.error) throw new Error(m.error);
                if (m.chunk) processEvent(m.chunk);
                if (m.done) done(resolve);
              } catch (e) {
                done(() => reject(e));
              }
            },
            onDrop() {
              if (ac.signal.aborted) { done(() => reject(new DOMException('Aborted', 'AbortError'))); return; }
              done(() => reject(new Error('WebSocket disconnected — generation aborted')));
            },
          };
          try {
            sock.send(JSON.stringify({ id, body: reqBody }));
          } catch {
            wsActive = null;
            done(() => runHTTP().then(resolve, reject));
          }
        });
      } else {
        openWS();
        await runHTTP();
      }
      flushUI(true, true);
    } catch (err) {
      if (err?.name !== 'AbortError') {
        patchAssistant(rawContent, reasoning, null, String(err.message || err));
      } else {
        // Keep whatever was already streamed cleanly on Stop, including charts
        flushUI(true, true);
      }
    } finally {
      acRef.current = null;
      setStreaming(false);
    }
  };

  const sendMessage = (textOverride) => {
    const text = (textOverride != null ? textOverride : input).trim();
    if (!text || streaming) return;
    if (textOverride == null) setInput('');
    const chatId = activeChat.id;
    const uMsg = { id: uid(), role: 'user', content: text };
    const nextHist = [...activeChat.messages, uMsg];
    const nextTitle = activeChat.messages.length === 0 ? text.slice(0, 42) : activeChat.title;
    updateChat(chatId, c => ({ ...c, title: nextTitle, messages: nextHist, updatedAt: Date.now() }));
    runCompletion(chatId, nextHist, prefs);
  };

  const regenerate = () => {
    if (streaming || !activeChat.messages.length) return;
    let hist = activeChat.messages.slice();
    if (hist[hist.length - 1].role === 'assistant') hist.pop();
    if (!hist.length) return;
    runCompletion(activeChat.id, hist, prefs);
  };
  // MessageItem is memoized on its message, so it keeps the first handler it gets: hand it a stable one that runs the latest
  const regenerateRef = useRef(null);
  regenerateRef.current = regenerate;
  const onRegenerate = useMemo(() => () => regenerateRef.current(), []);

  const onKeyDown = e => {
    if (IS_TOUCH) return; // mobile: Enter inserts newline, tap Send button to send
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      sendMessage();
    }
  };

  const setPrefs = next => {
    updateChat(activeChat.id, c => ({ ...c, ...next }));
    setSettings(s => ({ ...s, ...next, thinking: next.effort !== 'off' }));
  };

  const cyclePreset = () => {
    const idx = TEMP_PRESETS.findIndex(p => p.id === prefs.preset);
    setPrefs({ ...prefs, preset: TEMP_PRESETS[(idx + 1) % TEMP_PRESETS.length].id });
  };

  const cycleThink = () => {
    const idx = THINK_LEVELS.findIndex(l => l.id === prefs.effort);
    setPrefs({ ...prefs, effort: THINK_LEVELS[(idx + 1) % THINK_LEVELS.length].id });
  };

  const curPreset = TEMP_PRESETS.find(p => p.id === prefs.preset);
  const curThink = THINK_LEVELS.find(l => l.id === prefs.effort);
  const ctxLabel = health.n_ctx ? `${Math.round(health.n_ctx / 1024)}K` : '';

  // Compute exact context tokens used in the active chat from the latest assistant stats
  // (prompt_n + cache_n + predicted_n), with a character fallback for legacy saved chats.
  let ctxUsed = 0;
  for (let i = activeChat.messages.length - 1; i >= 0; i--) {
    const st = activeChat.messages[i]?.stats;
    if (st && (st.promptN || st.cacheN || st.tokens)) {
      ctxUsed = (st.promptN || 0) + (st.cacheN || 0) + (st.tokens || 0);
      break;
    }
  }
  if (ctxUsed === 0 && activeChat.messages.length > 0) {
    let chars = settings.systemPrompt.length;
    for (const m of activeChat.messages) {
      chars += (m.content?.length || 0) + (m.thinking?.length || 0);
    }
    ctxUsed = Math.round(chars / 3.8);
  }
  const ctxLimit = health.n_ctx || 102400;

  const lastMsg = activeChat.messages[activeChat.messages.length - 1];
  const liveStats = streaming && lastMsg?.role === 'assistant' ? lastMsg.stats : null;
  const livePhase = streaming && lastMsg?.role === 'assistant'
    ? (lastMsg.thinking && !lastMsg.content ? 'Thinking' : !lastMsg.content && !lastMsg.thinking ? 'Prefill' : 'Writing')
    : '';
  const liveCur = liveStats?.live || null;
  const hudTps = liveCur ? liveCur.tps : (liveStats?.tps || 0);
  const hudMsPerTok = liveCur ? liveCur.msPerTok : (liveStats?.msPerTok || 0);
  const hudStepsPerSec = liveCur ? liveCur.stepsPerSec : (liveStats?.stepsPerSec || 0);
  const liveSpecPct = liveCur && liveCur.specPct != null
    ? liveCur.specPct
    : (liveStats && liveStats.draftN > 0 ? Math.round(100 * liveStats.draftAcc / liveStats.draftN) : null);
  const hudTokPerStep = liveCur ? liveCur.tokPerStep : (liveStats?.tokPerStep || 0);

  const gpu = hw?.gpu || null;
  const cpu = hw?.cpu || null;
  const hwBadReasons = (gpu?.throttle || []).filter(t => t !== 'gpu_idle' && t !== 'display_clock' && t !== 'sw_power_cap');
  const hwThrottled = Boolean(gpu?.throttled) && hwBadReasons.length > 0;
  const hwPowerCap = Boolean(gpu?.power_capped || (gpu?.throttle || []).includes('sw_power_cap'));
  const hwVramWarn = Boolean(gpu && gpu.vram_used_mib >= 7650);
  const hwAllReasons = (gpu?.throttle || []).filter(t => t !== 'gpu_idle' && t !== 'display_clock');
  const hwTooltip = hw ? [
    gpu ? `GPU ${gpu.pstate} · SM ${gpu.sm_mhz} MHz · Mem ${gpu.mem_mhz} MHz · ${gpu.power_w}W${hwPowerCap ? ' (TDP cap)' : ''} · ${gpu.temp_c}°C · ${gpu.util_pct}% util · VRAM ${gpu.vram_used_mib}/${gpu.vram_total_mib} MiB${hwAllReasons.length ? ' · flags: ' + hwAllReasons.join(',') : ''}` : '',
    cpu ? `CPU ${cpu.avg_mhz} MHz (${cpu.min_mhz}-${cpu.max_mhz}) · ${cpu.temp_c}°C · ${cpu.gov}/${cpu.epp}${cpu.fans_rpm?.length ? ' · fans ' + cpu.fans_rpm.join('/') + ' RPM' : ''}` : '',
  ].filter(Boolean).join('\n') : '';
  const gpuShort = gpu ? `GPU ${gpu.pstate} ${(gpu.sm_mhz / 1000).toFixed(1)}G ${Math.round(gpu.power_w)}W${hwPowerCap ? '·PWR' : ''} ${gpu.temp_c}°C${hwThrottled ? ` THR[${hwBadReasons.join(',')}]` : ''}` : '';
  const cpuShort = cpu?.avg_mhz ? `CPU ${(cpu.avg_mhz / 1000).toFixed(1)}G` : '';
  const vramShort = gpu ? `${(gpu.vram_used_mib / 1024).toFixed(1)}G` : '';

  return html`
    <div class="layout">
      <div class="backdrop ${sidebarOpen ? 'open' : ''}" onClick=${() => setSidebarOpen(false)}></div>

      <aside class="sidebar ${sidebarOpen ? 'open' : ''}">
        <div class="sidebar-head">
          <div class="brand">frame<span>chat</span></div>
          <div class="head-btns">
            <button type="button" class="new-btn" onClick=${newChat}>+ New</button>
            <button type="button" class="temp-btn ${isTemp ? 'on' : ''}" title="Temporary chat (not saved)" onClick=${toggleTempChat}>◌</button>
          </div>
        </div>
        <div class="chat-list">
          ${chats.map(c => html`
            <div
              key=${c.id}
              class="chat-item ${!isTemp && c.id === activeChat.id ? 'active' : ''}"
              onClick=${() => { setTempChat(null); setActiveId(c.id); setSidebarOpen(false); }}
            >
              <span class="chat-title">${c.title}</span>
              <button type="button" class="chat-del" title="Delete chat" onClick=${e => deleteChat(c.id, e)}>×</button>
            </div>
          `)}
        </div>
        <div class="sidebar-foot">
          <span>Qwen4-35B-A3B v14</span>
          <span>${ctxLabel}</span>
        </div>
      </aside>

      <main class="main">
        <header class="topbar">
          <button type="button" class="icon-btn menu-btn" aria-label="Chats" onClick=${() => setSidebarOpen(o => !o)}>☰</button>
          <div class="status-pill" title=${health.model || ''}>
            <i class="dot ${health.ok ? 'ok' : 'err'}"></i>
            <span>${health.ok ? (health.model || 'Qwen4') : 'offline'}</span>
          </div>
          ${gpuShort && html`
            <div class="hw-pill ${hwThrottled ? 'thr' : hwVramWarn ? 'warn' : ''}" title=${hwTooltip}>
              <span class="${hwThrottled ? 'hud-thr' : ''}">${gpuShort}</span>
              ${cpuShort && html`<span> · ${cpuShort}</span>`}
              ${vramShort && html`<span> · ${vramShort}</span>`}
            </div>
          `}
          <span class="spacer"></span>
          <button
            type="button"
            class="chip temp-chip ${isTemp ? 'on' : ''}"
            title="Temporary chat (not saved to local history)"
            onClick=${toggleTempChat}
          >
            ${isTemp ? '● Temp' : '◌ Temp'}
          </button>
          <button
            type="button"
            class="chip ${curThink.id !== 'off' ? 'on' : ''} ${curThink.id === 'xhigh' ? 'xhigh' : ''}"
            title=${`${curThink.desc} (click to cycle: NoThink → Low → Think → Think++)`}
            onClick=${cycleThink}
          >
            ${curThink.label}
          </button>
          <button type="button" class="chip" title=${`${curPreset.id}: temp=${curPreset.temp}, top_p=${curPreset.top_p}, top_k=${curPreset.top_k}, presence_penalty=${curPreset.presence_penalty} (click to cycle)`} onClick=${cyclePreset}>
            ${curPreset.label}
          </button>
          <button type="button" class="icon-btn" title="System prompt & settings" aria-label="Settings" onClick=${() => setSettingsOpen(true)}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </header>

        ${isTemp && html`
          <div class="temp-banner">
            <span>◌ Temporary chat — not saved to browser history</span>
            <div class="temp-banner-btns">
              ${activeChat.messages.length > 0 && html`<button type="button" class="meta-btn" onClick=${clearTempChat}>Clear</button>`}
              <button type="button" class="meta-btn" onClick=${toggleTempChat}>Exit</button>
            </div>
          </div>
        `}

        <div
          class="messages"
          ref=${listRef}
          onScroll=${onScroll}
          onWheel=${onMessagesWheel}
          onTouchStart=${onMessagesTouchStart}
          onTouchMove=${onMessagesTouchMove}
        >
          <div class="messages-inner">
            ${activeChat.messages.length === 0 ? html`
              <div class="empty-state">
                <div class="empty-badge">
                  <i class="dot ${health.ok ? 'ok' : 'err'}"></i>
                  <span>${isTemp ? 'Ephemeral session · not saved' : `${health.model || 'Qwen4-35B-A3B'} · ${ctxLabel || '100K'} context`}</span>
                </div>
                <h2>${isTemp ? 'Temporary chat' : 'How can I help?'}</h2>
                <p>${isTemp ? 'Messages disappear when you close or clear this chat.' : 'Local inference with speculative decoding and preserved chain-of-thought.'}</p>
                <div class="starters">
                  ${STARTERS.map(s => html`
                    <button type="button" class="starter" onClick=${() => sendMessage(s)}>
                      <span class="starter-text">${s}</span>
                      <span class="starter-arrow" aria-hidden="true">→</span>
                    </button>
                  `)}
                </div>
              </div>
            ` : activeChat.messages.map((m, i) => html`
              <${MessageItem}
                key=${m.id}
                msg=${m}
                isLast=${i === activeChat.messages.length - 1}
                streaming=${streaming && i === activeChat.messages.length - 1}
                onRegenerate=${onRegenerate}
              />
            `)}
          </div>
        </div>

        ${showJump && html`
          <button type="button" class="jump-btn" onClick=${scrollToBottom}>↓ Latest</button>
        `}

        <div class="composer-wrap">
          ${liveStats && html`
            <div class="live-hud">
              <div class="live-hud-row primary">
                <i class="think-pulse"></i>
                ${livePhase && html`<span class="hud-phase hud-wide">${livePhase}</span>`}
                <span title=${liveStats.tps ? `1.5s rolling decode speed (turn avg: ${liveStats.tps.toFixed(1)} tok/s)` : 'Live decode speed'}><b>${hudTps.toFixed(1)}</b> <span class="hud-wide">tok/s${hudMsPerTok ? ` (${hudMsPerTok.toFixed(1)}ms)` : ''}</span><span class="hud-narrow">t/s</span></span>
                ${hudStepsPerSec > 0 && html`
                  <span title=${liveStats.stepsPerSec ? `1.5s rolling steps/s (turn avg: ${liveStats.stepsPerSec.toFixed(1)} st/s)` : 'Target model steps per second'}>· <b class="hud-steps">${hudStepsPerSec.toFixed(1)}</b> st/s</span>
                `}
                ${liveSpecPct != null && html`
                  <span title=${liveStats.draftN > 0 ? `1.5s rolling spec acceptance (turn avg: ${Math.round(100 * liveStats.draftAcc / liveStats.draftN)}%, ${liveStats.tokPerStep.toFixed(2)} t/st)` : 'Speculative acceptance'}>· spec <b class="hud-spec">${liveSpecPct}%</b>${hudTokPerStep ? html` <span class="hud-wide">(${hudTokPerStep.toFixed(2)} t/st)</span>` : ''}</span>
                `}
                ${liveStats.curGear > 0 && html`
                  <span>·</span><${GearMeter} gear=${liveStats.curGear} avgGear=${liveStats.avgGear} />
                `}
                <span>· ${liveStats.tokens}<span class="hud-wide"> tok</span><span class="hud-narrow">t</span></span>
              </div>
              ${gpuShort && html`
                <div class="live-hud-row hw" title=${hwTooltip}>
                  <span class="${hwThrottled ? 'hud-thr' : ''}">${gpuShort}</span>${cpuShort ? ` · ${cpuShort}` : ''}
                </div>
              `}
            </div>
          `}
          <div class="composer">
            <textarea
              ref=${inputRef}
              rows="1"
              value=${input}
              placeholder="Message Qwen4…"
              enterKeyHint="enter"
              onInput=${e => setInput(e.target.value)}
              onFocus=${() => { if (IS_TOUCH && stickBottomRef.current && listRef.current) setTimeout(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, 120); }}
              onKeyDown=${onKeyDown}
            />
            <${ContextRing} used=${ctxUsed} limit=${ctxLimit} />
            ${streaming ? html`
              <button type="button" class="send-btn stop" title="Stop generating" aria-label="Stop generating" onClick=${stopStream}>
                <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor" /></svg>
              </button>
            ` : html`
              <button type="button" class="send-btn" title="Send" aria-label="Send message" disabled=${!input.trim()} onClick=${() => sendMessage()}>
                <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 15V5m0 0L5.5 9.5M10 5l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
              </button>
            `}
          </div>
        </div>
      </main>

      ${settingsOpen && html`
        <div class="modal-bg" onClick=${() => setSettingsOpen(false)}>
          <div class="modal" onClick=${e => e.stopPropagation()}>
            <h3>Settings</h3>
            <label class="field">
              <span>System Prompt (optional)</span>
              <textarea
                rows="4"
                value=${settings.systemPrompt}
                placeholder="e.g. You are a concise, direct assistant."
                onInput=${e => setSettings(s => ({ ...s, systemPrompt: e.target.value }))}
              />
            </label>
            <div class="modal-actions">
              <button type="button" class="chip" onClick=${() => setSettingsOpen(false)}>Done</button>
            </div>
          </div>
        </div>
      `}
    </div>
  `;
}

render(html`<${App} />`, document.getElementById('root'));
