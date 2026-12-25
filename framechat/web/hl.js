// Fast, zero-dependency, XSS-safe single-pass syntax highlighter for framechat.
// All output text is escaped via esc(); <pre><code>.textContent remains exact raw code.

export const esc = s => s
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const span = (cls, text) => `<span class="hl-${cls}">${esc(text)}</span>`;

const KW = {
  py: new Set('and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield None True False self cls'.split(' ')),
  js: new Set('async await break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield as implements interface namespace package private protected public readonly type enum declare abstract override satisfies infer keyof true false null undefined NaN Infinity'.split(' ')),
  c: new Set('alignas alignof and auto bool break case catch char char8_t char16_t char32_t class co_await co_return co_yield concept const consteval constexpr constinit const_cast continue decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept nullptr operator private protected public register reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t while __global__ __device__ __host__ __shared__ __constant__ __forceinline__ __restrict__ __launch_bounds__'.split(' ')),
  rs: new Set('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while yield macro_rules'.split(' ')),
  go: new Set('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota'.split(' ')),
  java: new Set('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try var void volatile while record sealed permits yield true false null'.split(' ')),
  sh: new Set('if then else elif fi for while until do done case esac in function select time coproc local export readonly declare typeset unset return exit break continue shift trap set eval exec source true false'.split(' ')),
  sql: new Set('select from where join inner left right full outer cross on as and or not in is null like ilike between exists case when then else end group by order asc desc limit offset having union all distinct insert into values update set delete create alter drop table index view trigger function procedure database schema primary foreign key references unique check default constraint cascade with recursive returning explain analyze begin commit rollback transaction true false'.split(' ')),
  zig: new Set('addrspace align allowzero and anyframe anytype asm async await break callconv catch comptime const continue defer else enum errdefer error export extern fn for if inline linksection noalias noinline nosuspend or orelse packed pub resume return struct suspend switch test threadlocal try union unreachable usingnamespace var volatile while true false null undefined'.split(' ')),
  lua: new Set('and break do else elseif end false for function goto if in local nil not or repeat return then true until while'.split(' ')),
  rb: new Set('alias and begin break case class def defined? do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require require_relative include extend attr_reader attr_writer attr_accessor'.split(' ')),
  hs: new Set('case class data default deriving do else forall foreign if import in infix infixl infixr instance let mdo module newtype of proc qualified rec then type where True False Nothing Just Left Right'.split(' ')),
};

const TYPES = {
  py: new Set('int float str bytes bool list dict set tuple object type range len print enumerate zip map filter sorted reversed any all min max sum isinstance issubclass super property staticmethod classmethod Exception ValueError TypeError KeyError RuntimeError Optional Union List Dict Tuple Set Callable Any Awaitable Coroutine AsyncIterator'.split(' ')),
  js: new Set('Array Object String Number Boolean Symbol BigInt Map Set WeakMap WeakSet Promise RegExp Date Error TypeError RangeError JSON Math Console Uint8Array Int32Array Float32Array Float64Array ArrayBuffer URL Response Request Headers AbortController WebSocket Record Partial Required Readonly Pick Omit Exclude Extract'.split(' ')),
  c: new Set('size_t ssize_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t uintptr_t intptr_t FILE std string string_view vector array map unordered_map set unordered_set pair tuple optional variant expected span unique_ptr shared_ptr atomic mutex thread future promise dim3 half __half __nv_bfloat16 cudaStream_t cudaError_t'.split(' ')),
  rs: new Set('i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String Vec Box Rc Arc Cell RefCell Mutex RwLock Option Result Some None Ok Err HashMap HashSet BTreeMap BTreeSet Pin Future Send Sync Copy Clone Debug Default Eq PartialEq Ord PartialOrd Iterator IntoIterator From Into'.split(' ')),
  go: new Set('any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr append cap clear close copy delete len make max min new panic recover print println'.split(' ')),
  sh: new Set('echo printf cd pwd ls cp mv rm mkdir rmdir chmod chown cat head tail grep rg sed awk cut sort uniq wc tr xargs find curl wget git docker go python python3 node npm cargo rustc gcc g++ clang cmake make sudo env export kill pkill pgrep sleep read test'.split(' ')),
  sql: new Set('int integer bigint smallint tinyint serial bigserial text varchar char boolean bool date time timestamp timestamptz numeric decimal float double real json jsonb uuid bytea count sum avg min max coalesce nullif cast'.split(' ')),
  hs: new Set('Int Integer Double Float Bool Char String Text ByteString IO Maybe Either Map Set TVar MVar Chan STM Handle Socket ThreadId Eq Ord Show Read Functor Applicative Monad MonadIO'.split(' ')),
};

