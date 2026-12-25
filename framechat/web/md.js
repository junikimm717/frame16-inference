// Lightweight, XSS-safe Markdown + KaTeX LaTeX renderer with block-level caching & incremental rendering.
import { esc, highlight } from '/hl.js?v=8';

const BLOCK_CACHE = new Map();
const MAX_BLOCK_CACHE = 800;
function cacheGet(k) {
  return BLOCK_CACHE.get(k);
}
function cacheSet(k, v) {
  if (BLOCK_CACHE.size >= MAX_BLOCK_CACHE) {
    // Evict oldest ~25% in FIFO order
    let drop = MAX_BLOCK_CACHE >> 2;
    for (const key of BLOCK_CACHE.keys()) {
      BLOCK_CACHE.delete(key);
      if (--drop <= 0) break;
    }
  }
  BLOCK_CACHE.set(k, v);
  return v;
}

function renderMath(tex, displayMode) {
  const katex = globalThis.katex;
  const trimmed = tex.trim();
  if (!trimmed) return '';
  if (katex && typeof katex.renderToString === 'function') {
    try {
      return katex.renderToString(trimmed, {
        displayMode,
        throwOnError: false,
        strict: false,
        trust: false,
        output: 'htmlAndMathml',
      });
    } catch {}
  }
  return displayMode
    ? `<pre class="math-fallback">${esc(trimmed)}</pre>`
    : `<code class="math-fallback">${esc(trimmed)}</code>`;
}

// Extract inline math ($...$, $$...$$, \(...\)) without touching escaped \$ or currency like "$5 to $10".
function extractInlineMath(s, mathSpans) {
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    // \( ... \)
    if (s[i] === '\\' && s[i + 1] === '(') {
      const end = s.indexOf('\\)', i + 2);
      if (end !== -1) {
        const tex = s.slice(i + 2, end);
        const idx = mathSpans.push(renderMath(tex, false)) - 1;
        out += `\x00M${idx}\x00`;
        i = end + 2;
        continue;
      }
    }
    // Escaped dollar \$
    if (s[i] === '\\' && s[i + 1] === '$') {
      out += '$';
      i += 2;
      continue;
    }
    // $$ ... $$ inline fallback (e.g. inside a list item or table cell)
    if (s[i] === '$' && s[i + 1] === '$') {
      const end = s.indexOf('$$', i + 2);
      if (end !== -1 && end > i + 2) {
        const tex = s.slice(i + 2, end);
        const idx = mathSpans.push(renderMath(tex, true)) - 1;
        out += `\x00M${idx}\x00`;
        i = end + 2;
        continue;
      }
    }
    // $ ... $ inline math (no leading space after opening $, no trailing space before closing $, not followed by digit)
    if (s[i] === '$' && i + 1 < n && s[i + 1] !== ' ' && s[i + 1] !== '\t' && s[i + 1] !== '$') {
      let j = i + 1;
      let found = -1;
      while (j < n) {
        if (s[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (s[j] === '$' && s[j - 1] !== ' ' && s[j - 1] !== '\t') {
          // Avoid currency like "$5 and $10" where the content starts with digits followed by space/words,
          // or closing $ immediately followed by a digit.
          const nextCh = j + 1 < n ? s[j + 1] : '';
          if (nextCh >= '0' && nextCh <= '9') {
            break;
          }
          found = j;
          break;
        }
        j++;
      }
      if (found !== -1) {
        const tex = s.slice(i + 1, found);
        // Reject obvious currency prose like "$5 to $10" -> tex="5 to " already rejected by trailing space,
        // also reject "$5,000 and" (contains plain spaces + words without math symbols when starting with digit).
        const looksCurrency = /^\d[\d,.]*\s+[A-Za-z]/.test(tex) && !/[\\^_{}=<>+\-*/]/.test(tex);
        if (!looksCurrency) {
          const idx = mathSpans.push(renderMath(tex, false)) - 1;
          out += `\x00M${idx}\x00`;
          i = found + 1;
          continue;
        }
      }
    }
    out += s[i++];
  }
  return out;
}

function inline(s) {
  // 1. Protect inline code spans first so $PATH / \n in `code` is never parsed as LaTeX
  const spans = [];
  s = s.replace(/`([^`\n]+)`/g, (_, code) => {
    const i = spans.push('<code>' + esc(code) + '</code>') - 1;
    return `\x00C${i}\x00`;
  });
  // 2. Protect inline LaTeX before escaping & emphasis (* / _) so x_1 and a*b stay intact
  const mathSpans = [];
  s = extractInlineMath(s, mathSpans);
  // 3. Escape HTML and apply inline Markdown
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  // 4. Restore LaTeX and inline code spans
  s = s.replace(/\x00M(\d+)\x00/g, (_, i) => mathSpans[+i]);
  return s.replace(/\x00C(\d+)\x00/g, (_, i) => spans[+i]);
}

// Extract standalone/multiline display math ($$...$$ and \[...\]) before line-based Markdown parsing.
function extractDisplayMath(text, mathBlocks) {
  // Temporarily hide inline code spans so `$$` in prose doesn't trigger block math.
  const codeHold = [];
  let safe = text.replace(/`([^`\n]+)`/g, m => {
    const i = codeHold.push(m) - 1;
    return `\x00H${i}\x00`;
  });
  // $$ ... $$ (standalone or multiline; single-line $$ inside list/table lines is handled in inline())
  safe = safe.replace(/(^|\n)[ \t]*\$\$([\s\S]+?)\$\$[ \t]*(?=\n|$)/g, (_, pre, tex) => {
    const idx = mathBlocks.push(renderMath(tex, true)) - 1;
    return `${pre}\n\x00MB${idx}\x00\n`;
  });
  // \[ ... \] display math
  safe = safe.replace(/(^|\n)[ \t]*\\\[([\s\S]+?)\\\][ \t]*(?=\n|$)/g, (_, pre, tex) => {
    const idx = mathBlocks.push(renderMath(tex, true)) - 1;
    return `${pre}\n\x00MB${idx}\x00\n`;
  });
  return safe.replace(/\x00H(\d+)\x00/g, (_, i) => codeHold[+i]);
}

function renderBlock(text) {
  const mathBlocks = [];
  const prepared = extractDisplayMath(text, mathBlocks);
  const lines = prepared.split('\n');
  let out = '', i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }

    // Display math block sentinel
    const mb = l.match(/^\x00MB(\d+)\x00$/);
    if (mb) {
      out += `<div class="math-block">${mathBlocks[+mb[1]]}</div>`;
      i++; continue;
    }

    // Heading (allow empty trailing text while streaming "## " before title arrives)
    const hm = l.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      const lv = Math.min(4, hm[1].length);
      out += `<h${lv}>${inline(hm[2])}</h${lv}>`;
      i++; continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) {
      out += '<hr>';
      i++; continue;
    }

    // Blockquote
    if (l.startsWith('>')) {
      const bq = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        bq.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      out += `<blockquote>${bq.map(inline).join('<br>')}</blockquote>`;
      continue;
    }

    // Table
    if (l.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const splitRow = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => inline(c.trim()));
      const head = splitRow(l);
      i += 2;
      const body = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        body.push(splitRow(lines[i]));
        i++;
      }
      out += '<table><thead><tr>' + head.map(c => `<th>${c}</th>`).join('') + '</tr></thead><tbody>' +
        body.map(r => '<tr>' + r.map(c => `<td>${c}</td>`).join('') + '</tr>').join('') + '</tbody></table>';
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(l)) {
      out += '<ul>';
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        out += `<li>${inline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`;
        i++;
      }
      out += '</ul>';
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(l)) {
      out += '<ol>';
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        out += `<li>${inline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`;
        i++;
      }
      out += '</ol>';
      continue;
    }

    // Paragraph (always consume at least one line so streaming partials can never infinite-loop)
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      (para.length === 0 || !/^(\x00MB\d+\x00$|#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+|(-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i]))
    ) {
      para.push(lines[i]);
      i++;
    }
    if (para.length === 0) { i++; continue; }
    out += `<p>${para.map(inline).join('<br>')}</p>`;
  }
  return out;
}