const LANG_ALIAS = {
  python: 'py', py: 'py', py3: 'py',
  javascript: 'js', js: 'js', mjs: 'js', cjs: 'js', jsx: 'js',
  typescript: 'js', ts: 'js', tsx: 'js', mts: 'js',
  c: 'c', h: 'c', cpp: 'c', 'c++': 'c', cxx: 'c', cc: 'c', hpp: 'c', hxx: 'c', cu: 'c', cuh: 'c', cuda: 'c', objc: 'c',
  rust: 'rs', rs: 'rs',
  go: 'go', golang: 'go',
  java: 'java', kt: 'java', kotlin: 'java', cs: 'java', csharp: 'java', 'c#': 'java', swift: 'java',
  sh: 'sh', bash: 'sh', zsh: 'sh', shell: 'sh', console: 'sh', terminal: 'sh', dockerfile: 'sh', makefile: 'sh', make: 'sh',
  sql: 'sql', postgres: 'sql', postgresql: 'sql', sqlite: 'sql', mysql: 'sql',
  json: 'json', jsonc: 'json', jsonl: 'json',
  yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'toml',
  html: 'html', xml: 'html', svg: 'html', vue: 'html', svelte: 'html',
  css: 'css', scss: 'css', less: 'css',
  diff: 'diff', patch: 'diff',
  zig: 'zig', lua: 'lua', rb: 'rb', ruby: 'rb', hs: 'hs', haskell: 'hs', cabal: 'yaml',
};

function normalizeLang(raw) {
  const k = (raw || '').trim().toLowerCase().split(/[\s,{]/)[0];
  return LANG_ALIAS[k] || k;
}

function highlightDiff(code) {
  return code.split('\n').map(line => {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
      return span('com', line);
    }
    if (line.startsWith('@@')) return span('kw', line);
    if (line.startsWith('+')) return span('add', line);
    if (line.startsWith('-')) return span('del', line);
    return esc(line);
  }).join('\n');
}

function highlightJSON(code) {
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\/\/[^\n]*/g;
  let out = '', last = 0, m;
  while ((m = re.exec(code))) {
    if (m.index > last) out += esc(code.slice(last, m.index));
    const [full, str, colon, lit] = m;
    if (str) {
      out += colon ? span('attr', str) + esc(colon) : span('str', str);
    } else if (lit) {
      out += span('kw', full);
    } else if (full.startsWith('//')) {
      out += span('com', full);
    } else {
      out += span('num', full);
    }
    last = re.lastIndex;
  }
  return out + esc(code.slice(last));
}

function highlightHTML(code) {
  const re = /<!--[\s\S]*?(?:-->|$)|<!DOCTYPE[^>]*>|<\/?[A-Za-z][\w:-]*|\/?>|([A-Za-z_:][\w:.-]*)(\s*=\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s>]+)?/g;
  let out = '', last = 0, inTag = false, m;
  while ((m = re.exec(code))) {
    const [full, attr, eq, val] = m;
    if (full.startsWith('<!--') || full.startsWith('<!')) {
      if (m.index > last) out += esc(code.slice(last, m.index));
      out += span('com', full);
      last = re.lastIndex;
      continue;
    }
    if (full.startsWith('<')) {
      if (m.index > last) out += esc(code.slice(last, m.index));
      inTag = true;
      const pfx = full.startsWith('</') ? '</' : '<';
      out += esc(pfx) + span('kw', full.slice(pfx.length));
      last = re.lastIndex;
      continue;
    }
    if (full === '>' || full === '/>') {
      if (m.index > last) out += esc(code.slice(last, m.index));
      inTag = false;
      out += esc(full);
      last = re.lastIndex;
      continue;
    }
    if (inTag && attr) {
      if (m.index > last) out += esc(code.slice(last, m.index));
      out += span('attr', attr);
      if (eq) out += esc(eq);
      if (val) out += span('str', val);
      last = re.lastIndex;
    }
  }
  return out + esc(code.slice(last));
}