function renderFence(p) {
  const nl = p.indexOf('\n');
  const lang = nl > 3 ? p.slice(3, nl).trim() : '';
  let code = nl >= 0 ? p.slice(nl + 1) : '';
  if (code.endsWith('```')) code = code.slice(0, -3);
  if (code.endsWith('\n')) code = code.slice(0, -1);
  const langClass = lang ? ` class="lang-${esc(lang.toLowerCase().replace(/[^a-z0-9_+-]/g, ''))}"` : '';
  return `<div class="code-wrap"><div class="code-bar"><span>${esc(lang || 'code')}</span><button type="button" class="code-copy" data-copy>copy</button></div><pre><code${langClass}>${highlight(code, lang)}</code></pre></div>`;
}

// Split a non-fence markdown segment into independent top-level prose blocks on blank lines,
// keeping multi-line $$...$$ and \[...\] display math blocks together.
function splitProseBlocks(text) {
  const out = [];
  const lines = text.split('\n');
  let cur = [];
  let inMath = null; // '$$' or '\\['
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const t = l.trim();
    if (!inMath) {
      if (t === '$$' || (t.startsWith('$$') && !t.slice(2).includes('$$'))) inMath = '$$';
      else if (t === '\\[' || (t.startsWith('\\[') && !t.includes('\\]'))) inMath = '\\[';
    } else {
      if ((inMath === '$$' && t.includes('$$')) || (inMath === '\\[' && t.includes('\\]'))) inMath = null;
    }
    if (!inMath && t === '') {
      if (cur.length) {
        out.push(cur.join('\n'));
        cur = [];
      }
    } else {
      cur.push(l);
    }
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}

// Fast block-level incremental renderer: returns an array of rendered HTML strings, one per top-level block.
// Completed blocks hit BLOCK_CACHE in O(1) and keep stable string identity so Preact never tears down their DOM.
export function renderMarkdownBlocks(src) {
  if (!src) return [];
  const parts = src.split(/(```[^\n]*\n[\s\S]*?(?:```|$))/g);
  const blocks = [];
  for (let idx = 0; idx < parts.length; idx++) {
    const p = parts[idx];
    if (!p) continue;
    const isLastPart = idx === parts.length - 1;
    if (p.startsWith('```')) {
      const closed = p.length > 6 && p.endsWith('```');
      if (closed) {
        const hit = cacheGet(p);
        blocks.push(hit !== undefined ? hit : cacheSet(p, renderFence(p)));
      } else {
        blocks.push(renderFence(p));
      }
    } else {
      const chunks = splitProseBlocks(p);
      for (let j = 0; j < chunks.length; j++) {
        const c = chunks[j];
        if (!c.trim()) continue;
        const stable = !isLastPart || j < chunks.length - 1;
        if (stable) {
          const hit = cacheGet(c);
          blocks.push(hit !== undefined ? hit : cacheSet(c, renderBlock(c)));
        } else {
          blocks.push(renderBlock(c));
        }
      }
    }
  }
  return blocks;
}

export function renderMarkdown(src) {
  return renderMarkdownBlocks(src).join('');
}