function highlightCSS(code) {
  const re = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[a-zA-Z-]+|#[0-9a-fA-F]{3,8}\b|--[a-zA-Z0-9_-]+|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|ms|s|deg|fr)?\b|([a-zA-Z-]+)(\s*:)/g;
  let out = '', last = 0, m;
  while ((m = re.exec(code))) {
    if (m.index > last) out += esc(code.slice(last, m.index));
    const [full, prop, colon] = m;
    if (full.startsWith('/*')) out += span('com', full);
    else if (full[0] === '"' || full[0] === "'") out += span('str', full);
    else if (full[0] === '@') out += span('kw', full);
    else if (full.startsWith('--')) out += span('attr', full);
    else if (full[0] === '#' || /^\d/.test(full)) out += span('num', full);
    else if (prop) out += span('fn', prop) + esc(colon);
    else out += esc(full);
    last = re.lastIndex;
  }
  return out + esc(code.slice(last));
}

function highlightYAML(code, isToml) {
  return code.split('\n').map(line => {
    const t = line.trimStart();
    if (t.startsWith('#')) return span('com', line);
    if (isToml && /^\[[\s\S]*\]\s*$/.test(t)) return span('kw', line);
    const kv = line.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+|"[^"]+")(\s*[:=])(.*)$/);
    if (kv) {
      const [, indent, key, sep, rest] = kv;
      return esc(indent) + span('attr', key) + esc(sep) + highlightYamlVal(rest);
    }
    return highlightYamlVal(line);
  }).join('\n');
}

function highlightYamlVal(s) {
  const re = /#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(true|false|null|yes|no)\b|\b-?\d+(?:\.\d+)?\b/gi;
  let out = '', last = 0, m;
  while ((m = re.exec(s))) {
    if (m.index > last) out += esc(s.slice(last, m.index));
    const full = m[0];
    if (full[0] === '#') out += span('com', full);
    else if (full[0] === '"' || full[0] === "'") out += span('str', full);
    else if (m[1]) out += span('kw', full);
    else out += span('num', full);
    last = re.lastIndex;
  }
  return out + esc(s.slice(last));
}

const RE_CACHE = new Map();

function getCodeRegex(lang) {
  let entry = RE_CACHE.get(lang);
  if (entry) return entry;
  const isPy = lang === 'py';
  const isSh = lang === 'sh';
  const isSql = lang === 'sql';
  const isRs = lang === 'rs';
  const isC = lang === 'c';
  const isLua = lang === 'lua';
  const isRb = lang === 'rb';
  const isHs = lang === 'hs';
  const hashComment = isPy || isSh || isRb;
  const slashComment = !isPy && !isSh && !isSql && !isLua && !isRb && !isHs;
  const dashComment = isSql || isLua || isHs;

  const parts = [];
  if (slashComment) parts.push('\\/\\*[\\s\\S]*?(?:\\*\\/|$)', '\\/\\/[^\\n]*');
  if (hashComment) parts.push('#[^\\n]*');
  if (dashComment) parts.push('--[^\\n]*');
  if (isHs) parts.push('\\{-[\\s\\S]*?(?:-\\}|$)');
  if (isSql) parts.push('\\/\\*[\\s\\S]*?(?:\\*\\/|$)');
  if (isC) parts.push('^\\s*#\\s*[a-zA-Z_]+');
  if (isPy) parts.push('[rRbBfFuU]{0,2}"""[\\s\\S]*?(?:"""|$)', "[rRbBfFuU]{0,2}'''[\\s\\S]*?(?:'''|$)");
  if (lang === 'js' || lang === 'go') parts.push('`(?:\\\\.|[^`\\\\])*`');
  parts.push('"(?:\\\\.|[^"\\\\\\n])*"');
  if (isRs) {
    parts.push("'(?:\\\\.|[^'\\\\\\n])'");
    parts.push("'[A-Za-z_][\\w]*"); // Rust lifetimes
    parts.push('#!?\\[[^\\]\\n]*\\]'); // Rust attributes
  } else if (isHs) {
    parts.push("'(?:\\\\.|[^'\\\\\\n])'");
  } else {
    parts.push("'(?:\\\\.|[^'\\\\\\n])*'");
  }
  if (isSh) {
    parts.push('\\$\\{[^}\\n]+\\}|\\$[A-Za-z_][\\w]*|\\$[0-9@*#?$!-]');
    parts.push('(?:^|\\s)--?[A-Za-z0-9][A-Za-z0-9_-]*');
  }
  if (isPy || lang === 'js' || lang === 'java') {
    parts.push('@[A-Za-z_][\\w.]*');
  }
  parts.push('\\b0[xX][0-9a-fA-F_]+(?:[uUlL]+|[iuf]\\d+)?\\b');
  parts.push('\\b0[bB][01_]+\\b|\\b0[oO][0-7_]+\\b');
  parts.push('\\b\\d[\\d_]*(?:\\.\\d[\\d_]*)?(?:[eE][+-]?\\d[\\d_]*)?(?:[uUlLfF]+|[iuf]\\d+)?\\b');
  parts.push('[A-Za-z_][\\w]*');

  entry = {
    re: new RegExp(parts.join('|'), isC ? 'gm' : 'g'),
    isPy, isSh, isSql, isRs, isC, isHs, hashComment, slashComment, dashComment,
    kw: KW[lang] || KW.c,
    types: TYPES[lang] || null,
  };
  RE_CACHE.set(lang, entry);
  return entry;
}

function highlightCode(code, lang) {
  const { re, isPy, isSh, isSql, isRs, isC, isHs, hashComment, slashComment, dashComment, kw, types } = getCodeRegex(lang);
  re.lastIndex = 0;
  let out = '', last = 0, m;
  while ((m = re.exec(code))) {
    if (m.index > last) out += esc(code.slice(last, m.index));
    const tok = m[0];
    const ch = tok[0];

    if ((slashComment && (tok.startsWith('//') || tok.startsWith('/*'))) ||
        (hashComment && ch === '#') ||
        (dashComment && tok.startsWith('--')) ||
        (isHs && tok.startsWith('{-')) ||
        (isSql && tok.startsWith('/*'))) {
      out += span('com', tok);
    } else if (isC && /^\s*#/.test(tok)) {
      out += span('attr', tok);
    } else if (isRs && (tok.startsWith('#[') || tok.startsWith('#!['))) {
      out += span('attr', tok);
    } else if (isRs && ch === "'" && !tok.endsWith("'")) {
      out += span('attr', tok);
    } else if (ch === '@' || (isSh && ch === '$')) {
      out += span('attr', tok);
    } else if (isSh && /^\s*--?/.test(tok)) {
      const lead = tok.match(/^\s*/)[0];
      out += esc(lead) + span('attr', tok.slice(lead.length));
    } else if (ch === '"' || ch === "'" || ch === '`' ||
               (isPy && (tok.includes('"""') || tok.includes("'''")))) {
      out += span('str', tok);
    } else if (ch >= '0' && ch <= '9') {
      out += span('num', tok);
    } else {
      const key = isSql ? tok.toLowerCase() : tok;
      if (kw.has(key)) {
        out += span('kw', tok);
      } else if (types && types.has(key)) {
        out += span('type', tok);
      } else {
        // Peek ahead for function call `foo(` or Rust macro `foo!`
        const nextChar = code[re.lastIndex];
        if (nextChar === '(' || (isRs && nextChar === '!')) {
          out += span('fn', tok);
        } else if (tok.length > 1 && /^[A-Z][a-zA-Z0-9_]*$/.test(tok)) {
          out += /^[A-Z0-9_]+$/.test(tok) ? span('num', tok) : span('type', tok);
        } else {
          out += esc(tok);
        }
      }
    }
    last = re.lastIndex;
  }
  return out + esc(code.slice(last));
}

export function highlight(code, rawLang) {
  if (!code) return '';
  const lang = normalizeLang(rawLang);
  if (!lang || lang === 'text' || lang === 'txt' || lang === 'plain' || lang === 'plaintext') {
    return esc(code);
  }
  if (lang === 'diff') return highlightDiff(code);
  if (lang === 'json') return highlightJSON(code);
  if (lang === 'html') return highlightHTML(code);
  if (lang === 'css') return highlightCSS(code);
  if (lang === 'yaml' || lang === 'toml') return highlightYAML(code, lang === 'toml');
  return highlightCode(code, lang);
}
